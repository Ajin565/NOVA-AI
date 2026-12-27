import type { AgentExecutionStatus, AgentWindowsAction } from './agentApi';

const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8765';
const TOKEN_STORAGE_KEY = 'nova_windows_pairing_token';

export interface WindowsBridgeHealth {
  reachable: boolean;
  isWindows: boolean;
  smtpConfigured: boolean;
  geminiConfigured: boolean;
  screenUploadAllowed: boolean;
}

export function getSavedWindowsToken(): string {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function saveWindowsToken(token: string): void {
  try {
    const clean = token.trim();
    if (clean) localStorage.setItem(TOKEN_STORAGE_KEY, clean);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export async function probeWindowsBridge(bridgeUrl = DEFAULT_BRIDGE_URL): Promise<WindowsBridgeHealth> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 1400);
  try {
    const res = await fetch(`${bridgeUrl}/health`, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        reachable: false,
        isWindows: false,
        smtpConfigured: false,
        geminiConfigured: false,
        screenUploadAllowed: false,
      };
    }
    const data = (await res.json()) as Partial<WindowsBridgeHealth>;
    return {
      reachable: true,
      isWindows: Boolean(data.isWindows),
      smtpConfigured: Boolean(data.smtpConfigured),
      geminiConfigured: Boolean(data.geminiConfigured),
      screenUploadAllowed: Boolean(data.screenUploadAllowed),
    };
  } catch {
    return {
      reachable: false,
      isWindows: false,
      smtpConfigured: false,
      geminiConfigured: false,
      screenUploadAllowed: false,
    };
  } finally {
    window.clearTimeout(timer);
  }
}

export interface WindowsExecutionOutcome {
  ok: boolean;
  status: AgentExecutionStatus;
  summary: string;
  needsToken?: boolean;
  bridgeOffline?: boolean;
  pendingEmail?: {
    confirmationId: string;
    recipient: string;
    subject: string;
    bodyPreview: string;
    attachment?: string | null;
  };
  mailtoUrl?: string;
}

export async function dispatchWindowsAction(
  payload: AgentWindowsAction,
  tokenOverride?: string
): Promise<WindowsExecutionOutcome> {
  const health = await probeWindowsBridge(payload.bridgeUrl || DEFAULT_BRIDGE_URL);
  if (!health.reachable) {
    return {
      ok: false,
      status: 'Waiting for permission',
      bridgeOffline: true,
      summary:
        'Windows Desktop Agent is not running on this computer (http://127.0.0.1:8765). Start windows_agent/start_nova_windows.bat on your Windows PC to execute real OS actions.',
    };
  }

  const token = (tokenOverride ?? getSavedWindowsToken()).trim();
  if (!token) {
    return {
      ok: false,
      status: 'Waiting for permission',
      needsToken: true,
      summary:
        'Windows Desktop Agent detected! Paste the private pairing token from windows_agent/.nova_pairing_token to authorize OS control.',
    };
  }

  try {
    const res = await fetch(`${payload.bridgeUrl || DEFAULT_BRIDGE_URL}/execute`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        action: payload.action,
        params: payload.params,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      status?: AgentExecutionStatus;
      summary?: string;
      error?: string;
      pendingEmail?: WindowsExecutionOutcome['pendingEmail'];
      mailtoUrl?: string;
    };

    if (res.status === 401) {
      return {
        ok: false,
        status: 'Failed',
        needsToken: true,
        summary: 'Pairing token rejected by Windows Desktop Agent. Re-enter the token from windows_agent/.nova_pairing_token.',
      };
    }

    return {
      ok: Boolean(data.ok),
      status: data.status || (res.ok ? 'Completed and verified' : 'Failed'),
      summary: data.summary || data.error || 'Action processed by Windows Desktop Agent.',
      pendingEmail: data.pendingEmail,
      mailtoUrl: data.mailtoUrl,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'Failed',
      summary: `Could not reach Windows Desktop Agent: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function confirmWindowsEmail(
  confirmationId: string,
  approved: boolean,
  bridgeUrl = DEFAULT_BRIDGE_URL
): Promise<WindowsExecutionOutcome> {
  return dispatchWindowsAction({
    action: 'send_email_confirmed' as AgentWindowsAction['action'],
    params: { confirmationId, approved },
    description: approved ? 'Send confirmed email' : 'Cancel email draft',
    bridgeUrl,
    createdAt: new Date().toISOString(),
  });
}
