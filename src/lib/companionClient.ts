import { getOwnerIdToken } from './api';
import type { AgentExecutionStatus } from './agentApi';

export type CompanionConnectionStatus =
  | 'Disconnected'
  | 'Connecting'
  | 'Authentication required'
  | 'Connected'
  | 'Execution busy'
  | 'Execution failed';

export interface CompanionDevicePermissions {
  allowMouseKeyboard: boolean;
  allowBrowserAutomation: boolean;
  allowScreenCapture: boolean;
}

export interface CompanionPublicDevice {
  deviceId: string;
  deviceName: string;
  osVersion: string;
  appVersion: string;
  capabilities: string[];
  permissions: CompanionDevicePermissions;
  pairedAt: string;
  lastSeenAt: string;
  online: boolean;
}

export interface CompanionActivePairing {
  sessionId: string;
  pairingCode: string;
  qrPayload: string;
  expiresAt: string;
  status: 'pending' | 'approved';
}

export interface CompanionStateSnapshot {
  status: CompanionConnectionStatus;
  connected: boolean;
  busy: boolean;
  ownerEmail: string | null;
  device: CompanionPublicDevice | null;
  activeCommandId: string | null;
  activePairing: CompanionActivePairing | null;
  lastError: string | null;
  lastUpdatedAt: string;
}

export const INITIAL_COMPANION_STATE: CompanionStateSnapshot = {
  status: 'Disconnected',
  connected: false,
  busy: false,
  ownerEmail: null,
  device: null,
  activeCommandId: null,
  activePairing: null,
  lastError: null,
  lastUpdatedAt: '',
};

async function ownerFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await getOwnerIdToken();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(path, { ...init, headers });
}

export async function fetchCompanionStatus(): Promise<CompanionStateSnapshot> {
  const res = await ownerFetch('/api/companion/status');
  if (!res.ok) throw new Error('Could not load Windows Companion status.');
  const data = (await res.json()) as { state: CompanionStateSnapshot };
  return data.state;
}

export async function startWebPairing(): Promise<{
  ok: boolean;
  session?: CompanionActivePairing & { relayUrl?: string };
  state?: CompanionStateSnapshot;
  error?: string;
}> {
  const res = await ownerFetch('/api/companion/pair/start', { method: 'POST' });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    session?: CompanionActivePairing & { relayUrl?: string };
    state?: CompanionStateSnapshot;
    error?: string;
  };
  return {
    ok: Boolean(res.ok && data.ok),
    session: data.session,
    state: data.state,
    error: data.error,
  };
}

export async function cancelWebPairing(): Promise<CompanionStateSnapshot | null> {
  const res = await ownerFetch('/api/companion/pair/cancel', { method: 'POST' });
  if (!res.ok) return null;
  const data = (await res.json().catch(() => ({}))) as { state?: CompanionStateSnapshot };
  return data.state || null;
}

export async function reconnectCompanionDevice(): Promise<{
  ok: boolean;
  online: boolean;
  state?: CompanionStateSnapshot;
}> {
  const res = await ownerFetch('/api/companion/reconnect', { method: 'POST' });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    online?: boolean;
    state?: CompanionStateSnapshot;
  };
  return {
    ok: Boolean(res.ok && data.ok),
    online: Boolean(data.online),
    state: data.state,
  };
}

export async function approveCompanionPairingCode(
  pairingCode: string,
  deviceName?: string
): Promise<{ ok: boolean; state?: CompanionStateSnapshot; error?: string }> {
  const res = await ownerFetch('/api/companion/pair/approve', {
    method: 'POST',
    body: JSON.stringify({ pairingCode: pairingCode.trim(), deviceName }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    state?: CompanionStateSnapshot;
    error?: string;
  };
  return {
    ok: Boolean(res.ok && data.ok),
    state: data.state,
    error: data.error,
  };
}

export async function updateCompanionPermissions(
  permissions: Partial<CompanionDevicePermissions>
): Promise<{ ok: boolean; state?: CompanionStateSnapshot; error?: string }> {
  const res = await ownerFetch('/api/companion/permissions', {
    method: 'POST',
    body: JSON.stringify(permissions),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    state?: CompanionStateSnapshot;
    error?: string;
  };
  return { ok: Boolean(res.ok && data.ok), state: data.state, error: data.error };
}

export async function triggerCompanionEmergencyStop(): Promise<{
  ok: boolean;
  cancelledCommands: number;
  sentToCompanion: boolean;
  state?: CompanionStateSnapshot;
}> {
  const res = await ownerFetch('/api/companion/emergency-stop', { method: 'POST' });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    cancelledCommands?: number;
    sentToCompanion?: boolean;
    state?: CompanionStateSnapshot;
  };
  return {
    ok: Boolean(res.ok && data.ok),
    cancelledCommands: Number(data.cancelledCommands || 0),
    sentToCompanion: Boolean(data.sentToCompanion),
    state: data.state,
  };
}

export async function disconnectCompanionDevice(unpair = true): Promise<CompanionStateSnapshot | null> {
  const res = await ownerFetch('/api/companion/disconnect', {
    method: 'POST',
    body: JSON.stringify({ unpair }),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { state?: CompanionStateSnapshot };
  return data.state || null;
}

export async function sendConfirmedCompanionEmail(
  confirmationId: string,
  approved: boolean
): Promise<{ ok: boolean; status: AgentExecutionStatus; summary: string }> {
  const res = await ownerFetch('/api/companion/command', {
    method: 'POST',
    body: JSON.stringify({
      action: 'send_email_confirmed',
      params: { confirmationId, approved },
      confirmed: true,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    status?: AgentExecutionStatus;
    summary?: string;
    error?: string;
  };
  return {
    ok: Boolean(data.ok),
    status: data.status || (res.ok ? 'Completed and verified' : 'Failed'),
    summary: data.summary || data.error || 'Email action processed.',
  };
}

/** Subscribes to live authoritative Windows Companion state over authenticated WebSocket. */
export function subscribeCompanionStatus(
  onState: (state: CompanionStateSnapshot) => void
): () => void {
  let closed = false;
  let ws: WebSocket | null = null;
  let retryTimer: number | null = null;
  let retryDelay = 1500;

  const connect = async () => {
    if (closed) return;
    try {
      const token = await getOwnerIdToken();
      if (closed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/api/companion/ui`);
      ws.onopen = () => {
        retryDelay = 1500;
        ws?.send(JSON.stringify({ type: 'auth', idToken: token }));
      };
      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(String(evt.data)) as {
            type?: string;
            state?: CompanionStateSnapshot;
          };
          if (msg.type === 'companion_status' && msg.state) {
            onState(msg.state);
          }
        } catch {
          // Ignore malformed event
        }
      };
      ws.onclose = () => {
        ws = null;
        if (closed) return;
        retryTimer = window.setTimeout(() => void connect(), retryDelay);
        retryDelay = Math.min(retryDelay * 1.6, 15000);
      };
      ws.onerror = () => {
        ws?.close();
      };
    } catch {
      if (closed) return;
      retryTimer = window.setTimeout(() => void connect(), retryDelay);
      retryDelay = Math.min(retryDelay * 1.6, 15000);
    }
  };

  void connect();

  return () => {
    closed = true;
    if (retryTimer !== null) window.clearTimeout(retryTimer);
    ws?.close();
  };
}
