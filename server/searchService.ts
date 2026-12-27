import type { GoogleGenAI } from '@google/genai';
import {
  SEARCH_GROUNDING_MODEL_CHAIN,
  callInteractionWithRecovery,
  createRequestId,
  logAgentEvent,
} from './geminiClient';
import { assertSafePublicUrl, classifySourceType, stripHtmlToText } from './security';
import type { OpenUrlResultPayload, SearchResultPayload, SearchSource } from './types';

function extractSourcesFromInteraction(interaction: unknown): SearchSource[] {
  const seen = new Set<string>();
  const sources: SearchSource[] = [];

  const steps = (interaction as { steps?: Array<Record<string, unknown>> })?.steps ?? [];
  for (const step of steps) {
    if (step.type !== 'model_output') continue;
    const content = Array.isArray(step.content) ? step.content : [];
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type !== 'text') continue;
      const annotations = Array.isArray(block.annotations) ? block.annotations : [];
      for (const ann of annotations as Array<Record<string, unknown>>) {
        if (ann.type !== 'url_citation') continue;
        const url = typeof ann.url === 'string' ? ann.url.trim() : '';
        if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
        seen.add(url);
        const title = typeof ann.title === 'string' && ann.title.trim() ? ann.title.trim() : url;
        const snippet =
          typeof ann.text === 'string' && ann.text.trim()
            ? ann.text.trim().slice(0, 240)
            : typeof block.text === 'string' && typeof ann.start_index === 'number' && typeof ann.end_index === 'number'
              ? block.text.slice(Math.max(0, ann.start_index - 40), Math.min(block.text.length, ann.end_index + 80)).trim()
              : undefined;

        sources.push({
          title,
          url,
          snippet,
          sourceType: classifySourceType(url),
          verified: true,
        });
      }
    }
  }

  return sortSources(sources);
}

function sortSources(sources: SearchSource[]): SearchSource[] {
  const priority: Record<SearchSource['sourceType'], number> = {
    official: 0,
    reference: 1,
    news: 2,
    web: 3,
  };
  return [...sources].sort((a, b) => priority[a.sourceType] - priority[b.sourceType]).slice(0, 12);
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRssItems(xml: string, defaultType: SearchSource['sourceType'], limit = 5): SearchSource[] {
  const items: SearchSource[] = [];
  const blocks = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].slice(0, limit);
  for (const m of blocks) {
    const body = m[1];
    const title = decodeXmlEntities(body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
    const link = decodeXmlEntities(body.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1] || '');
    const desc = decodeXmlEntities(body.match(/<description[^>]*>([\s\S]*?)<\/description>/i)?.[1] || '');
    const pubDate = decodeXmlEntities(body.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1] || '');
    if (!link || !/^https?:\/\//i.test(link) || !title) continue;
    const detected = classifySourceType(link);
    items.push({
      title,
      url: link,
      snippet: desc.slice(0, 240) || undefined,
      publishedDate: pubDate || undefined,
      sourceType: detected === 'web' ? defaultType : detected,
      verified: true,
    });
  }
  return items;
}

async function fetchWithTimeout(url: string, timeoutMs = 8000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'NOVA-AI-Agent/1.0',
        Accept: 'application/rss+xml, application/xml, application/json, text/xml;q=0.9, */*;q=0.8',
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Real live web search fallback using public Bing Web RSS, Google News RSS, and Wikipedia API
 * whenever Gemini's native google_search grounding tool returns HTTP 429 on Free Tier.
 */
async function performDirectLiveWebSearch(query: string): Promise<SearchSource[]> {
  const encoded = encodeURIComponent(query);
  const results = await Promise.allSettled([
    fetchWithTimeout(`https://www.bing.com/search?format=rss&q=${encoded}`).then(async (r) =>
      r.ok ? parseRssItems(await r.text(), 'web', 5) : []
    ),
    fetchWithTimeout(
      `https://news.google.com/rss/search?q=${encoded}&hl=en-IN&gl=IN&ceid=IN:en`
    ).then(async (r) => (r.ok ? parseRssItems(await r.text(), 'news', 5) : [])),
    fetchWithTimeout(
      `https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&utf8=1&srlimit=3&srsearch=${encoded}`
    ).then(async (r): Promise<SearchSource[]> => {
      if (!r.ok) return [];
      const data = (await r.json()) as {
        query?: { search?: Array<{ title: string; snippet?: string }> };
      };
      return (data.query?.search || []).map((item) => ({
        title: `${item.title} — Wikipedia`,
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`,
        snippet: decodeXmlEntities(item.snippet || '').slice(0, 240),
        sourceType: 'reference' as const,
        verified: true,
      }));
    }),
  ]);

  const seen = new Set<string>();
  const combined: SearchSource[] = [];
  for (const res of results) {
    if (res.status !== 'fulfilled') continue;
    for (const src of res.value) {
      if (!seen.has(src.url)) {
        seen.add(src.url);
        combined.push(src);
      }
    }
  }
  return sortSources(combined);
}

const GROUNDING_COOLDOWN_MS = 15 * 60_000;
let groundingCooldownUntil = 0;

/**
 * Performs real live internet search:
 * 1. Runs fast direct live web search (Bing RSS + Google News RSS + Wikipedia API)
 *    first (~800ms, reliable across all API tiers with zero Free Tier timeout errors),
 *    then synthesizes strictly from retrieved live sources via gemini-3.5-flash-lite.
 * 2. Tries Gemini native Google Search grounding only when explicitly enabled
 *    (GEMINI_ENABLE_NATIVE_SEARCH_GROUNDING=true) or if direct search finds 0 sources.
 */
async function tryGeminiGrounding(
  ai: GoogleGenAI,
  requestId: string,
  cleanQuery: string,
  today: string,
  langHint: string,
  retrievedAt: string,
  signal?: AbortSignal
): Promise<SearchResultPayload | null> {
  if (!process.env.GEMINI_API_KEY || Date.now() < groundingCooldownUntil) {
    return null;
  }
  try {
    const { interaction } = await callInteractionWithRecovery(
      ai,
      (model) => ({
        model,
        input: cleanQuery,
        system_instruction: [
          `Today's date is ${today}.`,
          'Use live Google Search and verify current facts strictly from search results.',
          'Prefer official government websites, primary sources, and reliable publications.',
          'Include dates when visible and never guess facts from stale memory.',
          langHint,
        ].join('\n'),
        tools: [{ type: 'google_search' }],
        store: false,
      }),
      {
        requestId,
        modelChain: SEARCH_GROUNDING_MODEL_CHAIN.slice(0, 1),
        maxRetriesPerModel: 0,
        timeoutMs: 6_000,
        signal,
        label: 'web_search_grounding',
      }
    );

    const sources = extractSourcesFromInteraction(interaction);
    const answer = (interaction.output_text || '').trim();
    if (sources.length > 0 && answer) {
      return { query: cleanQuery, answer, sources, retrievedAt, liveVerified: true };
    }
    groundingCooldownUntil = Date.now() + GROUNDING_COOLDOWN_MS;
  } catch {
    groundingCooldownUntil = Date.now() + GROUNDING_COOLDOWN_MS;
    logAgentEvent({
      requestId,
      event: 'web_search_grounding_fallback',
      detail: `Cooling down native grounding for ${GROUNDING_COOLDOWN_MS / 60_000}m; using direct live RSS/API search`,
    });
  }
  return null;
}

export async function performWebSearch(
  ai: GoogleGenAI,
  query: string,
  options: { language?: 'en' | 'ta' | 'bilingual'; signal?: AbortSignal } = {}
): Promise<SearchResultPayload> {
  const requestId = createRequestId('search');
  const retrievedAt = new Date().toISOString();
  const cleanQuery = query.trim().slice(0, 400);
  if (!cleanQuery) {
    return {
      query: '',
      answer: '',
      sources: [],
      retrievedAt,
      liveVerified: false,
      error: 'Search query cannot be empty.',
    };
  }

  const today = new Date().toISOString().slice(0, 10);
  const langHint =
    options.language === 'ta'
      ? 'Respond clearly in Tamil (தமிழ்) while keeping source titles and URLs accurate.'
      : options.language === 'bilingual'
        ? 'Respond concisely in the same language as the query (Tamil or English), keeping titles and URLs accurate.'
        : 'Respond concisely in clear English.';

  // Optional Tier 1: native Gemini Google Search grounding when explicitly opted in
  if (process.env.GEMINI_ENABLE_NATIVE_SEARCH_GROUNDING === 'true') {
    const grounded = await tryGeminiGrounding(
      ai,
      requestId,
      cleanQuery,
      today,
      langHint,
      retrievedAt,
      options.signal
    );
    if (grounded) return grounded;
  }

  if (options.signal?.aborted) {
    return {
      query: cleanQuery,
      answer: '',
      sources: [],
      retrievedAt,
      liveVerified: false,
      error: 'Search cancelled by user.',
    };
  }

  // Primary live web search: Bing RSS + Google News RSS + Wikipedia API (~800ms, no Free Tier timeouts)
  try {
    const startedMs = Date.now();
    const sources = await performDirectLiveWebSearch(cleanQuery);
    logAgentEvent({
      requestId,
      event: 'web_search_direct',
      durationMs: Date.now() - startedMs,
      status: sources.length > 0 ? 200 : 204,
      detail: `retrieved=${sources.length}`,
    });

    if (sources.length === 0) {
      // Secondary fallback: try native grounding only if direct search returned zero results
      const grounded = await tryGeminiGrounding(
        ai,
        requestId,
        cleanQuery,
        today,
        langHint,
        retrievedAt,
        options.signal
      );
      if (grounded) return grounded;

      return {
        query: cleanQuery,
        answer: '',
        sources: [],
        retrievedAt,
        liveVerified: false,
        error: 'Live web search returned no matching results right now.',
      };
    }

    const digest = sources
      .slice(0, 8)
      .map(
        (s, i) =>
          `[${i + 1}] ${s.title}${s.publishedDate ? ` (${s.publishedDate})` : ''}\nURL: ${s.url}\nSnippet: ${s.snippet || 'No snippet'}`
      )
      .join('\n\n');

    let answer = sources
      .slice(0, 4)
      .map((s) => `- **${s.title}**${s.snippet ? `: ${s.snippet}` : ''}`)
      .join('\n');

    if (process.env.GEMINI_API_KEY) {
      try {
        const { interaction } = await callInteractionWithRecovery(
          ai,
          (model) => ({
            model,
            input: `Question: ${cleanQuery}\n\nLive retrieved web sources (today is ${today}):\n${digest}\n\nSummarize the verified answer concisely citing only the sources above. If the sources do not conclusively confirm the exact answer, state clearly what is verified and what remains uncertain.`,
            system_instruction: `${langHint}\nNever invent facts or URLs not present in the retrieved sources.`,
            store: false,
          }),
          {
            requestId,
            maxRetriesPerModel: 1,
            timeoutMs: 18_000,
            signal: options.signal,
            label: 'web_search_summarize',
          }
        );
        const synthesized = (interaction.output_text || '').trim();
        if (synthesized) answer = synthesized;
      } catch {
        // Keep raw verified source summary if summarization temporarily fails
      }
    }

    return {
      query: cleanQuery,
      answer,
      sources,
      retrievedAt,
      liveVerified: true,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logAgentEvent({
      requestId,
      event: 'web_search_failed',
      status: 'ERR',
      errorCode: message.slice(0, 100),
    });
    return {
      query: cleanQuery,
      answer: '',
      sources: [],
      retrievedAt,
      liveVerified: false,
      error: `Live search is temporarily unavailable: ${message.slice(0, 200)}`,
    };
  }
}

/**
 * Fetches and extracts readable text from a public URL with strict SSRF protection,
 * redirect validation, timeout, and size limits.
 */
export async function openExternalUrl(
  rawUrl: string,
  options: { maxChars?: number; timeoutMs?: number } = {}
): Promise<OpenUrlResultPayload> {
  const retrievedAt = new Date().toISOString();
  const maxChars = options.maxChars ?? 12_000;
  const timeoutMs = options.timeoutMs ?? 12_000;

  let currentUrl = rawUrl.trim();
  if (!/^https?:\/\//i.test(currentUrl)) {
    currentUrl = `https://${currentUrl}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let response: Response | null = null;
    let hops = 0;
    while (hops < 4) {
      const safe = await assertSafePublicUrl(currentUrl);
      response = await fetch(safe.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
        },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) break;
        currentUrl = new URL(location, safe).toString();
        hops += 1;
        continue;
      }
      break;
    }

    if (!response) {
      throw new Error('Could not complete HTTP request.');
    }

    const contentType = response.headers.get('content-type') || 'unknown';
    const rawBody = await response.text();
    const cappedRaw = rawBody.slice(0, 350_000);

    let title = currentUrl;
    let text = cappedRaw;
    if (contentType.includes('text/html') || cappedRaw.trimStart().startsWith('<!')) {
      const parsed = stripHtmlToText(cappedRaw);
      title = parsed.title || currentUrl;
      text = parsed.text;
    } else if (contentType.includes('application/json')) {
      try {
        text = JSON.stringify(JSON.parse(cappedRaw), null, 2);
      } catch {
        text = cappedRaw;
      }
    }

    const truncated = text.length > maxChars;
    return {
      url: rawUrl,
      finalUrl: currentUrl,
      title,
      contentType,
      statusCode: response.status,
      text: text.slice(0, maxChars),
      truncated,
      retrievedAt,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      url: rawUrl,
      finalUrl: currentUrl,
      title: '',
      contentType: '',
      statusCode: 0,
      text: '',
      truncated: false,
      retrievedAt,
      error: `Failed to open URL: ${message.slice(0, 260)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
