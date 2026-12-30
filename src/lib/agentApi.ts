import type { NovaLanguage } from './constants';
import { getOwnerIdToken } from './api';

export type AgentExecutionStatus =
  | 'Pending'
  | 'Listening'
  | 'Understanding command'
  | 'Searching'
  | 'Opening application'
  | 'Navigating browser'
  | 'Loading media'
  | 'Playing'
  | 'Paused'
  | 'Waiting for user interaction'
  | 'Running'
  | 'Waiting for permission'
  | 'Needs user confirmation'
  | 'Completed and verified'
  | 'Failed';

export interface AgentCapabilities {
  geminiConfigured: boolean;
  liveSearchAvailable: boolean;
  playwrightAvailable: boolean;
  chromiumExecutable: string | null;
  nodeVersion: string;
  pythonAvailable: boolean;
  pythonVersion: string | null;
  bunAvailable: boolean;
  desktopCompanionConnected: boolean;
  androidCompanionAvailable: boolean;
  sandboxRootInfo: string;
}

export interface AgentSearchSource {
  title: string;
  url: string;
  snippet?: string;
  publishedDate?: string;
  sourceType: 'official' | 'news' | 'reference' | 'web';
  verified: boolean;
}

export interface AgentBrowserSnapshot {
  url: string;
  title: string;
  textPreview: string;
  interactiveCount: number;
  captchaDetected: boolean;
  loginWallDetected: boolean;
  screenshotDataUrl?: string;
  capturedAt: string;
}

export interface AgentYouTubeTrack {
  videoId: string;
  title: string;
  channel: string;
  duration: string;
  views?: string;
  url: string;
  androidIntentUri: string;
}

export interface AgentMediaAction {
  action: 'play' | 'search' | 'pause' | 'resume' | 'stop' | 'next';
  query?: string;
  tracks: AgentYouTubeTrack[];
  activeIndex: number;
  autoPlayRequested?: boolean;
  retrievedAt: string;
}

export interface AgentAppLaunch {
  appName: string;
  packageName?: string;
  webUrl: string;
  androidIntentUri?: string;
  deepLinkUri?: string;
  browserFallbackUrl: string;
  isSearchAction?: boolean;
  searchQuery?: string;
  supportedOnWeb: boolean;
  nativeOnly?: boolean;
  note: string;
  createdAt: string;
}

export interface AgentWindowsAction {
  action:
    | 'discover_apps'
    | 'list_open_windows'
    | 'open_app'
    | 'close_app'
    | 'switch_window'
    | 'window_action'
    | 'mouse_action'
    | 'keyboard_action'
    | 'type_text'
    | 'open_and_type'
    | 'ui_click_element'
    | 'browser_navigate'
    | 'browser_click'
    | 'browser_fill'
    | 'browser_read_page'
    | 'browser_maps'
    | 'browser_maps_directions'
    | 'browser_youtube_play'
    | 'get_screen_state'
    | 'write_in_app'
    | 'manage_files'
    | 'system_action'
    | 'get_system_status'
    | 'compose_email';
  params: Record<string, unknown>;
  description: string;
  transport?: 'relay' | 'local_bridge';
  commandId?: string;
  executed?: boolean;
  verified?: boolean;
  verificationStatus?: string;
  summary?: string;
  error?: string;
  pendingEmail?: {
    confirmationId: string;
    recipient: string;
    subject: string;
    bodyPreview: string;
    attachment?: string | null;
  };
  mailtoUrl?: string;
  bridgeUrl: string;
  createdAt: string;
}

export interface AgentSandboxFile {
  path: string;
  name: string;
  isDirectory: boolean;
  size: number;
  updatedAt: string;
}

export interface AgentTerminalResult {
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  killed: boolean;
  truncated: boolean;
  passed: boolean;
}

export interface AgentToolRecord {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: AgentExecutionStatus;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  summary: string;
  output?: unknown;
  verified: boolean;
  error?: string;
}

export interface AgentPlanStep {
  id: string;
  label: string;
  status: AgentExecutionStatus;
}

export interface AgentStepEvent {
  phase: 'understand' | 'plan' | 'observe' | 'act' | 'verify' | 'recover';
  app?: string;
  action?: string;
  summary: string;
  status: AgentExecutionStatus;
  timestamp: string;
}

export interface AgentPendingConfirmation {
  confirmationId: string;
  runId: string;
  toolName: string;
  args: Record<string, unknown>;
  reason: string;
  riskLevel: 'medium' | 'high';
  createdAt: string;
}

async function authHeaders(): Promise<Record<string, string>> {
  const token = await getOwnerIdToken();
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

async function agentJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = await authHeaders();
  const res = await fetch(url, {
    ...init,
    headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status}).`);
  }
  return data;
}

export function fetchAgentCapabilities(): Promise<AgentCapabilities> {
  return agentJson<AgentCapabilities>('/api/agent/capabilities');
}

export function stopAgentRunApi(): Promise<{
  ok: boolean;
  stoppedRun: boolean;
  stoppedProcess: boolean;
  sentToCompanion?: boolean;
  cancelledCommands?: number;
}> {
  return agentJson('/api/agent/stop', { method: 'POST' });
}

export function confirmAgentActionApi(
  confirmationId: string,
  approved: boolean
): Promise<{
  approved: boolean;
  ok?: boolean;
  status: AgentExecutionStatus;
  summary: string;
  data?: unknown;
  browserSnapshot?: AgentBrowserSnapshot;
  terminalOutput?: AgentTerminalResult;
  fileChanged?: { projectId: string; path: string; action: 'create' | 'edit' | 'delete' };
}> {
  return agentJson('/api/agent/confirm', {
    method: 'POST',
    body: JSON.stringify({ confirmationId, approved }),
  });
}

export interface AgentStreamHandlers {
  onRunStarted?: (data: { runId: string; projectId: string; goal: string; status: AgentExecutionStatus }) => void;
  onPlan?: (data: { steps: AgentPlanStep[] }) => void;
  onAgentStep?: (data: AgentStepEvent) => void;
  onStatus?: (data: { status: AgentExecutionStatus; message: string }) => void;
  onToolStart?: (data: AgentToolRecord) => void;
  onToolResult?: (data: AgentToolRecord) => void;
  onSources?: (data: { sources: AgentSearchSource[] }) => void;
  onScreenshot?: (data: { snapshot: AgentBrowserSnapshot }) => void;
  onMediaAction?: (data: AgentMediaAction) => void;
  onAppLaunch?: (data: AgentAppLaunch) => void;
  onWindowsAction?: (data: AgentWindowsAction) => void;
  onFileChange?: (data: { projectId: string; path: string; action: 'create' | 'edit' | 'delete' }) => void;
  onTerminal?: (data: AgentTerminalResult) => void;
  onConfirmation?: (data: AgentPendingConfirmation) => void;
  onDelta?: (text: string) => void;
  onError?: (message: string) => void;
  onDone?: (data: {
    runId: string;
    status: AgentExecutionStatus;
    answer: string;
    sources: AgentSearchSource[];
    tools: AgentToolRecord[];
  }) => void;
}

export async function runAutonomousAgentStream(
  params: {
    goal: string;
    projectId: string;
    language: NovaLanguage;
    history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  },
  handlers: AgentStreamHandlers,
  signal?: AbortSignal
): Promise<void> {
  const headers = await authHeaders();
  const res = await fetch('/api/agent/run/stream', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
    signal,
  });

  if (!res.ok || !res.body) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Autonomous agent request failed (${res.status}).`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatchBlock = (block: string) => {
    const lines = block.split('\n');
    let eventName = 'message';
    let dataLine = '';
    for (const line of lines) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
    }
    if (!dataLine) return;
    let payload: unknown;
    try {
      payload = JSON.parse(dataLine);
    } catch {
      return;
    }

    switch (eventName) {
      case 'run_started':
        handlers.onRunStarted?.(payload as { runId: string; projectId: string; goal: string; status: AgentExecutionStatus });
        break;
      case 'plan':
        handlers.onPlan?.(payload as { steps: AgentPlanStep[] });
        break;
      case 'agent_step':
        handlers.onAgentStep?.(payload as AgentStepEvent);
        break;
      case 'status':
        handlers.onStatus?.(payload as { status: AgentExecutionStatus; message: string });
        break;
      case 'tool_start':
        handlers.onToolStart?.(payload as AgentToolRecord);
        break;
      case 'tool_result':
        handlers.onToolResult?.(payload as AgentToolRecord);
        break;
      case 'sources':
        handlers.onSources?.(payload as { sources: AgentSearchSource[] });
        break;
      case 'screenshot':
        handlers.onScreenshot?.(payload as { snapshot: AgentBrowserSnapshot });
        break;
      case 'media_action':
        handlers.onMediaAction?.(payload as AgentMediaAction);
        break;
      case 'app_launch':
        handlers.onAppLaunch?.(payload as AgentAppLaunch);
        break;
      case 'windows_action':
        handlers.onWindowsAction?.(payload as AgentWindowsAction);
        break;
      case 'file_change':
        handlers.onFileChange?.(payload as { projectId: string; path: string; action: 'create' | 'edit' | 'delete' });
        break;
      case 'terminal':
        handlers.onTerminal?.(payload as AgentTerminalResult);
        break;
      case 'confirmation_required':
        handlers.onConfirmation?.(payload as AgentPendingConfirmation);
        break;
      case 'delta':
        handlers.onDelta?.(String((payload as { text?: string }).text || ''));
        break;
      case 'error':
        handlers.onError?.(String((payload as { message?: string }).message || 'Unknown error'));
        break;
      case 'done':
        handlers.onDone?.(
          payload as {
            runId: string;
            status: AgentExecutionStatus;
            answer: string;
            sources: AgentSearchSource[];
            tools: AgentToolRecord[];
          }
        );
        break;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx = buffer.indexOf('\n\n');
    while (idx !== -1) {
      const chunk = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 2);
      if (chunk) dispatchBlock(chunk);
      idx = buffer.indexOf('\n\n');
    }
  }
  if (buffer.trim()) {
    dispatchBlock(buffer.trim());
  }
}

// Direct Browser Controls
export const agentBrowserNavigate = (url: string) =>
  agentJson<{ ok: boolean; snapshot: AgentBrowserSnapshot }>('/api/agent/browser/navigate', {
    method: 'POST',
    body: JSON.stringify({ url }),
  });

export const agentBrowserClick = (selector: string) =>
  agentJson<{ ok: boolean; snapshot: AgentBrowserSnapshot }>('/api/agent/browser/click', {
    method: 'POST',
    body: JSON.stringify({ selector }),
  });

export const agentBrowserType = (selector: string, text: string, submit = false) =>
  agentJson<{ ok: boolean; snapshot: AgentBrowserSnapshot }>('/api/agent/browser/type', {
    method: 'POST',
    body: JSON.stringify({ selector, text, submit }),
  });

export const agentBrowserScroll = (direction: 'up' | 'down' | 'top' | 'bottom', amount = 650) =>
  agentJson<{ ok: boolean; snapshot: AgentBrowserSnapshot }>('/api/agent/browser/scroll', {
    method: 'POST',
    body: JSON.stringify({ direction, amount }),
  });

export const agentBrowserScreenshot = () =>
  agentJson<{ ok: boolean; snapshot: AgentBrowserSnapshot }>('/api/agent/browser/screenshot', {
    method: 'POST',
  });

export const agentBrowserClose = () =>
  agentJson<{ ok: boolean }>('/api/agent/browser/close', { method: 'POST' });

// Direct Sandbox Controls
export const listCodingProjectsApi = () =>
  agentJson<{ ok: boolean; projects: string[] }>('/api/agent/coding/projects');

export const createCodingProjectApi = (projectId: string, template: 'empty' | 'node' | 'python' | 'html') =>
  agentJson<{ ok: boolean; projectId: string; files: AgentSandboxFile[] }>('/api/agent/coding/projects', {
    method: 'POST',
    body: JSON.stringify({ projectId, template }),
  });

export const listCodingFilesApi = (projectId: string) =>
  agentJson<{ ok: boolean; projectId: string; files: AgentSandboxFile[] }>(
    `/api/agent/coding/files?projectId=${encodeURIComponent(projectId)}`
  );

export const readCodingFileApi = (projectId: string, filePath: string) =>
  agentJson<{ ok: boolean; path: string; content: string; size: number }>('/api/agent/coding/read', {
    method: 'POST',
    body: JSON.stringify({ projectId, path: filePath }),
  });

export const writeCodingFileApi = (projectId: string, filePath: string, content: string) =>
  agentJson<{ ok: boolean; path: string; size: number; created: boolean }>('/api/agent/coding/write', {
    method: 'POST',
    body: JSON.stringify({ projectId, path: filePath, content }),
  });

export const deleteCodingFileApi = (projectId: string, filePath: string) =>
  agentJson<{ ok: boolean; path: string; deleted: boolean }>('/api/agent/coding/delete', {
    method: 'POST',
    body: JSON.stringify({ projectId, path: filePath, confirmed: true }),
  });

export const runCodingCommandApi = (projectId: string, command: string) =>
  agentJson<{ ok: boolean; result: AgentTerminalResult }>('/api/agent/coding/run', {
    method: 'POST',
    body: JSON.stringify({ projectId, command }),
  });

export const runCodingTestsApi = (projectId: string) =>
  agentJson<{ ok: boolean; result: AgentTerminalResult }>('/api/agent/coding/test', {
    method: 'POST',
    body: JSON.stringify({ projectId }),
  });
