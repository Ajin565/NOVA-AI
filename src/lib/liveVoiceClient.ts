import { getOwnerIdToken } from './api';
import type {
  AgentAppLaunch,
  AgentBrowserSnapshot,
  AgentExecutionStatus,
  AgentMediaAction,
  AgentPendingConfirmation,
  AgentSearchSource,
  AgentTerminalResult,
  AgentToolRecord,
  AgentWindowsAction,
} from './agentApi';

export interface LiveVoiceCallbacks {
  onReady?: () => void;
  onInputTranscript?: (text: string) => void;
  onOutputTranscript?: (text: string) => void;
  onToolStart?: (record: AgentToolRecord) => void;
  onToolResult?: (record: AgentToolRecord) => void;
  onSources?: (sources: AgentSearchSource[]) => void;
  onScreenshot?: (snapshot: AgentBrowserSnapshot) => void;
  onMediaAction?: (mediaAction: AgentMediaAction) => void;
  onAppLaunch?: (appLaunch: AgentAppLaunch) => void;
  onWindowsAction?: (windowsAction: AgentWindowsAction) => void;
  onFileChange?: (filePath: string) => void;
  onTerminal?: (terminal: AgentTerminalResult) => void;
  onConfirmation?: (confirmation: AgentPendingConfirmation) => void;
  onInteractionStatus?: (status: 'in_progress' | 'idle') => void;
  onInterrupted?: () => void;
  onTurnComplete?: () => void;
  onSpeakingChange?: (speaking: boolean) => void;
  onAudioLevel?: (level: number) => void;
  onStatus?: (status: AgentExecutionStatus, message: string) => void;
  onError?: (message: string) => void;
  onClosed?: () => void;
}

function floatToInt16Base64(samples: Float32Array): { base64: string; rms: number } {
  const pcm = new Int16Array(samples.length);
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    sumSq += s * s;
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(pcm.buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return { base64: btoa(binary), rms: Math.sqrt(sumSq / Math.max(1, samples.length)) };
}

function base64Int16ToFloat32(base64: string): { samples: Float32Array; rms: number } {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const int16 = new Int16Array(bytes.buffer);
  const floats = new Float32Array(int16.length);
  let sumSq = 0;
  for (let i = 0; i < int16.length; i++) {
    const v = int16[i] / 0x8000;
    floats[i] = v;
    sumSq += v * v;
  }
  return { samples: floats, rms: Math.sqrt(sumSq / Math.max(1, floats.length)) };
}

export class LiveVoiceSession {
  private ws: WebSocket | null = null;
  private inputCtx: AudioContext | null = null;
  private outputCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private processor: ScriptProcessorNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private closed = false;
  private ready = false;
  private cb: LiveVoiceCallbacks;

  constructor(callbacks: LiveVoiceCallbacks) {
    this.cb = callbacks;
  }

  public isConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN && this.ready && !this.closed);
  }

  public async start(): Promise<void> {
    if (this.closed) return;

    // Require explicit user microphone permission before opening the Live Voice stream
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: 16000,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    if (this.closed) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.micStream = stream;

    const idToken = await getOwnerIdToken();
    if (this.closed) {
      this.stop();
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/api/live`);
    this.ws = ws;

    // Dedicated 24 kHz output context for gapless Gemini Live voice playback
    this.outputCtx = new AudioContext({ sampleRate: 24000 });
    this.nextStartTime = this.outputCtx.currentTime;

    ws.onopen = () => {
      if (this.closed) {
        ws.close();
        return;
      }
      ws.send(
        JSON.stringify({
          type: 'auth',
          idToken,
          language: 'bilingual',
          voice: 'Zephyr',
        })
      );
    };

    ws.onmessage = (event) => {
      if (this.closed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }

      switch (msg.type) {
        case 'ready':
          this.ready = true;
          this.startMicCapture();
          this.cb.onReady?.();
          break;
        case 'inputTranscript':
          if (typeof msg.text === 'string' && msg.text) {
            this.cb.onInputTranscript?.(msg.text);
          }
          break;
        case 'outputTranscript':
          if (typeof msg.text === 'string' && msg.text) {
            this.cb.onOutputTranscript?.(msg.text);
          }
          break;
        case 'audio':
          if (typeof msg.data === 'string' && msg.data) {
            this.schedulePcm24k(msg.data);
          }
          break;
        case 'interrupted':
          this.clearPlaybackQueue();
          this.cb.onInterrupted?.();
          break;
        case 'interactionStatus':
          this.cb.onInteractionStatus?.(msg.status === 'in_progress' ? 'in_progress' : 'idle');
          break;
        case 'turnComplete':
          this.cb.onTurnComplete?.();
          break;
        case 'tool_start':
          this.cb.onToolStart?.(msg.record as AgentToolRecord);
          break;
        case 'tool_result':
          this.cb.onToolResult?.(msg.record as AgentToolRecord);
          break;
        case 'sources':
          this.cb.onSources?.((msg.sources as AgentSearchSource[]) || []);
          break;
        case 'screenshot':
          this.cb.onScreenshot?.(msg.snapshot as AgentBrowserSnapshot);
          break;
        case 'media_action':
          this.cb.onMediaAction?.(msg.mediaAction as AgentMediaAction);
          break;
        case 'app_launch':
          this.cb.onAppLaunch?.(msg.appLaunch as AgentAppLaunch);
          break;
        case 'windows_action':
          this.cb.onWindowsAction?.(msg.windowsAction as AgentWindowsAction);
          break;
        case 'file_change':
          if (typeof msg.path === 'string') this.cb.onFileChange?.(msg.path);
          break;
        case 'terminal':
          this.cb.onTerminal?.(msg.terminal as AgentTerminalResult);
          break;
        case 'confirmation_required':
          this.cb.onConfirmation?.(msg.confirmation as AgentPendingConfirmation);
          break;
        case 'status':
          this.cb.onStatus?.(msg.status as AgentExecutionStatus, String(msg.message || ''));
          break;
        case 'error':
          this.cb.onError?.(String(msg.message || 'Live voice session error.'));
          break;
        case 'closed':
          this.stop();
          break;
      }
    };

    ws.onerror = () => {
      if (!this.closed) {
        this.cb.onError?.('Could not connect to the Live Voice server.');
      }
    };

    ws.onclose = (ev) => {
      if (!this.closed) {
        if (ev.code === 4401 || ev.code === 4403) {
          this.cb.onError?.('Owner authentication failed for Live Voice.');
        }
        this.stop();
      }
    };
  }

  private startMicCapture(): void {
    if (!this.micStream || this.closed) return;
    const inputCtx = new AudioContext({ sampleRate: 16000 });
    this.inputCtx = inputCtx;
    const source = inputCtx.createMediaStreamSource(this.micStream);
    this.sourceNode = source;
    const processor = inputCtx.createScriptProcessor(4096, 1, 1);
    this.processor = processor;

    processor.onaudioprocess = (ev) => {
      if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN || !this.ready) return;
      const samples = ev.inputBuffer.getChannelData(0);
      const { base64, rms } = floatToInt16Base64(samples);
      // Report mic level when not currently playing AI speech
      if (this.activeSources.size === 0) {
        this.cb.onAudioLevel?.(Math.min(1, rms * 5.2));
      }
      this.ws.send(JSON.stringify({ type: 'audio', audio: base64 }));
    };

    source.connect(processor);
    // Keep processing alive silently without echoing mic back to speakers
    const silentGain = inputCtx.createGain();
    silentGain.gain.value = 0;
    processor.connect(silentGain);
    silentGain.connect(inputCtx.destination);
  }

  private schedulePcm24k(base64: string): void {
    const ctx = this.outputCtx;
    if (!ctx || this.closed) return;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }

    const { samples, rms } = base64Int16ToFloat32(base64);
    if (!samples.length) return;

    const buffer = ctx.createBuffer(1, samples.length, 24000);
    buffer.getChannelData(0).set(samples);

    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(ctx.destination);

    const startAt = Math.max(ctx.currentTime + 0.02, this.nextStartTime);
    this.nextStartTime = startAt + buffer.duration;

    this.activeSources.add(node);
    this.cb.onSpeakingChange?.(true);
    this.cb.onAudioLevel?.(Math.min(1, rms * 3.6));

    node.onended = () => {
      this.activeSources.delete(node);
      if (this.activeSources.size === 0) {
        this.cb.onSpeakingChange?.(false);
        this.cb.onAudioLevel?.(0);
      }
    };
    node.start(startAt);
  }

  public clearPlaybackQueue(): void {
    for (const node of this.activeSources) {
      try {
        node.stop();
      } catch {
        // Already ended
      }
    }
    this.activeSources.clear();
    if (this.outputCtx) {
      this.nextStartTime = this.outputCtx.currentTime;
    }
    this.cb.onSpeakingChange?.(false);
    this.cb.onAudioLevel?.(0);
  }

  public sendText(text: string): boolean {
    if (!this.isConnected() || !this.ws) return false;
    this.ws.send(JSON.stringify({ type: 'text', text }));
    return true;
  }

  public sendConfirmation(confirmationId: string, approved: boolean): boolean {
    if (!this.isConnected() || !this.ws) return false;
    this.ws.send(JSON.stringify({ type: 'confirm', confirmationId, approved }));
    return true;
  }

  public interrupt(): void {
    this.clearPlaybackQueue();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'interrupt' }));
    }
  }

  public stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.clearPlaybackQueue();

    if (this.processor) {
      this.processor.disconnect();
      this.processor.onaudioprocess = null;
      this.processor = null;
    }
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => t.stop());
      this.micStream = null;
    }
    if (this.inputCtx) {
      void this.inputCtx.close().catch(() => {});
      this.inputCtx = null;
    }
    if (this.outputCtx) {
      void this.outputCtx.close().catch(() => {});
      this.outputCtx = null;
    }
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'stop' }));
        }
        this.ws.close();
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
    this.cb.onAudioLevel?.(0);
    this.cb.onClosed?.();
  }
}
