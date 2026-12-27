import { auth } from './firebase';
import type { NovaLanguage, NovaModelId, NovaThinkingLevel } from './constants';
import type {
  ComputerPlatform,
  PendingAttachment,
  ScreenObservationResult,
  WorkflowStep,
} from './types';

// In-memory short-lived ID token holder to skip redundant SDK roundtrips
let cachedToken: { uid: string; token: string; expMs: number } | null = null;

export function clearApiTokenCache() {
  cachedToken = null;
}

export async function getOwnerIdToken(): Promise<string> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Please sign in first.');
  }

  const now = Date.now();
  if (cachedToken && cachedToken.uid === user.uid && cachedToken.expMs - now > 60_000) {
    return cachedToken.token;
  }

  const idToken = await user.getIdToken();
  let expMs = now + 50 * 60_000;
  try {
    const parts = idToken.split('.');
    if (parts.length === 3) {
      const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: number };
      if (typeof payload.exp === 'number') expMs = payload.exp * 1000;
    }
  } catch {
    // Keep default conservative TTL
  }
  cachedToken = { uid: user.uid, token: idToken, expMs };
  return idToken;
}

async function getBearerHeaders(): Promise<Record<string, string>> {
  const idToken = await getOwnerIdToken();
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${idToken}`,
  };
}

function combineSignals(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs);

  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: { timeoutMs?: number; retries?: number; signal?: AbortSignal } = {}
): Promise<Response> {
  const { timeoutMs = 30_000, retries = 2, signal: externalSignal } = options;

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const { signal, cleanup } = combineSignals(timeoutMs, externalSignal);
    try {
      const res = await fetch(url, { ...init, signal });
      cleanup();
      if (res.ok || !isRetryableStatus(res.status) || attempt === retries) {
        return res;
      }
      const delay = Math.min(2500, 350 * 2 ** attempt) + Math.random() * 120;
      await new Promise((r) => setTimeout(r, delay));
    } catch (err) {
      cleanup();
      lastError = err;
      if (externalSignal?.aborted) throw err;
      if (attempt === retries) throw err;
      const delay = Math.min(2500, 350 * 2 ** attempt) + Math.random() * 120;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Network request failed.');
}

export interface StreamChatParams {
  model: NovaModelId;
  thinkingLevel?: NovaThinkingLevel;
  language: NovaLanguage;
  systemPrompt?: string;
  memories?: string[];
  knowledgeContext?: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  message: string;
  attachments?: PendingAttachment[];
  signal?: AbortSignal;
  onFirstToken?: (ms: number) => void;
  onDelta: (chunk: string) => void;
}

export async function streamNovaChat(params: StreamChatParams): Promise<string> {
  const headers = await getBearerHeaders();
  const startedAt = performance.now();
  let firstTokenFired = false;

  const { signal, cleanup } = combineSignals(60_000, params.signal);
  try {
    const response = await fetch('/api/ai/chat/stream', {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        model: params.model,
        thinkingLevel: params.thinkingLevel,
        language: params.language,
        systemPrompt: params.systemPrompt,
        memories: params.memories,
        knowledgeContext: params.knowledgeContext,
        history: params.history,
        message: params.message,
        attachments: params.attachments?.map((a) => ({
          name: a.name,
          mimeType: a.mimeType,
          data: a.data,
        })),
      }),
    });

    if (!response.ok || !response.body) {
      const errBody = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(errBody.error || `Chat request failed (${response.status}).`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let fullText = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split('\n\n');
      buffer = events.pop() || '';

      for (const rawEvent of events) {
        const line = rawEvent.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        const jsonStr = line.slice(5).trim();
        if (!jsonStr) continue;
        const evt = JSON.parse(jsonStr) as { type: string; text?: string; message?: string };
        if (evt.type === 'delta' && evt.text) {
          if (!firstTokenFired) {
            firstTokenFired = true;
            params.onFirstToken?.(Math.round(performance.now() - startedAt));
          }
          fullText += evt.text;
          params.onDelta(evt.text);
        } else if (evt.type === 'error') {
          throw new Error(evt.message || 'Streaming response failed.');
        }
      }
    }

    return fullText;
  } finally {
    cleanup();
  }
}

export async function apiPost<T>(
  path: string,
  body: Record<string, unknown>,
  options: { timeoutMs?: number; retries?: number; signal?: AbortSignal } = {}
): Promise<T> {
  const headers = await getBearerHeaders();
  const res = await fetchWithRetry(
    path,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    },
    { timeoutMs: options.timeoutMs ?? 30_000, retries: options.retries ?? 2, signal: options.signal }
  );
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status}).`);
  }
  return data;
}

export async function transcribeAudio(
  audioBase64: string,
  mimeType: string,
  language: NovaLanguage,
  signal?: AbortSignal
): Promise<string> {
  const data = await apiPost<{ text: string }>(
    '/api/ai/transcribe',
    { audioBase64, mimeType, language },
    { timeoutMs: 25_000, retries: 1, signal }
  );
  return data.text;
}

export async function synthesizeSpeech(
  text: string,
  language: NovaLanguage,
  voice: 'Kore' | 'Zephyr' | 'Puck' | 'Charon' | 'Fenrir' = 'Kore',
  signal?: AbortSignal
): Promise<{ audioBase64: string; mimeType: string }> {
  return apiPost('/api/ai/tts', { text, language, voice }, { timeoutMs: 25_000, retries: 1, signal });
}

// Progressive streaming PCM playback: starts speaking on first audio chunk via AudioContext
export interface StreamingTtsController {
  stop: () => void;
  finished: Promise<void>;
}

export async function streamSpeechPlayback(params: {
  text: string;
  language: NovaLanguage;
  voice?: 'Kore' | 'Zephyr' | 'Puck' | 'Charon' | 'Fenrir';
  signal?: AbortSignal;
  onFirstAudio?: (ms: number) => void;
  onLevel?: (level: number) => void;
}): Promise<StreamingTtsController> {
  const headers = await getBearerHeaders();
  const controller = new AbortController();
  const startedAt = performance.now();
  let firstAudioFired = false;

  const onExternalAbort = () => controller.abort();
  params.signal?.addEventListener('abort', onExternalAbort, { once: true });

  const response = await fetch('/api/ai/tts/stream', {
    method: 'POST',
    headers,
    signal: controller.signal,
    body: JSON.stringify({
      text: params.text,
      language: params.language,
      voice: params.voice || 'Kore',
    }),
  });

  if (!response.ok || !response.body) {
    params.signal?.removeEventListener('abort', onExternalAbort);
    throw new Error(`Streaming TTS failed (${response.status}).`);
  }

  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const audioCtx = new AudioCtx({ sampleRate: 24000 });
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume().catch(() => {});
  }

  let nextStartTime = audioCtx.currentTime;
  const sources: AudioBufferSourceNode[] = [];
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    controller.abort();
    params.signal?.removeEventListener('abort', onExternalAbort);
    for (const s of sources) {
      try {
        s.stop();
      } catch {
        // Already ended
      }
    }
    sources.length = 0;
    params.onLevel?.(0);
    void audioCtx.close().catch(() => {});
  };

  const schedulePcmBase64 = (base64: string, sampleRate: number) => {
    if (stopped) return;
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    const sampleCount = Math.floor(bytes.byteLength / 2);
    if (sampleCount <= 0) return;

    const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
    const float32 = new Float32Array(sampleCount);
    let energy = 0;
    for (let i = 0; i < sampleCount; i++) {
      const sample = view.getInt16(i * 2, true) / 32768;
      float32[i] = sample;
      energy += Math.abs(sample);
    }

    const avgLevel = Math.min(1, (energy / sampleCount) * 4.5);
    params.onLevel?.(avgLevel);

    const audioBuffer = audioCtx.createBuffer(1, sampleCount, sampleRate);
    audioBuffer.copyToChannel(float32, 0);

    const src = audioCtx.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(audioCtx.destination);
    sources.push(src);

    const startAt = Math.max(audioCtx.currentTime + 0.015, nextStartTime);
    src.start(startAt);
    nextStartTime = startAt + audioBuffer.duration;
  };

  const finished = (async () => {
    try {
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split('\n\n');
        buffer = events.pop() || '';

        for (const rawEvent of events) {
          const line = rawEvent.split('\n').find((l) => l.startsWith('data:'));
          if (!line) continue;
          const evt = JSON.parse(line.slice(5).trim()) as {
            type: string;
            data?: string;
            sampleRate?: number;
            message?: string;
          };
          if (evt.type === 'audio' && evt.data) {
            if (!firstAudioFired) {
              firstAudioFired = true;
              params.onFirstAudio?.(Math.round(performance.now() - startedAt));
            }
            schedulePcmBase64(evt.data, evt.sampleRate || 24000);
          } else if (evt.type === 'error') {
            throw new Error(evt.message || 'Audio stream error.');
          }
        }
      }

      if (!stopped) {
        const remainingMs = Math.max(0, (nextStartTime - audioCtx.currentTime) * 1000);
        if (remainingMs > 0) {
          await new Promise((r) => setTimeout(r, remainingMs + 50));
        }
      }
    } finally {
      params.signal?.removeEventListener('abort', onExternalAbort);
      params.onLevel?.(0);
      if (!stopped) {
        stopped = true;
        void audioCtx.close().catch(() => {});
      }
    }
  })();

  return { stop, finished };
}

export async function extractMemorySuggestions(
  text: string
): Promise<Array<{ title: string; content: string; category: 'preference' | 'instruction' | 'profile' | 'project' | 'fact' }>> {
  const data = await apiPost<{
    suggestions: Array<{ title: string; content: string; category: 'preference' | 'instruction' | 'profile' | 'project' | 'fact' }>;
  }>('/api/ai/memory/extract', { text }, { timeoutMs: 18_000, retries: 1 });
  return data.suggestions;
}

export async function runSkillApi(params: {
  name: string;
  instructions: string;
  input: string;
  model: NovaModelId;
  language: NovaLanguage;
}): Promise<string> {
  const data = await apiPost<{ output: string }>('/api/ai/skills/run', params, { timeoutMs: 40_000, retries: 1 });
  return data.output;
}

export async function analyzeDocumentApi(params: {
  title: string;
  content?: string;
  fileBase64?: string;
  mimeType?: string;
}): Promise<{ summary: string; tags: string[]; extractedText: string }> {
  return apiPost('/api/ai/documents/analyze', params, { timeoutMs: 45_000, retries: 1 });
}

export async function askKnowledgeBaseApi(params: {
  question: string;
  documents: Array<{ title: string; summary: string; content: string }>;
  language: NovaLanguage;
}): Promise<string> {
  const data = await apiPost<{ answer: string }>('/api/ai/documents/ask', params, { timeoutMs: 35_000, retries: 1 });
  return data.answer;
}

export async function runWorkflowApi(params: {
  workflowName: string;
  inputText: string;
  language: NovaLanguage;
  steps: WorkflowStep[];
}): Promise<{
  status: 'completed' | 'failed';
  finalOutput: string;
  trace: Array<{ stepTitle: string; type: string; output: string }>;
  stepCount: number;
  durationMs: number;
}> {
  return apiPost('/api/ai/workflows/run', params, { timeoutMs: 60_000, retries: 0 });
}

export async function devAssistApi(params: {
  mode: 'generate' | 'debug' | 'explain' | 'docs';
  language: string;
  code: string;
  prompt: string;
}): Promise<string> {
  const data = await apiPost<{ output: string }>('/api/ai/dev/assist', params, { timeoutMs: 45_000, retries: 1 });
  return data.output;
}

export async function testExternalApi(params: {
  url: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
}): Promise<{
  status: number;
  statusText: string;
  durationMs: number;
  headers: Record<string, string>;
  body: string;
}> {
  return apiPost('/api/ai/dev/test-api', params, { timeoutMs: 12_000, retries: 0 });
}

export async function probeMcpServerApi(params: {
  url: string;
  transport: 'sse' | 'streamable_http';
}): Promise<{
  reachable: boolean;
  httpStatus: number;
  tools: Array<{ name: string; description: string }>;
  note: string;
}> {
  return apiPost('/api/ai/mcp/probe', params, { timeoutMs: 12_000, retries: 0 });
}

export async function observeScreenApi(
  params: {
    frameBase64: string;
    mimeType?: 'image/jpeg' | 'image/png' | 'image/webp';
    goal: string;
    platform: ComputerPlatform;
    language: NovaLanguage;
    mode: 'fast' | 'smart';
    steeringNotes: string[];
    previousActions: Array<{
      actionType: string;
      targetLabel: string;
      status: string;
      valuePreview?: string;
    }>;
    memories: string[];
  },
  signal?: AbortSignal
): Promise<ScreenObservationResult> {
  return apiPost('/api/ai/agent/observe', params, {
    timeoutMs: 32_000,
    retries: 1,
    signal,
  });
}

export async function steerAgentApi(
  params: {
    instruction: string;
    currentGoal: string;
    language: NovaLanguage;
  },
  signal?: AbortSignal
): Promise<{
  intent: 'stop' | 'pause' | 'resume' | 'replan' | 'constrain';
  reply: string;
  constraintSummary: string;
}> {
  return apiPost('/api/ai/agent/steer', params, {
    timeoutMs: 12_000,
    retries: 0,
    signal,
  });
}
