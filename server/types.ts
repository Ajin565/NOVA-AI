export type ExecutionStatus =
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

export interface SearchSource {
  title: string;
  url: string;
  snippet?: string;
  publishedDate?: string;
  sourceType: 'official' | 'news' | 'reference' | 'web';
  verified: boolean;
}

export interface SearchResultPayload {
  query: string;
  answer: string;
  sources: SearchSource[];
  retrievedAt: string;
  liveVerified: boolean;
  error?: string;
}

export interface OpenUrlResultPayload {
  url: string;
  finalUrl: string;
  title: string;
  contentType: string;
  statusCode: number;
  text: string;
  truncated: boolean;
  retrievedAt: string;
  error?: string;
}

export interface BrowserSnapshot {
  url: string;
  title: string;
  textPreview: string;
  interactiveCount: number;
  captchaDetected: boolean;
  loginWallDetected: boolean;
  screenshotDataUrl?: string;
  capturedAt: string;
}

export interface YouTubeTrack {
  videoId: string;
  title: string;
  channel: string;
  duration: string;
  views?: string;
  url: string;
  androidIntentUri: string;
}

export interface MediaActionPayload {
  action: 'play' | 'search' | 'pause' | 'resume' | 'stop' | 'next';
  query?: string;
  tracks: YouTubeTrack[];
  activeIndex: number;
  autoPlayRequested?: boolean;
  retrievedAt: string;
}

export interface AppLaunchPayload {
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

export interface SandboxFileEntry {
  path: string;
  name: string;
  isDirectory: boolean;
  size: number;
  updatedAt: string;
}

export interface SandboxCommandResult {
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

export interface ToolExecutionRecord {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: ExecutionStatus;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  summary: string;
  output?: unknown;
  verified: boolean;
  error?: string;
}

export interface PlanStep {
  id: string;
  label: string;
  toolHint?: string;
  status: ExecutionStatus;
}

export interface PendingConfirmation {
  confirmationId: string;
  runId: string;
  toolName: string;
  args: Record<string, unknown>;
  reason: string;
  riskLevel: 'medium' | 'high';
  createdAt: string;
}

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

export interface ToolContext {
  ownerUid: string;
  runId: string;
  projectId: string;
  language: 'en' | 'ta' | 'bilingual';
  signal?: AbortSignal;
  emit: (event: string, data: unknown) => void;
}

export interface WindowsActionPayload {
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

export interface ToolRunResult {
  ok: boolean;
  status: ExecutionStatus;
  summary: string;
  data: unknown;
  verified: boolean;
  error?: string;
  sources?: SearchSource[];
  browserSnapshot?: BrowserSnapshot;
  mediaAction?: MediaActionPayload;
  appLaunch?: AppLaunchPayload;
  windowsAction?: WindowsActionPayload;
  fileChanged?: { projectId: string; path: string; action: 'create' | 'edit' | 'delete' };
  terminalOutput?: SandboxCommandResult;
}
