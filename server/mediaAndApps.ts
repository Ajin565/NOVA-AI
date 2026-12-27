import type { AppLaunchPayload, YouTubeTrack } from './types';

interface AppCatalogEntry {
  displayName: string;
  aliases: string[];
  packageName?: string;
  webUrl: string;
  searchUrlTemplate?: string;
  deepLinkScheme?: string;
  nativeOnly?: boolean;
  note: string;
}

const APP_CATALOG: AppCatalogEntry[] = [
  {
    displayName: 'YouTube',
    aliases: ['youtube', 'yt', 'you tube', 'யூடியூப்'],
    packageName: 'com.google.android.youtube',
    webUrl: 'https://www.youtube.com',
    searchUrlTemplate: 'https://www.youtube.com/results?search_query={q}',
    deepLinkScheme: 'vnd.youtube://',
    note: 'Opens the YouTube app on Android or YouTube in your browser.',
  },
  {
    displayName: 'YouTube Music',
    aliases: ['youtube music', 'yt music', 'music', 'music app', 'song app', 'இசை', 'பாடல்'],
    packageName: 'com.google.android.apps.youtube.music',
    webUrl: 'https://music.youtube.com',
    searchUrlTemplate: 'https://music.youtube.com/search?q={q}',
    note: 'Opens YouTube Music on Android or in your browser.',
  },
  {
    displayName: 'Chrome',
    aliases: ['chrome', 'google chrome', 'browser', 'குரோம்'],
    packageName: 'com.android.chrome',
    webUrl: 'https://www.google.com',
    searchUrlTemplate: 'https://www.google.com/search?q={q}',
    note: 'Launches Google Chrome on Android (or opens the web destination in your current browser on desktop).',
  },
  {
    displayName: 'Google',
    aliases: ['google', 'google search', 'கூகுள்'],
    packageName: 'com.google.android.googlequicksearchbox',
    webUrl: 'https://www.google.com',
    searchUrlTemplate: 'https://www.google.com/search?q={q}',
    note: 'Opens Google Search in the Google app or browser.',
  },
  {
    displayName: 'Spotify',
    aliases: ['spotify', 'ஸ்பாட்டிபை'],
    packageName: 'com.spotify.music',
    webUrl: 'https://open.spotify.com',
    searchUrlTemplate: 'https://open.spotify.com/search/{q}',
    note: 'Opens Spotify app on Android or Spotify Web Player.',
  },
  {
    displayName: 'Camera',
    aliases: ['camera', 'cam', 'கேமரா'],
    packageName: 'com.android.camera',
    webUrl: '',
    nativeOnly: true,
    note: 'Camera requires a native Android device intent (`android.media.action.IMAGE_CAPTURE`). Web browsers cannot launch the OS Camera app directly without native permission.',
  },
  {
    displayName: 'Google Maps',
    aliases: ['maps', 'google maps', 'map', 'வரைபடம்'],
    packageName: 'com.google.android.apps.maps',
    webUrl: 'https://maps.google.com',
    searchUrlTemplate: 'https://www.google.com/maps/search/?api=1&query={q}',
    note: 'Opens Google Maps on Android or in your browser.',
  },
  {
    displayName: 'Gmail',
    aliases: ['gmail', 'mail', 'email', 'ஜிமெயில்'],
    packageName: 'com.google.android.gm',
    webUrl: 'https://mail.google.com',
    note: 'Opens Gmail app on Android or Gmail web.',
  },
  {
    displayName: 'WhatsApp',
    aliases: ['whatsapp', 'whats app', 'வாட்ஸ்அப்'],
    packageName: 'com.whatsapp',
    webUrl: 'https://web.whatsapp.com',
    note: 'Opens WhatsApp on Android or WhatsApp Web.',
  },
  {
    displayName: 'GitHub',
    aliases: ['github', 'git hub'],
    packageName: 'com.github.android',
    webUrl: 'https://github.com',
    searchUrlTemplate: 'https://github.com/search?q={q}',
    note: 'Opens GitHub app on Android or GitHub in your browser.',
  },
  {
    displayName: 'Wikipedia',
    aliases: ['wikipedia', 'wiki'],
    packageName: 'org.wikipedia',
    webUrl: 'https://www.wikipedia.org',
    searchUrlTemplate: 'https://en.wikipedia.org/wiki/Special:Search?search={q}',
    note: 'Opens Wikipedia in your browser or Android app.',
  },
  {
    displayName: 'Instagram',
    aliases: ['instagram', 'insta'],
    packageName: 'com.instagram.android',
    webUrl: 'https://www.instagram.com',
    note: 'Opens Instagram app on Android or Instagram web.',
  },
  {
    displayName: 'Settings',
    aliases: ['settings', 'phone settings', 'அமைப்புகள்'],
    packageName: 'com.android.settings',
    webUrl: '',
    nativeOnly: true,
    note: 'System Settings can only be launched directly inside an Android native companion app.',
  },
];

export function buildAndroidIntentUri(opts: {
  url?: string;
  packageName?: string;
  action?: string;
  browserFallbackUrl?: string;
}): string {
  const parts: string[] = [];
  if (opts.packageName) {
    parts.push(`package=${opts.packageName.replace(/[^a-zA-Z0-9._]/g, '')}`);
  }
  if (opts.action) {
    parts.push(`action=${opts.action}`);
  }

  let body = 'launch';
  if (opts.url && /^https?:\/\//i.test(opts.url)) {
    const parsed = new URL(opts.url);
    parts.unshift(`scheme=${parsed.protocol.replace(':', '')}`);
    body = `${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`;
  }

  if (opts.browserFallbackUrl && /^https?:\/\//i.test(opts.browserFallbackUrl)) {
    parts.push(`S.browser_fallback_url=${encodeURIComponent(opts.browserFallbackUrl)}`);
  }

  return `intent://${body}#Intent;${parts.join(';')};end`;
}

export function buildYouTubeIntentUri(videoId: string): string {
  const safeId = videoId.replace(/[^a-zA-Z0-9_-]/g, '');
  const watchUrl = `https://www.youtube.com/watch?v=${safeId}`;
  return buildAndroidIntentUri({
    url: watchUrl,
    packageName: 'com.google.android.youtube',
    browserFallbackUrl: watchUrl,
  });
}

function normalizeSafeWebUrl(rawUrl?: string): string | null {
  if (!rawUrl) return null;
  let candidate = rawUrl.trim();
  if (!candidate) return null;
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = candidate.includes('.') ? `https://${candidate}` : '';
  }
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function resolveAppOrWebsite(params: {
  appName: string;
  url?: string;
  searchQuery?: string;
  packageName?: string;
}): AppLaunchPayload {
  const createdAt = new Date().toISOString();
  const rawName = params.appName.trim();
  const key = rawName.toLowerCase();
  const cleanSearch = params.searchQuery?.trim();
  const explicitUrl = normalizeSafeWebUrl(params.url);

  const match = APP_CATALOG.find(
    (entry) =>
      entry.aliases.some((alias) => key === alias || key.includes(alias)) ||
      (params.packageName && entry.packageName === params.packageName.trim())
  );

  if (match) {
    if (match.displayName === 'Camera') {
      return {
        appName: match.displayName,
        packageName: match.packageName,
        webUrl: '',
        androidIntentUri: 'intent:#Intent;action=android.media.action.IMAGE_CAPTURE;end',
        browserFallbackUrl: '',
        supportedOnWeb: false,
        nativeOnly: true,
        note: match.note,
        createdAt,
      };
    }

    if (match.displayName === 'Settings') {
      return {
        appName: match.displayName,
        packageName: match.packageName,
        webUrl: '',
        androidIntentUri: 'intent:#Intent;action=android.settings.SETTINGS;end',
        browserFallbackUrl: '',
        supportedOnWeb: false,
        nativeOnly: true,
        note: match.note,
        createdAt,
      };
    }

    const webUrl = explicitUrl
      ? explicitUrl
      : cleanSearch && match.searchUrlTemplate
        ? match.searchUrlTemplate.replace('{q}', encodeURIComponent(cleanSearch))
        : match.webUrl;

    const androidIntentUri = webUrl
      ? buildAndroidIntentUri({
          url: webUrl,
          packageName: match.packageName,
          browserFallbackUrl: webUrl,
        })
      : match.packageName
        ? buildAndroidIntentUri({ packageName: match.packageName })
        : undefined;

    return {
      appName: cleanSearch ? `${match.displayName} Search` : match.displayName,
      packageName: match.packageName,
      webUrl,
      androidIntentUri,
      deepLinkUri: match.deepLinkScheme && !cleanSearch ? match.deepLinkScheme : undefined,
      browserFallbackUrl: webUrl,
      isSearchAction: Boolean(cleanSearch),
      searchQuery: cleanSearch,
      supportedOnWeb: Boolean(webUrl),
      nativeOnly: match.nativeOnly,
      note: match.note,
      createdAt,
    };
  }

  // Fallback for arbitrary domain / website name or custom Android package
  const safePkg = params.packageName?.replace(/[^a-zA-Z0-9._]/g, '');
  const guessedUrl =
    explicitUrl ||
    (rawName.includes('.')
      ? normalizeSafeWebUrl(rawName)
      : cleanSearch
        ? `https://www.google.com/search?q=${encodeURIComponent(`${rawName} ${cleanSearch}`.trim())}`
        : `https://www.google.com/search?q=${encodeURIComponent(rawName)}`);

  const finalWebUrl = guessedUrl || 'https://www.google.com';
  return {
    appName: rawName || 'Website',
    packageName: safePkg || undefined,
    webUrl: finalWebUrl,
    androidIntentUri: buildAndroidIntentUri({
      url: finalWebUrl,
      packageName: safePkg || undefined,
      browserFallbackUrl: finalWebUrl,
    }),
    browserFallbackUrl: finalWebUrl,
    isSearchAction: Boolean(cleanSearch),
    searchQuery: cleanSearch,
    supportedOnWeb: true,
    note: safePkg
      ? `Prepared Android intent for "${safePkg}" with web fallback.`
      : 'Opens directly in your browser.',
    createdAt,
  };
}

function isValidYouTubeId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{11}$/.test(id);
}

/**
 * Searches real YouTube live and extracts actual playable videoIds, titles,
 * channels, durations, and official watch/intent URLs.
 */
export async function searchYouTubeVideos(
  query: string,
  options: { limit?: number; signal?: AbortSignal } = {}
): Promise<{ query: string; tracks: YouTubeTrack[]; error?: string }> {
  const cleanQuery = query.trim().slice(0, 240);
  const limit = Math.min(8, Math.max(1, options.limit ?? 6));
  if (!cleanQuery) {
    return { query: '', tracks: [], error: 'Song or video search query cannot be empty.' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  const onExternalAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(cleanQuery)}&hl=en`;
    const res = await fetch(searchUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });

    if (!res.ok) {
      throw new Error(`YouTube search returned HTTP ${res.status}.`);
    }

    const html = await res.text();
    const match = html.match(/var ytInitialData = (\{[\s\S]*?\});<\/script>/);
    const tracks: YouTubeTrack[] = [];
    const seen = new Set<string>();

    if (match?.[1]) {
      const data = JSON.parse(match[1]) as {
        contents?: {
          twoColumnSearchResultsRenderer?: {
            primaryContents?: {
              sectionListRenderer?: {
                contents?: Array<{
                  itemSectionRenderer?: {
                    contents?: Array<{
                      videoRenderer?: {
                        videoId?: string;
                        title?: { runs?: Array<{ text?: string }> };
                        ownerText?: { runs?: Array<{ text?: string }> };
                        lengthText?: { simpleText?: string };
                        viewCountText?: { simpleText?: string };
                      };
                    }>;
                  };
                }>;
              };
            };
          };
        };
      };

      const sections =
        data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
      for (const sec of sections) {
        const items = sec?.itemSectionRenderer?.contents || [];
        for (const item of items) {
          const v = item?.videoRenderer;
          const id = v?.videoId || '';
          if (!isValidYouTubeId(id) || seen.has(id)) continue;
          seen.add(id);
          const title = (v?.title?.runs || []).map((r) => r.text || '').join('').trim() || 'YouTube Video';
          const channel = (v?.ownerText?.runs || []).map((r) => r.text || '').join('').trim() || 'YouTube';
          tracks.push({
            videoId: id,
            title,
            channel,
            duration: v?.lengthText?.simpleText || '',
            views: v?.viewCountText?.simpleText || undefined,
            url: `https://www.youtube.com/watch?v=${id}`,
            androidIntentUri: buildYouTubeIntentUri(id),
          });
          if (tracks.length >= limit) break;
        }
        if (tracks.length >= limit) break;
      }
    }

    // Secondary fallback: regex extract real watch?v= IDs if ytInitialData structure changes
    if (tracks.length === 0) {
      const idMatches = [...html.matchAll(/"videoId":"([a-zA-Z0-9_-]{11})"/g)];
      for (const m of idMatches) {
        const id = m[1];
        if (!isValidYouTubeId(id) || seen.has(id)) continue;
        seen.add(id);
        tracks.push({
          videoId: id,
          title: `${cleanQuery} — YouTube Video`,
          channel: 'YouTube',
          duration: '',
          url: `https://www.youtube.com/watch?v=${id}`,
          androidIntentUri: buildYouTubeIntentUri(id),
        });
        if (tracks.length >= limit) break;
      }
    }

    if (tracks.length === 0) {
      return {
        query: cleanQuery,
        tracks: [],
        error: `No playable YouTube videos found for "${cleanQuery}".`,
      };
    }

    return { query: cleanQuery, tracks };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      query: cleanQuery,
      tracks: [],
      error: `YouTube search failed: ${message.slice(0, 200)}`,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
