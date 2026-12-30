import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { logAgentEvent } from './geminiClient';
import type { ExecutionStatus } from './types';

export type CompanionConnectionStatus =
  | 'Disconnected'
  | 'Connecting'
  | 'Authentication required'
  | 'Connected'
  | 'Execution busy'
  | 'Execution failed';

export type CompanionActionName =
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
  | 'compose_email'
  | 'send_email_confirmed'
  | 'confirm_action';

export const COMPANION_ACTIONS: readonly CompanionActionName[] = [
  'discover_apps',
  'list_open_windows',
  'open_app',
  'close_app',
  'switch_window',
  'window_action',
  'mouse_action',
  'keyboard_action',
  'type_text',
  'open_and_type',
  'ui_click_element',
  'browser_navigate',
  'browser_click',
  'browser_fill',
  'browser_read_page',
  'browser_maps',
  'browser_maps_directions',
  'browser_youtube_play',
  'get_screen_state',
  'write_in_app',
  'manage_files',
  'system_action',
  'get_system_status',
  'compose_email',
  'send_email_confirmed',
  'confirm_action',
];

const SENSITIVE_ACTIONS = new Set<string>([
  'send_email',
  'delete_file',
  'install_software',
  'purchase',
  'share_private_info',
  'irreversible_action',
]);

// Ephemeral CSPRNG fallback if COMPANION_SIGNING_SECRET is not set in environment.
const SIGNING_SECRET =
  process.env.COMPANION_SIGNING_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes
const PAIRING_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const HEARTBEAT_INTERVAL_MS = 15_000;
const HEARTBEAT_TIMEOUT_MS = 45_000;
const DEVICE_STORE_PATH = path.join(os.tmpdir(), 'nova-companion-devices.json');

export interface PairedDeviceRecord {
  deviceId: string;
  ownerUid: string;
  ownerEmail: string;
  deviceName: string;
  osVersion: string;
  appVersion: string;
  refreshTokenHash: string;
  capabilities: string[];
  permissions: {
    allowMouse: boolean;
    allowKeyboard: boolean;
    allowMouseKeyboard: boolean;
    allowBrowserAutomation: boolean;
    allowScreenCapture: boolean;
    allowFileAccess: boolean;
  };
  pairedAt: string;
  lastSeenAt: string;
}

export interface PublicDeviceInfo {
  deviceId: string;
  deviceName: string;
  osVersion: string;
  appVersion: string;
  capabilities: string[];
  permissions: PairedDeviceRecord['permissions'];
  pairedAt: string;
  lastSeenAt: string;
  online: boolean;
}

export interface CompanionCommandEnvelope {
  commandId: string;
  deviceId: string;
  action: CompanionActionName;
  targetApp: string;
  params: Record<string, unknown>;
  permissionLevel: 'normal' | 'sensitive';
  timeoutMs: number;
  issuedAt: string;
}

export interface CompanionResponseEnvelope {
  commandId: string;
  deviceId: string;
  status: ExecutionStatus;
  ok: boolean;
  summary: string;
  result: unknown;
  error?: string;
  verificationStatus: string;
  verified: boolean;
  executedAt: string;
  durationMs: number;
}

export interface CompanionStateSnapshot {
  status: CompanionConnectionStatus;
  connected: boolean;
  busy: boolean;
  ownerEmail: string | null;
  device: PublicDeviceInfo | null;
  activeCommandId: string | null;
  lastError: string | null;
  lastUpdatedAt: string;
}

interface PairingRequestRecord {
  requestId: string;
  pairingCode: string;
  pollTokenHash: string;
  deviceName: string;
  osVersion: string;
  appVersion: string;
  capabilities: string[];
  createdAtMs: number;
  expiresAtMs: number;
  approved: boolean;
  claimed: boolean;
  issuedPayload?: {
    deviceId: string;
    ownerEmail: string;
    accessToken: string;
    accessTokenExpiresAt: string;
    refreshToken: string;
  };
}

interface ActiveCompanionSocket {
  ws: WebSocket;
  deviceId: string;
  ownerUid: string;
  lastPongAt: number;
  connectedAt: string;
}

interface PendingCommandHandle {
  commandId: string;
  deviceId: string;
  ownerUid: string;
  resolve: (resp: CompanionResponseEnvelope) => void;
  timer: NodeJS.Timeout;
  startedAtMs: number;
}

const pairedDevices = new Map<string, PairedDeviceRecord>();
const pairingRequestsById = new Map<string, PairingRequestRecord>();
const pairingCodeToRequestId = new Map<string, string>();
const activeSocketsByOwner = new Map<string, ActiveCompanionSocket>();
const uiSubscribersByOwner = new Map<string, Set<WebSocket>>();
const pendingCommands = new Map<string, PendingCommandHandle>();
const lastErrorByOwner = new Map<string, string | null>();
const lastStatusByOwner = new Map<string, CompanionConnectionStatus>();

function normalizeDevicePermissions(
  raw?: Partial<PairedDeviceRecord['permissions']>
): PairedDeviceRecord['permissions'] {
  const legacyMk = typeof raw?.allowMouseKeyboard === 'boolean' ? raw.allowMouseKeyboard : true;
  const allowMouse = typeof raw?.allowMouse === 'boolean' ? raw.allowMouse : legacyMk;
  const allowKeyboard = typeof raw?.allowKeyboard === 'boolean' ? raw.allowKeyboard : legacyMk;
  return {
    allowMouse,
    allowKeyboard,
    allowMouseKeyboard: allowMouse || allowKeyboard,
    allowBrowserAutomation:
      typeof raw?.allowBrowserAutomation === 'boolean' ? raw.allowBrowserAutomation : true,
    allowScreenCapture:
      typeof raw?.allowScreenCapture === 'boolean' ? raw.allowScreenCapture : false,
    allowFileAccess:
      typeof raw?.allowFileAccess === 'boolean' ? raw.allowFileAccess : true,
  };
}

// Load persisted hashed device metadata (no plaintext tokens ever stored)
function loadDeviceStore(): void {
  try {
    if (!fs.existsSync(DEVICE_STORE_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(DEVICE_STORE_PATH, 'utf-8')) as PairedDeviceRecord[];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item?.deviceId && item?.ownerUid && item?.refreshTokenHash) {
          pairedDevices.set(item.deviceId, {
            ...item,
            permissions: normalizeDevicePermissions(item.permissions),
          });
        }
      }
    }
  } catch {
    // Ignore corrupt cache file
  }
}

function saveDeviceStore(): void {
  try {
    const data = JSON.stringify(Array.from(pairedDevices.values()));
    fs.writeFileSync(DEVICE_STORE_PATH, data, { encoding: 'utf-8', mode: 0o600 });
  } catch {
    // Ignore write failure in read-only environments
  }
}

loadDeviceStore();

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf-8').digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function issueAccessToken(deviceId: string, ownerUid: string): { token: string; expiresAt: string } {
  const expMs = Date.now() + ACCESS_TOKEN_TTL_MS;
  const payload = Buffer.from(
    JSON.stringify({
      sub: deviceId,
      owner: ownerUid,
      exp: expMs,
      jti: crypto.randomBytes(8).toString('hex'),
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SIGNING_SECRET).update(payload).digest('base64url');
  return {
    token: `${payload}.${sig}`,
    expiresAt: new Date(expMs).toISOString(),
  };
}

export function verifyAccessToken(
  token: string
): { ok: true; deviceId: string; ownerUid: string } | { ok: false; error: string } {
  if (!token || !token.includes('.')) {
    return { ok: false, error: 'Invalid companion access token format.' };
  }
  const [payload, providedSig] = token.split('.');
  if (!payload || !providedSig) {
    return { ok: false, error: 'Malformed companion access token.' };
  }
  const expectedSig = crypto.createHmac('sha256', SIGNING_SECRET).update(payload).digest('base64url');
  if (!safeEqualHex(providedSig, expectedSig)) {
    return { ok: false, error: 'Companion access token signature invalid.' };
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as {
      sub?: string;
      owner?: string;
      exp?: number;
    };
    if (!parsed.sub || !parsed.owner || typeof parsed.exp !== 'number') {
      return { ok: false, error: 'Incomplete companion access token claims.' };
    }
    if (Date.now() > parsed.exp) {
      return { ok: false, error: 'Companion access token expired. Please refresh.' };
    }
    const dev = pairedDevices.get(parsed.sub);
    if (!dev || dev.ownerUid !== parsed.owner) {
      return { ok: false, error: 'Device has been revoked or unpaired.' };
    }
    return { ok: true, deviceId: parsed.sub, ownerUid: parsed.owner };
  } catch {
    return { ok: false, error: 'Companion access token could not be decoded.' };
  }
}

function purgeExpiredPairingRequests(): void {
  const now = Date.now();
  for (const [reqId, rec] of pairingRequestsById.entries()) {
    if (now > rec.expiresAtMs || rec.claimed) {
      pairingRequestsById.delete(reqId);
      pairingCodeToRequestId.delete(rec.pairingCode);
    }
  }
}

function toPublicDevice(dev: PairedDeviceRecord, online: boolean): PublicDeviceInfo {
  return {
    deviceId: dev.deviceId,
    deviceName: dev.deviceName,
    osVersion: dev.osVersion,
    appVersion: dev.appVersion,
    capabilities: dev.capabilities,
    permissions: dev.permissions,
    pairedAt: dev.pairedAt,
    lastSeenAt: dev.lastSeenAt,
    online,
  };
}

function getLatestDeviceForOwner(ownerUid: string): PairedDeviceRecord | null {
  let latest: PairedDeviceRecord | null = null;
  for (const dev of pairedDevices.values()) {
    if (dev.ownerUid !== ownerUid) continue;
    if (!latest || dev.lastSeenAt > latest.lastSeenAt) latest = dev;
  }
  return latest;
}

function getActiveCommandForOwner(ownerUid: string): string | null {
  for (const cmd of pendingCommands.values()) {
    if (cmd.ownerUid === ownerUid) return cmd.commandId;
  }
  return null;
}

export function getCompanionStatusSnapshot(ownerUid: string): CompanionStateSnapshot {
  const sock = activeSocketsByOwner.get(ownerUid);
  const online = Boolean(sock && sock.ws.readyState === 1);
  const dev = (sock ? pairedDevices.get(sock.deviceId) : null) || getLatestDeviceForOwner(ownerUid);
  const activeCommandId = getActiveCommandForOwner(ownerUid);
  const lastErr = lastErrorByOwner.get(ownerUid) || null;
  const recordedStatus = lastStatusByOwner.get(ownerUid);

  let status: CompanionConnectionStatus;
  if (online && activeCommandId) {
    status = 'Execution busy';
  } else if (online) {
    status = recordedStatus === 'Execution failed' && lastErr ? 'Execution failed' : 'Connected';
  } else if (recordedStatus === 'Connecting' || recordedStatus === 'Authentication required') {
    status = recordedStatus;
  } else {
    status = 'Disconnected';
  }

  return {
    status,
    connected: online,
    busy: Boolean(activeCommandId),
    ownerEmail: dev?.ownerEmail || null,
    device: dev ? toPublicDevice(dev, online) : null,
    activeCommandId,
    lastError: lastErr,
    lastUpdatedAt: new Date().toISOString(),
  };
}

function broadcastStatusToUi(ownerUid: string): void {
  const subs = uiSubscribersByOwner.get(ownerUid);
  if (!subs || subs.size === 0) return;
  const payload = JSON.stringify({
    type: 'companion_status',
    state: getCompanionStatusSnapshot(ownerUid),
  });
  for (const ws of Array.from(subs)) {
    if (ws.readyState === 1) {
      try {
        ws.send(payload);
      } catch {
        subs.delete(ws);
      }
    } else {
      subs.delete(ws);
    }
  }
}

function broadcastEventToUi(ownerUid: string, event: Record<string, unknown>): void {
  const subs = uiSubscribersByOwner.get(ownerUid);
  if (!subs || subs.size === 0) return;
  const payload = JSON.stringify(event);
  for (const ws of Array.from(subs)) {
    if (ws.readyState === 1) {
      try {
        ws.send(payload);
      } catch {
        subs.delete(ws);
      }
    } else {
      subs.delete(ws);
    }
  }
}

export function registerUiSubscriber(ownerUid: string, ws: WebSocket): () => void {
  let set = uiSubscribersByOwner.get(ownerUid);
  if (!set) {
    set = new Set();
    uiSubscribersByOwner.set(ownerUid, set);
  }
  set.add(ws);
  if (ws.readyState === 1) {
    ws.send(
      JSON.stringify({
        type: 'companion_status',
        state: getCompanionStatusSnapshot(ownerUid),
      })
    );
  }
  return () => {
    set?.delete(ws);
  };
}

// --- Companion-Authoritative Pairing Lifecycle ---

export function requestCompanionReconnect(ownerUid: string): { online: boolean; pingSent: boolean } {
  const sock = activeSocketsByOwner.get(ownerUid);
  if (sock && sock.ws.readyState === 1) {
    try {
      sock.ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      lastStatusByOwner.set(ownerUid, 'Connected');
      lastErrorByOwner.set(ownerUid, null);
      broadcastStatusToUi(ownerUid);
      return { online: true, pingSent: true };
    } catch {
      detachCompanionSocket(ownerUid, sock.ws);
    }
  }
  const hasDevice = Boolean(getLatestDeviceForOwner(ownerUid));
  if (hasDevice) {
    lastStatusByOwner.set(ownerUid, 'Connecting');
    lastErrorByOwner.set(ownerUid, 'Waiting for Windows Companion to reconnect. Open the tray app if it is closed.');
  } else {
    lastStatusByOwner.set(ownerUid, 'Disconnected');
  }
  broadcastStatusToUi(ownerUid);
  return { online: false, pingSent: false };
}

// Windows Companion registers its own locally generated 6-digit pairing code (authoritative source).
export const pairRequestSchema = z.object({
  pairingCode: z
    .string()
    .trim()
    .transform((v) => v.replace(/[\s-]+/g, ''))
    .refine((v) => /^\d{6}$/.test(v), {
      message: 'Pairing code must be a 6-digit number generated by the Windows Companion.',
    }),
  deviceName: z.string().trim().min(1).max(80).default('Windows PC'),
  osVersion: z.string().trim().max(80).default('Windows'),
  appVersion: z.string().trim().max(32).default('1.0.0'),
  capabilities: z.array(z.string().max(64)).max(40).default([]),
});

export function createPairingRequest(input: z.infer<typeof pairRequestSchema>) {
  purgeExpiredPairingRequests();
  const code = input.pairingCode.trim().replace(/[\s-]+/g, '');
  if (pairingCodeToRequestId.has(code)) {
    throw new Error('Pairing code is already active. Generate a fresh code on your Windows Companion.');
  }
  const requestId = `pr_${crypto.randomBytes(12).toString('hex')}`;
  const pollToken = crypto.randomBytes(24).toString('base64url');
  const now = Date.now();
  const expiresAtMs = now + PAIRING_CODE_TTL_MS;

  const rec: PairingRequestRecord = {
    requestId,
    pairingCode: code,
    pollTokenHash: sha256Hex(pollToken),
    deviceName: input.deviceName,
    osVersion: input.osVersion,
    appVersion: input.appVersion,
    capabilities: input.capabilities,
    createdAtMs: now,
    expiresAtMs,
    approved: false,
    claimed: false,
  };
  pairingRequestsById.set(requestId, rec);
  pairingCodeToRequestId.set(code, requestId);

  logAgentEvent({ requestId, event: 'companion_pair_request', status: 200 });
  return {
    requestId,
    pairingCode: code,
    pollToken,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export function approvePairingCode(
  ownerUid: string,
  ownerEmail: string,
  rawCode: string,
  customDeviceName?: string
): { ok: true; device: PublicDeviceInfo } | { ok: false; error: string } {
  purgeExpiredPairingRequests();
  const normalized = rawCode.trim().replace(/[\s-]+/g, '');
  if (!/^\d{6}$/.test(normalized)) {
    return { ok: false, error: 'Please enter the exact 6-digit pairing code from your Windows Companion.' };
  }
  const reqId = pairingCodeToRequestId.get(normalized);
  if (!reqId) {
    return { ok: false, error: 'Pairing code not found or expired. Check your Windows Companion and enter its current 6-digit code.' };
  }
  const rec = pairingRequestsById.get(reqId);
  if (!rec || rec.approved || Date.now() > rec.expiresAtMs) {
    return { ok: false, error: 'Pairing code has already been used or expired.' };
  }

  const deviceId = `win_${crypto.randomBytes(8).toString('hex')}`;
  const refreshToken = crypto.randomBytes(32).toString('base64url');
  const nowIso = new Date().toISOString();

  // Revoke any previous device for clean single-desktop pairing? Keep latest active & allow seamless re-pair.
  const device: PairedDeviceRecord = {
    deviceId,
    ownerUid,
    ownerEmail,
    deviceName: (customDeviceName || rec.deviceName || 'Windows PC').slice(0, 80),
    osVersion: rec.osVersion,
    appVersion: rec.appVersion,
    refreshTokenHash: sha256Hex(refreshToken),
    capabilities: rec.capabilities,
    permissions: {
      allowMouse: true,
      allowKeyboard: true,
      allowMouseKeyboard: true,
      allowBrowserAutomation: true,
      allowScreenCapture: false,
      allowFileAccess: true,
    },
    pairedAt: nowIso,
    lastSeenAt: nowIso,
  };
  pairedDevices.set(deviceId, device);
  saveDeviceStore();

  const access = issueAccessToken(deviceId, ownerUid);
  rec.approved = true;
  rec.issuedPayload = {
    deviceId,
    ownerEmail,
    accessToken: access.token,
    accessTokenExpiresAt: access.expiresAt,
    refreshToken,
  };

  lastStatusByOwner.set(ownerUid, 'Connecting');
  lastErrorByOwner.set(ownerUid, null);
  broadcastStatusToUi(ownerUid);
  logAgentEvent({ requestId: reqId, event: 'companion_pair_approved', status: 200 });

  return { ok: true, device: toPublicDevice(device, false) };
}

export function claimPairingRequest(
  requestId: string,
  pollToken: string
):
  | { state: 'pending' }
  | { state: 'expired' }
  | { state: 'unauthorized' }
  | {
      state: 'approved';
      deviceId: string;
      ownerEmail: string;
      accessToken: string;
      accessTokenExpiresAt: string;
      refreshToken: string;
    } {
  purgeExpiredPairingRequests();
  const rec = pairingRequestsById.get(requestId);
  if (!rec) return { state: 'expired' };
  if (!pollToken || !safeEqualHex(sha256Hex(pollToken), rec.pollTokenHash)) {
    return { state: 'unauthorized' };
  }
  if (!rec.approved || !rec.issuedPayload) {
    return { state: 'pending' };
  }
  const payload = rec.issuedPayload;
  rec.claimed = true;
  pairingRequestsById.delete(requestId);
  pairingCodeToRequestId.delete(rec.pairingCode);
  return { state: 'approved', ...payload };
}

export function refreshCompanionAccessToken(
  deviceId: string,
  refreshToken: string
): { ok: true; accessToken: string; accessTokenExpiresAt: string } | { ok: false; error: string } {
  const dev = pairedDevices.get(deviceId);
  if (!dev || !refreshToken) {
    return { ok: false, error: 'Device not paired or missing refresh token.' };
  }
  if (!safeEqualHex(sha256Hex(refreshToken), dev.refreshTokenHash)) {
    return { ok: false, error: 'Invalid device refresh token. Please re-pair your PC.' };
  }
  dev.lastSeenAt = new Date().toISOString();
  saveDeviceStore();
  const issued = issueAccessToken(deviceId, dev.ownerUid);
  return { ok: true, accessToken: issued.token, accessTokenExpiresAt: issued.expiresAt };
}

export function disconnectAndUnpairOwnerDevice(ownerUid: string, unpair: boolean): boolean {
  const sock = activeSocketsByOwner.get(ownerUid);
  if (sock) {
    try {
      sock.ws.send(JSON.stringify({ type: 'disconnected', reason: unpair ? 'Unpaired by owner.' : 'Disconnected by owner.' }));
      sock.ws.close(1000, 'Disconnected by owner');
    } catch {
      // Ignore close race
    }
    activeSocketsByOwner.delete(ownerUid);
  }
  cancelOwnerPendingCommands(ownerUid, 'Companion disconnected by owner.');

  let removed = false;
  if (unpair) {
    for (const [devId, dev] of Array.from(pairedDevices.entries())) {
      if (dev.ownerUid === ownerUid) {
        pairedDevices.delete(devId);
        removed = true;
      }
    }
    saveDeviceStore();
  }
  lastStatusByOwner.set(ownerUid, 'Disconnected');
  lastErrorByOwner.set(ownerUid, null);
  broadcastStatusToUi(ownerUid);
  return removed || Boolean(sock);
}

export function updateDevicePermissions(
  ownerUid: string,
  permissions: Partial<PairedDeviceRecord['permissions']>
): PublicDeviceInfo | null {
  const dev = getLatestDeviceForOwner(ownerUid);
  if (!dev) return null;
  const prev = normalizeDevicePermissions(dev.permissions);
  const nextMouse =
    typeof permissions.allowMouse === 'boolean'
      ? permissions.allowMouse
      : typeof permissions.allowMouseKeyboard === 'boolean'
        ? permissions.allowMouseKeyboard
        : prev.allowMouse;
  const nextKeyboard =
    typeof permissions.allowKeyboard === 'boolean'
      ? permissions.allowKeyboard
      : typeof permissions.allowMouseKeyboard === 'boolean'
        ? permissions.allowMouseKeyboard
        : prev.allowKeyboard;
  dev.permissions = {
    allowMouse: nextMouse,
    allowKeyboard: nextKeyboard,
    allowMouseKeyboard: nextMouse || nextKeyboard,
    allowBrowserAutomation:
      typeof permissions.allowBrowserAutomation === 'boolean'
        ? permissions.allowBrowserAutomation
        : prev.allowBrowserAutomation,
    allowScreenCapture:
      typeof permissions.allowScreenCapture === 'boolean'
        ? permissions.allowScreenCapture
        : prev.allowScreenCapture,
    allowFileAccess:
      typeof permissions.allowFileAccess === 'boolean'
        ? permissions.allowFileAccess
        : prev.allowFileAccess,
  };
  saveDeviceStore();

  const sock = activeSocketsByOwner.get(ownerUid);
  if (sock && sock.ws.readyState === 1) {
    try {
      sock.ws.send(JSON.stringify({ type: 'permissions_update', permissions: dev.permissions }));
    } catch {
      // Ignore send error
    }
  }
  broadcastStatusToUi(ownerUid);
  return toPublicDevice(dev, Boolean(sock && sock.ws.readyState === 1));
}

// --- WebSocket Session Management for Windows Companion ---

export function attachCompanionSocket(
  ws: WebSocket,
  deviceId: string,
  ownerUid: string
): void {
  const prev = activeSocketsByOwner.get(ownerUid);
  if (prev && prev.ws !== ws) {
    try {
      prev.ws.close(1000, 'Replaced by newer connection');
    } catch {
      // Ignore
    }
  }

  const dev = pairedDevices.get(deviceId);
  const nowIso = new Date().toISOString();
  if (dev) {
    dev.lastSeenAt = nowIso;
    saveDeviceStore();
  }

  activeSocketsByOwner.set(ownerUid, {
    ws,
    deviceId,
    ownerUid,
    lastPongAt: Date.now(),
    connectedAt: nowIso,
  });
  lastStatusByOwner.set(ownerUid, 'Connected');
  lastErrorByOwner.set(ownerUid, null);

  ws.send(
    JSON.stringify({
      type: 'auth_ok',
      deviceId,
      ownerEmail: dev?.ownerEmail || null,
      permissions: dev?.permissions,
      serverTime: nowIso,
    })
  );
  broadcastStatusToUi(ownerUid);
  logAgentEvent({ requestId: deviceId, event: 'companion_ws_connected', status: 200 });
}

export function handleCompanionMessage(ownerUid: string, deviceId: string, rawMsg: Record<string, unknown>): void {
  const sock = activeSocketsByOwner.get(ownerUid);
  const dev = pairedDevices.get(deviceId);
  const nowIso = new Date().toISOString();
  if (sock) sock.lastPongAt = Date.now();
  if (dev) dev.lastSeenAt = nowIso;

  const msgType = String(rawMsg.type || '');
  if (msgType === 'pong' || msgType === 'heartbeat') {
    if (rawMsg.permissions && typeof rawMsg.permissions === 'object' && dev) {
      const p = rawMsg.permissions as Partial<PairedDeviceRecord['permissions']>;
      const prev = normalizeDevicePermissions(dev.permissions);
      const nextMouse =
        typeof p.allowMouse === 'boolean'
          ? p.allowMouse
          : typeof p.allowMouseKeyboard === 'boolean'
            ? p.allowMouseKeyboard
            : prev.allowMouse;
      const nextKeyboard =
        typeof p.allowKeyboard === 'boolean'
          ? p.allowKeyboard
          : typeof p.allowMouseKeyboard === 'boolean'
            ? p.allowMouseKeyboard
            : prev.allowKeyboard;
      dev.permissions = {
        allowMouse: nextMouse,
        allowKeyboard: nextKeyboard,
        allowMouseKeyboard: nextMouse || nextKeyboard,
        allowBrowserAutomation:
          typeof p.allowBrowserAutomation === 'boolean' ? p.allowBrowserAutomation : prev.allowBrowserAutomation,
        allowScreenCapture:
          typeof p.allowScreenCapture === 'boolean' ? p.allowScreenCapture : prev.allowScreenCapture,
        allowFileAccess:
          typeof p.allowFileAccess === 'boolean' ? p.allowFileAccess : prev.allowFileAccess,
      };
    }
    return;
  }

  if (msgType === 'status_update') {
    const reported = String(rawMsg.status || '');
    if (reported === 'Execution failed') {
      lastStatusByOwner.set(ownerUid, 'Execution failed');
      lastErrorByOwner.set(ownerUid, String(rawMsg.error || 'Companion reported an error.').slice(0, 240));
    } else if (reported === 'Connected') {
      lastStatusByOwner.set(ownerUid, 'Connected');
      lastErrorByOwner.set(ownerUid, null);
    }
    broadcastStatusToUi(ownerUid);
    return;
  }

  if (msgType === 'command_result') {
    const commandId = String(rawMsg.commandId || '');
    const pending = pendingCommands.get(commandId);
    if (!pending || pending.ownerUid !== ownerUid) return;

    clearTimeout(pending.timer);
    pendingCommands.delete(commandId);

    const ok = Boolean(rawMsg.ok);
    const errText = rawMsg.error ? String(rawMsg.error).slice(0, 400) : undefined;
    const response: CompanionResponseEnvelope = {
      commandId,
      deviceId,
      ok,
      status: (rawMsg.status as ExecutionStatus) || (ok ? 'Completed and verified' : 'Failed'),
      summary: String(rawMsg.summary || errText || (ok ? 'Completed on Windows PC.' : 'Failed on Windows PC.')).slice(0, 1000),
      result: rawMsg.result ?? null,
      error: errText,
      verificationStatus: String(rawMsg.verificationStatus || (rawMsg.verified ? 'verified' : 'unverified')).slice(0, 120),
      verified: Boolean(rawMsg.verified),
      executedAt: String(rawMsg.executedAt || nowIso),
      durationMs: Number(rawMsg.durationMs ?? Date.now() - pending.startedAtMs),
    };

    if (!ok && response.status === 'Failed') {
      lastErrorByOwner.set(ownerUid, response.error || response.summary);
      lastStatusByOwner.set(ownerUid, 'Execution failed');
    } else {
      lastErrorByOwner.set(ownerUid, null);
      lastStatusByOwner.set(ownerUid, 'Connected');
    }

    pending.resolve(response);
    broadcastEventToUi(ownerUid, { type: 'companion_result', response });
    broadcastStatusToUi(ownerUid);
  }
}

export function detachCompanionSocket(ownerUid: string, ws: WebSocket): void {
  const active = activeSocketsByOwner.get(ownerUid);
  if (!active || active.ws !== ws) return;
  activeSocketsByOwner.delete(ownerUid);
  cancelOwnerPendingCommands(ownerUid, 'Windows Companion disconnected during execution.');
  lastStatusByOwner.set(ownerUid, 'Disconnected');
  broadcastStatusToUi(ownerUid);
  logAgentEvent({ requestId: active.deviceId, event: 'companion_ws_disconnected', status: 200 });
}

export function cancelOwnerPendingCommands(ownerUid: string, reason: string): number {
  let count = 0;
  for (const [cmdId, pending] of Array.from(pendingCommands.entries())) {
    if (pending.ownerUid !== ownerUid) continue;
    clearTimeout(pending.timer);
    pendingCommands.delete(cmdId);
    count += 1;
    pending.resolve({
      commandId: cmdId,
      deviceId: pending.deviceId,
      ok: false,
      status: 'Failed',
      summary: reason,
      result: null,
      error: reason,
      verificationStatus: 'cancelled',
      verified: false,
      executedAt: new Date().toISOString(),
      durationMs: Date.now() - pending.startedAtMs,
    });
  }
  return count;
}

export function triggerEmergencyStop(ownerUid: string): { sentToCompanion: boolean; cancelledCommands: number } {
  const sock = activeSocketsByOwner.get(ownerUid);
  let sentToCompanion = false;
  if (sock && sock.ws.readyState === 1) {
    try {
      sock.ws.send(
        JSON.stringify({
          type: 'emergency_stop',
          reason: 'Emergency stop triggered by owner from NOVA AI.',
          issuedAt: new Date().toISOString(),
        })
      );
      sentToCompanion = true;
    } catch {
      sentToCompanion = false;
    }
  }
  const cancelledCommands = cancelOwnerPendingCommands(ownerUid, 'Stopped immediately by emergency stop.');
  lastStatusByOwner.set(ownerUid, sock && sock.ws.readyState === 1 ? 'Connected' : 'Disconnected');
  lastErrorByOwner.set(ownerUid, null);
  broadcastEventToUi(ownerUid, { type: 'emergency_stop', cancelledCommands });
  broadcastStatusToUi(ownerUid);
  return { sentToCompanion, cancelledCommands };
}

export function isCompanionConnected(ownerUid: string): boolean {
  const sock = activeSocketsByOwner.get(ownerUid);
  return Boolean(sock && sock.ws.readyState === 1);
}

export function isSensitiveCompanionAction(action: string, params: Record<string, unknown>): boolean {
  if (SENSITIVE_ACTIONS.has(action)) return true;
  if (action === 'compose_email' && params.autoSend) return true;
  if (action === 'manage_files') {
    const op = String(params.fileOperation || params.operation || '').toLowerCase();
    if (op === 'delete') return true;
  }
  if (action === 'system_action') {
    const sysOp = String(params.systemAction || params.operation || '').toLowerCase();
    if (sysOp === 'lock_screen') return true;
  }
  return false;
}

export async function dispatchCommandToCompanion(
  ownerUid: string,
  action: CompanionActionName,
  params: Record<string, unknown>,
  options?: { targetApp?: string; timeoutMs?: number; bypassPermissionCheck?: boolean }
): Promise<CompanionResponseEnvelope> {
  const sock = activeSocketsByOwner.get(ownerUid);
  if (!sock || sock.ws.readyState !== 1) {
    return {
      commandId: `cmd_${crypto.randomBytes(6).toString('hex')}`,
      deviceId: 'none',
      ok: false,
      status: 'Waiting for permission',
      summary: 'Windows Desktop Companion is disconnected. Open and pair NOVA AI Windows Companion on your PC to run real desktop actions.',
      result: null,
      error: 'COMPANION_DISCONNECTED',
      verificationStatus: 'not_executed',
      verified: false,
      executedAt: new Date().toISOString(),
      durationMs: 0,
    };
  }

  const dev = pairedDevices.get(sock.deviceId);
  if (!options?.bypassPermissionCheck && dev) {
    const perms = normalizeDevicePermissions(dev.permissions);
    if ((action === 'mouse_action' || action === 'ui_click_element') && !perms.allowMouse) {
      return {
        commandId: `cmd_${crypto.randomBytes(6).toString('hex')}`,
        deviceId: sock.deviceId,
        ok: false,
        status: 'Waiting for permission',
        summary: 'Mouse control is paused in your Windows Companion permissions.',
        result: null,
        error: 'PERMISSION_DENIED_MOUSE',
        verificationStatus: 'blocked_permission',
        verified: false,
        executedAt: new Date().toISOString(),
        durationMs: 0,
      };
    }
    if (
      (action === 'keyboard_action' || action === 'type_text' || action === 'open_and_type' || action === 'write_in_app') &&
      !perms.allowKeyboard
    ) {
      return {
        commandId: `cmd_${crypto.randomBytes(6).toString('hex')}`,
        deviceId: sock.deviceId,
        ok: false,
        status: 'Waiting for permission',
        summary: 'Keyboard control is paused in your Windows Companion permissions.',
        result: null,
        error: 'PERMISSION_DENIED_KEYBOARD',
        verificationStatus: 'blocked_permission',
        verified: false,
        executedAt: new Date().toISOString(),
        durationMs: 0,
      };
    }
    if (
      (action === 'browser_navigate' ||
        action === 'browser_click' ||
        action === 'browser_fill' ||
        action === 'browser_read_page' ||
        action === 'browser_maps' ||
        action === 'browser_maps_directions' ||
        action === 'browser_youtube_play') &&
      !perms.allowBrowserAutomation
    ) {
      return {
        commandId: `cmd_${crypto.randomBytes(6).toString('hex')}`,
        deviceId: sock.deviceId,
        ok: false,
        status: 'Waiting for permission',
        summary: 'Browser automation is paused in your Windows Companion permissions.',
        result: null,
        error: 'PERMISSION_DENIED_BROWSER',
        verificationStatus: 'blocked_permission',
        verified: false,
        executedAt: new Date().toISOString(),
        durationMs: 0,
      };
    }
    if (action === 'manage_files' && !perms.allowFileAccess) {
      return {
        commandId: `cmd_${crypto.randomBytes(6).toString('hex')}`,
        deviceId: sock.deviceId,
        ok: false,
        status: 'Waiting for permission',
        summary: 'File access is paused in your Windows Companion permissions.',
        result: null,
        error: 'PERMISSION_DENIED_FILES',
        verificationStatus: 'blocked_permission',
        verified: false,
        executedAt: new Date().toISOString(),
        durationMs: 0,
      };
    }
    if (action === 'get_screen_state' && params.includeScreenshot && !perms.allowScreenCapture) {
      params = { ...params, includeScreenshot: false };
    }
  }

  const commandId = `cmd_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const timeoutMs = Math.min(60_000, Math.max(5_000, options?.timeoutMs ?? 25_000));
  const permissionLevel: 'normal' | 'sensitive' = isSensitiveCompanionAction(action, params)
    ? 'sensitive'
    : 'normal';

  const command: CompanionCommandEnvelope = {
    commandId,
    deviceId: sock.deviceId,
    action,
    targetApp: String(options?.targetApp || params.appName || params.targetApp || ''),
    params,
    permissionLevel,
    timeoutMs,
    issuedAt: new Date().toISOString(),
  };

  return new Promise<CompanionResponseEnvelope>((resolve) => {
    const startedAtMs = Date.now();
    const timer = setTimeout(() => {
      pendingCommands.delete(commandId);
      const timeoutResp: CompanionResponseEnvelope = {
        commandId,
        deviceId: sock.deviceId,
        ok: false,
        status: 'Failed',
        summary: `Windows Companion did not respond within ${Math.round(timeoutMs / 1000)}s.`,
        result: null,
        error: 'COMMAND_TIMEOUT',
        verificationStatus: 'timeout',
        verified: false,
        executedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAtMs,
      };
      lastErrorByOwner.set(ownerUid, timeoutResp.summary);
      lastStatusByOwner.set(ownerUid, 'Execution failed');
      broadcastStatusToUi(ownerUid);
      resolve(timeoutResp);
    }, timeoutMs);

    pendingCommands.set(commandId, {
      commandId,
      deviceId: sock.deviceId,
      ownerUid,
      resolve,
      timer,
      startedAtMs,
    });

    try {
      sock.ws.send(JSON.stringify({ type: 'command', command }));
      broadcastStatusToUi(ownerUid);
    } catch (err) {
      clearTimeout(timer);
      pendingCommands.delete(commandId);
      const msg = err instanceof Error ? err.message : 'WebSocket send error';
      lastErrorByOwner.set(ownerUid, msg);
      lastStatusByOwner.set(ownerUid, 'Execution failed');
      broadcastStatusToUi(ownerUid);
      resolve({
        commandId,
        deviceId: sock.deviceId,
        ok: false,
        status: 'Failed',
        summary: `Could not send command to Windows Companion: ${msg}`,
        result: null,
        error: msg,
        verificationStatus: 'send_failed',
        verified: false,
        executedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAtMs,
      });
    }
  });
}

// Background heartbeat sweep to drop dead connections truthfully
let heartbeatTimer: NodeJS.Timeout | null = null;
export function startCompanionHeartbeatMonitor(): void {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    purgeExpiredPairingRequests();
    const now = Date.now();
    for (const [ownerUid, sock] of Array.from(activeSocketsByOwner.entries())) {
      if (sock.ws.readyState !== 1 || now - sock.lastPongAt > HEARTBEAT_TIMEOUT_MS) {
        try {
          sock.ws.terminate();
        } catch {
          // Ignore
        }
        detachCompanionSocket(ownerUid, sock.ws);
      } else {
        try {
          sock.ws.send(JSON.stringify({ type: 'ping', ts: now }));
        } catch {
          detachCompanionSocket(ownerUid, sock.ws);
        }
      }
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();
}
