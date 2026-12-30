import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  ExternalLink,
  Globe,
  Loader2,
  LogOut,
  Mic,
  MicOff,
  Monitor,
  Pause,
  Play,
  Send,
  ShieldAlert,
  Smartphone,
  Square,
  Terminal,
  XCircle,
} from 'lucide-react';
import {
  confirmAgentActionApi,
  runAutonomousAgentStream,
  stopAgentRunApi,
  type AgentAppLaunch,
  type AgentBrowserSnapshot,
  type AgentExecutionStatus,
  type AgentMediaAction,
  type AgentPendingConfirmation,
  type AgentSearchSource,
  type AgentStepEvent,
  type AgentTerminalResult,
  type AgentToolRecord,
  type AgentWindowsAction,
} from '../lib/agentApi';
import { attemptAppLaunch, isAndroidDevice } from '../lib/androidBridge';
import { NOVA_ASSETS } from '../lib/constants';
import {
  addMessage,
  createConversation,
  listConversations,
  listMessages,
} from '../lib/firestoreService';
import { LiveVoiceSession } from '../lib/liveVoiceClient';
import {
  fetchCompanionStatus,
  INITIAL_COMPANION_STATE,
  sendConfirmedCompanionEmail,
  subscribeCompanionStatus,
  type CompanionStateSnapshot,
} from '../lib/companionClient';
import {
  confirmWindowsEmail,
  dispatchWindowsAction,
  getSavedWindowsToken,
  saveWindowsToken,
  type WindowsExecutionOutcome,
} from '../lib/windowsBridge';
import { MarkdownView } from './MarkdownView';
import { NovaOrb, type OrbState } from './NovaOrb';
import { YouTubePlayer, type PlayerCommand } from './YouTubePlayer';

interface LiveAgentProps {
  ownerId: string;
  onSignOut: () => void;
}

interface LiveMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status?: AgentExecutionStatus;
  sources?: AgentSearchSource[];
  tools?: AgentToolRecord[];
  snapshot?: AgentBrowserSnapshot;
  mediaAction?: AgentMediaAction;
  appLaunch?: AgentAppLaunch;
  launchNote?: string;
  windowsAction?: AgentWindowsAction;
  windowsOutcome?: WindowsExecutionOutcome;
  terminal?: AgentTerminalResult;
  filesChanged?: string[];
}

function StatusGlyph({ status }: { status?: AgentExecutionStatus }) {
  if (status === 'Completed and verified') {
    return <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />;
  }
  if (status === 'Playing') {
    return <Play className="h-3.5 w-3.5 text-emerald-400 fill-emerald-400/20 shrink-0" />;
  }
  if (status === 'Paused') {
    return <Pause className="h-3.5 w-3.5 text-sky-300 shrink-0" />;
  }
  if (
    status === 'Running' ||
    status === 'Listening' ||
    status === 'Understanding command' ||
    status === 'Searching' ||
    status === 'Opening application' ||
    status === 'Navigating browser' ||
    status === 'Loading media'
  ) {
    return <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400 shrink-0" />;
  }
  if (
    status === 'Needs user confirmation' ||
    status === 'Waiting for permission' ||
    status === 'Waiting for user interaction'
  ) {
    return <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0" />;
  }
  if (status === 'Failed') {
    return <XCircle className="h-3.5 w-3.5 text-rose-400 shrink-0" />;
  }
  return <span className="h-2 w-2 rounded-full bg-violet-400/70 shrink-0" />;
}

export function LiveAgent({ ownerId, onSignOut }: LiveAgentProps) {
  const [messages, setMessages] = useState<LiveMessage[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const [voiceActive, setVoiceActive] = useState(false);
  const [voiceConnecting, setVoiceConnecting] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [status, setStatus] = useState<AgentExecutionStatus>('Pending');
  const [activityLabel, setActivityLabel] = useState('Tap mic to talk live');
  const [pendingConfirm, setPendingConfirm] = useState<AgentPendingConfirmation | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [expandedShot, setExpandedShot] = useState<string | null>(null);
  const [shownShots, setShownShots] = useState<Record<string, boolean>>({});
  const [playerCommand, setPlayerCommand] = useState<PlayerCommand | null>(null);
  const [audioLevel, setAudioLevel] = useState(0);
  const [windowsTokenInput, setWindowsTokenInput] = useState(() => getSavedWindowsToken());
  const [windowsBusyMsgId, setWindowsBusyMsgId] = useState<string | null>(null);
  const [companionState, setCompanionState] = useState<CompanionStateSnapshot>(INITIAL_COMPANION_STATE);
  const [activeTask, setActiveTask] = useState<{
    goal: string;
    app: string;
    phase: AgentStepEvent['phase'];
    status: AgentExecutionStatus;
    steps: AgentStepEvent[];
    summary: string;
  } | null>(null);

  const liveSessionRef = useRef<LiveVoiceSession | null>(null);
  const activeLiveUserIdRef = useRef<string | null>(null);
  const activeLiveAssistantIdRef = useRef<string | null>(null);
  const activeMediaMessageIdRef = useRef<string | null>(null);
  const cmdSeqRef = useRef(0);
  const runAbortRef = useRef<AbortController | null>(null);
  const conversationIdRef = useRef<string | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const isAndroid = isAndroidDevice();

  useEffect(() => {
    conversationIdRef.current = conversationId;
  }, [conversationId]);

  // Load persisted conversation so context survives refreshes without any extra Chat page
  useEffect(() => {
    let cancelled = false;
    async function loadHistory() {
      try {
        const convs = await listConversations(ownerId);
        if (cancelled || !convs[0]) return;
        setConversationId(convs[0].id);
        const saved = await listMessages(ownerId, convs[0].id);
        if (cancelled) return;
        setMessages(
          saved.map((m) => ({
            id: m.id,
            role: m.role,
            content: m.content,
            status: m.role === 'assistant' ? 'Completed and verified' : undefined,
          }))
        );
      } catch {
        // Proceed smoothly with fresh session
      }
    }
    void loadHistory();
    return () => {
      cancelled = true;
    };
  }, [ownerId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, pendingConfirm]);

  const ensureConversationId = useCallback(
    async (firstPrompt: string): Promise<string | null> => {
      if (conversationIdRef.current) return conversationIdRef.current;
      try {
        const id = await createConversation(ownerId, {
          title: firstPrompt.slice(0, 60) || 'NOVA Live Voice Agent',
          model: 'gemini-3.5-flash-lite',
          language: 'bilingual',
        });
        conversationIdRef.current = id;
        setConversationId(id);
        return id;
      } catch {
        return null;
      }
    },
    [ownerId]
  );

  const persistMessage = useCallback(
    async (role: 'user' | 'assistant', content: string, source: 'voice' | 'agent') => {
      const text = content.trim();
      if (!text) return;
      const convId = await ensureConversationId(text);
      if (!convId) return;
      void addMessage(ownerId, convId, {
        role,
        content: text,
        model: role === 'assistant' ? 'gemini-4-live' : undefined,
        language: 'bilingual',
        source,
      }).catch(() => {});
    },
    [ensureConversationId, ownerId]
  );

  const ensureLiveAssistantMessage = useCallback(() => {
    if (activeLiveAssistantIdRef.current) return activeLiveAssistantIdRef.current;
    const id = `la_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    activeLiveAssistantIdRef.current = id;
    setMessages((prev) => [
      ...prev,
      { id, role: 'assistant', content: '', status: 'Understanding command', tools: [] },
    ]);
    return id;
  }, []);

  const applyMediaAction = useCallback((targetMsgId: string, action: AgentMediaAction) => {
    if (action.action === 'pause' || action.action === 'resume' || action.action === 'stop' || action.action === 'next') {
      cmdSeqRef.current += 1;
      setPlayerCommand({ action: action.action, seq: cmdSeqRef.current });
      setStatus(action.action === 'pause' ? 'Paused' : action.action === 'stop' ? 'Completed and verified' : 'Loading media');
      setActivityLabel(
        action.action === 'pause'
          ? 'Paused playback'
          : action.action === 'stop'
            ? 'Playback stopped'
            : action.action === 'next'
              ? 'Loading next song...'
              : 'Resuming playback...'
      );
      return;
    }

    if (action.tracks.length > 0) {
      activeMediaMessageIdRef.current = targetMsgId;
      setStatus(action.action === 'play' ? 'Loading media' : 'Completed and verified');
      setActivityLabel(
        action.action === 'play'
          ? `Loading "${action.tracks[0].title}"...`
          : `Found ${action.tracks.length} YouTube videos`
      );
      setMessages((prev) =>
        prev.map((m) => (m.id === targetMsgId ? { ...m, mediaAction: action } : m))
      );
    }
  }, []);

  const applyAppLaunch = useCallback((targetMsgId: string, launch: AgentAppLaunch) => {
    const attempt = attemptAppLaunch(launch);
    const nextStatus: AgentExecutionStatus = attempt.opened
      ? 'Completed and verified'
      : attempt.mode === 'unsupported'
        ? 'Failed'
        : 'Waiting for user interaction';
    setStatus(nextStatus);
    setActivityLabel(attempt.opened ? `Opened ${launch.appName}` : attempt.message);
    setMessages((prev) =>
      prev.map((m) =>
        m.id === targetMsgId
          ? { ...m, appLaunch: launch, launchNote: attempt.message, status: nextStatus }
          : m
      )
    );
  }, []);

  const applyWindowsAction = useCallback(
    async (targetMsgId: string, payload: AgentWindowsAction, tokenOverride?: string) => {
      // If the backend already dispatched this command over the authenticated WSS relay, display its real verified outcome directly.
      if (payload.transport === 'relay' && !tokenOverride) {
        const nextStatus: AgentExecutionStatus = payload.executed
          ? payload.pendingEmail
            ? 'Needs user confirmation'
            : payload.verified
              ? 'Completed and verified'
              : payload.error
                ? 'Failed'
                : 'Waiting for user interaction'
          : 'Waiting for permission';
        const outcome: WindowsExecutionOutcome = {
          ok: Boolean(payload.executed && !payload.error),
          status: nextStatus,
          summary:
            payload.summary ||
            (payload.executed
              ? `Executed ${payload.description} on Windows Companion.`
              : 'Windows Desktop Companion is disconnected. Click the Windows PC status badge to pair your computer.'),
          bridgeOffline: !payload.executed,
          pendingEmail: payload.pendingEmail,
          mailtoUrl: payload.mailtoUrl,
        };
        setStatus(outcome.status);
        setActivityLabel(outcome.summary);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === targetMsgId
              ? { ...m, windowsAction: payload, windowsOutcome: outcome, status: outcome.status }
              : m
          )
        );
        return;
      }

      setStatus('Waiting for permission');
      setActivityLabel(`Connecting to Windows agent: ${payload.description}`);
      setWindowsBusyMsgId(targetMsgId);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === targetMsgId
            ? { ...m, windowsAction: payload, status: 'Waiting for permission' }
            : m
        )
      );
      try {
        const outcome = await dispatchWindowsAction(payload, tokenOverride);
        setStatus(outcome.status);
        setActivityLabel(outcome.summary);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === targetMsgId
              ? { ...m, windowsAction: payload, windowsOutcome: outcome, status: outcome.status }
              : m
          )
        );
      } finally {
        setWindowsBusyMsgId((cur) => (cur === targetMsgId ? null : cur));
      }
    },
    []
  );

  const stopAll = useCallback(async () => {
    if (liveSessionRef.current) {
      liveSessionRef.current.interrupt();
      liveSessionRef.current.stop();
      liveSessionRef.current = null;
    }
    activeLiveUserIdRef.current = null;
    activeLiveAssistantIdRef.current = null;
    setVoiceActive(false);
    setVoiceConnecting(false);
    setSpeaking(false);
    setAudioLevel(0);

    runAbortRef.current?.abort();
    runAbortRef.current = null;
    setRunning(false);
    setStatus('Pending');
    setActivityLabel('Stopped — tap mic to talk');
    setActiveTask((prev) =>
      prev
        ? { ...prev, status: 'Failed', summary: 'Agent stopped by owner (Emergency Stop sent).' }
        : null
    );
    try {
      await stopAgentRunApi();
    } catch {
      // Aborted locally
    }
  }, []);

  // Start or stop continuous hands-free Gemini Live voice conversation
  const toggleLiveVoice = useCallback(async () => {
    if (voiceActive || voiceConnecting) {
      await stopAll();
      return;
    }

    runAbortRef.current?.abort();
    runAbortRef.current = null;
    setRunning(false);
    setPendingConfirm(null);
    setVoiceConnecting(true);
    setStatus('Waiting for permission');
    setActivityLabel('Requesting microphone...');

    const session = new LiveVoiceSession({
      onReady: () => {
        setVoiceConnecting(false);
        setVoiceActive(true);
        setStatus('Running');
        setActivityLabel('Listening...');
      },
      onInputTranscript: (chunk) => {
        activeLiveAssistantIdRef.current = null;
        if (!activeLiveUserIdRef.current) {
          const uid = `lu_${Date.now()}`;
          activeLiveUserIdRef.current = uid;
          setMessages((prev) => [...prev, { id: uid, role: 'user', content: chunk }]);
        } else {
          const uid = activeLiveUserIdRef.current;
          setMessages((prev) =>
            prev.map((m) => (m.id === uid ? { ...m, content: `${m.content}${chunk}` } : m))
          );
        }
      },
      onOutputTranscript: (chunk) => {
        // Persist completed user transcript before starting assistant turn
        if (activeLiveUserIdRef.current) {
          const prevUid = activeLiveUserIdRef.current;
          activeLiveUserIdRef.current = null;
          setMessages((prev) => {
            const userMsg = prev.find((m) => m.id === prevUid);
            if (userMsg?.content) void persistMessage('user', userMsg.content, 'voice');
            return prev;
          });
        }
        const aid = ensureLiveAssistantMessage();
        setMessages((prev) =>
          prev.map((m) => (m.id === aid ? { ...m, content: `${m.content}${chunk}` } : m))
        );
      },
      onToolStart: (record) => {
        const aid = ensureLiveAssistantMessage();
        setStatus('Running');
        setActivityLabel(`Running ${record.name}...`);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === aid ? { ...m, status: 'Running', tools: [...(m.tools || []), record] } : m
          )
        );
      },
      onToolResult: (record) => {
        const aid = ensureLiveAssistantMessage();
        setActivityLabel(record.status);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === aid
              ? {
                  ...m,
                  tools: (m.tools || []).map((t) => (t.id === record.id ? record : t)),
                }
              : m
          )
        );
      },
      onSources: (sources) => {
        const aid = ensureLiveAssistantMessage();
        setMessages((prev) => prev.map((m) => (m.id === aid ? { ...m, sources } : m)));
      },
      onScreenshot: (snapshot) => {
        const aid = ensureLiveAssistantMessage();
        setMessages((prev) => prev.map((m) => (m.id === aid ? { ...m, snapshot } : m)));
      },
      onMediaAction: (mediaAction) => {
        const aid = ensureLiveAssistantMessage();
        applyMediaAction(aid, mediaAction);
      },
      onAppLaunch: (appLaunch) => {
        const aid = ensureLiveAssistantMessage();
        applyAppLaunch(aid, appLaunch);
      },
      onWindowsAction: (windowsAction) => {
        const aid = ensureLiveAssistantMessage();
        void applyWindowsAction(aid, windowsAction);
      },
      onFileChange: (filePath) => {
        const aid = ensureLiveAssistantMessage();
        setMessages((prev) =>
          prev.map((m) =>
            m.id === aid
              ? { ...m, filesChanged: Array.from(new Set([...(m.filesChanged || []), filePath])) }
              : m
          )
        );
      },
      onTerminal: (terminal) => {
        const aid = ensureLiveAssistantMessage();
        setMessages((prev) => prev.map((m) => (m.id === aid ? { ...m, terminal } : m)));
      },
      onConfirmation: (confirmation) => {
        setPendingConfirm(confirmation);
        setStatus('Needs user confirmation');
        setActivityLabel(`Approve ${confirmation.toolName}?`);
      },
      onInteractionStatus: (s) => {
        if (s === 'in_progress') {
          setRunning(true);
          setActivityLabel('Working...');
        } else {
          setRunning(false);
          if (!speaking) setActivityLabel('Listening...');
        }
      },
      onSpeakingChange: (isSpeaking) => {
        setSpeaking(isSpeaking);
        if (isSpeaking) setActivityLabel('Speaking...');
        else if (liveSessionRef.current?.isConnected()) setActivityLabel('Listening...');
      },
      onAudioLevel: (lvl) => setAudioLevel(lvl),
      onInterrupted: () => {
        setSpeaking(false);
        setActivityLabel('Listening...');
      },
      onTurnComplete: () => {
        if (activeLiveAssistantIdRef.current) {
          const aid = activeLiveAssistantIdRef.current;
          activeLiveAssistantIdRef.current = null;
          setMessages((prev) => {
            const msg = prev.find((m) => m.id === aid);
            if (msg?.content) void persistMessage('assistant', msg.content, 'voice');
            return prev.map((m) =>
              m.id === aid ? { ...m, status: 'Completed and verified' } : m
            );
          });
        }
        setStatus('Completed and verified');
      },
      onStatus: (nextStatus, msg) => {
        setStatus(nextStatus);
        if (msg) setActivityLabel(msg);
      },
      onError: (msg) => {
        setVoiceConnecting(false);
        setStatus('Failed');
        setActivityLabel(msg);
        setMessages((prev) => [
          ...prev,
          { id: `err_${Date.now()}`, role: 'assistant', content: `Live voice unavailable: ${msg}`, status: 'Failed' },
        ]);
      },
      onClosed: () => {
        const wasActive = Boolean(liveSessionRef.current);
        liveSessionRef.current = null;
        activeLiveUserIdRef.current = null;
        activeLiveAssistantIdRef.current = null;
        setVoiceActive(false);
        setVoiceConnecting(false);
        setSpeaking(false);
        setRunning(false);
        setAudioLevel(0);
        if (wasActive) {
          setActivityLabel('Voice disconnected — tap mic to reconnect');
        }
      },
    });

    liveSessionRef.current = session;
    try {
      await session.start();
    } catch (err) {
      liveSessionRef.current = null;
      setVoiceConnecting(false);
      setVoiceActive(false);
      setStatus('Failed');
      setActivityLabel(
        err instanceof Error && err.name === 'NotAllowedError'
          ? 'Microphone permission denied'
          : err instanceof Error
            ? err.message
            : 'Could not start microphone.'
      );
    }
  }, [applyAppLaunch, applyMediaAction, applyWindowsAction, ensureLiveAssistantMessage, persistMessage, speaking, stopAll, voiceActive, voiceConnecting]);

  // Text command handler: routes straight into active Live Voice session, or SSE agent stream otherwise
  const sendTextCommand = useCallback(
    async (rawGoal: string) => {
      const goal = rawGoal.trim();
      if (!goal) return;
      setInput('');
      setPendingConfirm(null);

      // If hands-free Gemini Live voice is active, speak the reply directly through the same session
      if (liveSessionRef.current?.isConnected()) {
        activeLiveUserIdRef.current = null;
        activeLiveAssistantIdRef.current = null;
        setMessages((prev) => [...prev, { id: `u_${Date.now()}`, role: 'user', content: goal }]);
        void persistMessage('user', goal, 'agent');
        setActivityLabel('Thinking...');
        liveSessionRef.current.sendText(goal);
        return;
      }

      if (running) return;
      setRunning(true);
      setStatus('Running');
      setActivityLabel('Working...');
      setActiveTask({
        goal,
        app: companionState.connected ? 'Windows PC' : 'Web Agent',
        phase: 'understand',
        status: 'Running',
        steps: [
          {
            phase: 'understand',
            summary: 'Understanding instruction and selecting safe tools...',
            status: 'Running',
            timestamp: new Date().toISOString(),
          },
        ],
        summary: 'Analyzing task...',
      });

      const userId = `u_${Date.now()}`;
      const assistantId = `a_${Date.now() + 1}`;
      const historyPayload = messages.slice(-8).map((m) => ({
        role: m.role,
        content: m.content.slice(0, 2000),
      }));

      setMessages((prev) => [
        ...prev,
        { id: userId, role: 'user', content: goal },
        { id: assistantId, role: 'assistant', content: '', status: 'Running', tools: [] },
      ]);
      void persistMessage('user', goal, 'agent');

      const controller = new AbortController();
      runAbortRef.current = controller;

      let assembled = '';
      let finalAnswer = '';

      try {
        await runAutonomousAgentStream(
          { goal, projectId: 'live-agent', language: 'bilingual', history: historyPayload },
          {
            onRunStarted: () => {
              setActiveTask((prev) => (prev ? { ...prev, phase: 'plan', status: 'Running' } : prev));
            },
            onAgentStep: (step) => {
              setActivityLabel(step.summary || step.phase);
              setActiveTask((prev) =>
                prev
                  ? {
                      ...prev,
                      phase: step.phase,
                      app: step.app || prev.app,
                      status: step.status,
                      summary: step.summary,
                      steps: [...prev.steps.slice(-7), step],
                    }
                  : prev
              );
            },
            onStatus: ({ status: s, message }) => {
              setStatus(s);
              setActivityLabel(message || s);
              setActiveTask((prev) => (prev ? { ...prev, status: s, summary: message || s } : prev));
              setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, status: s } : m)));
            },
            onToolStart: (record) => {
              setActivityLabel(`Running ${record.name}...`);
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId ? { ...m, tools: [...(m.tools || []), record] } : m
                )
              );
            },
            onToolResult: (record) => {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId
                    ? { ...m, tools: (m.tools || []).map((t) => (t.id === record.id ? record : t)) }
                    : m
                )
              );
            },
            onSources: ({ sources }) => {
              setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, sources } : m)));
            },
            onScreenshot: ({ snapshot }) => {
              setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, snapshot } : m)));
            },
            onMediaAction: (mediaAction) => {
              applyMediaAction(assistantId, mediaAction);
            },
            onAppLaunch: (appLaunch) => {
              applyAppLaunch(assistantId, appLaunch);
            },
            onWindowsAction: (windowsAction) => {
              void applyWindowsAction(assistantId, windowsAction);
            },
            onFileChange: ({ path }) => {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId
                    ? { ...m, filesChanged: Array.from(new Set([...(m.filesChanged || []), path])) }
                    : m
                )
              );
            },
            onTerminal: (terminal) => {
              setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, terminal } : m)));
            },
            onConfirmation: (cfm) => {
              setPendingConfirm(cfm);
              setStatus('Needs user confirmation');
              setActivityLabel(`Approve ${cfm.toolName}?`);
            },
            onDelta: (chunk) => {
              assembled += chunk;
              setMessages((prev) =>
                prev.map((m) => (m.id === assistantId ? { ...m, content: assembled } : m))
              );
            },
            onError: (errMsg) => setActivityLabel(errMsg),
            onDone: (done) => {
              finalAnswer = done.answer || assembled || 'Done.';
              setStatus(done.status);
              setActivityLabel(done.status);
              setActiveTask((prev) =>
                prev
                  ? {
                      ...prev,
                      status: done.status,
                      phase: done.status === 'Failed' ? 'recover' : 'verify',
                      summary: finalAnswer.slice(0, 140),
                    }
                  : prev
              );
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId
                    ? {
                        ...m,
                        content: finalAnswer,
                        status: done.status,
                        sources: done.sources.length ? done.sources : m.sources,
                      }
                    : m
                )
              );
            },
          },
          controller.signal
        );

        if (finalAnswer) void persistMessage('assistant', finalAnswer, 'agent');
      } catch (err) {
        if (!controller.signal.aborted) {
          const msg = err instanceof Error ? err.message : 'Agent request failed.';
          setStatus('Failed');
          setActivityLabel(msg);
          setActiveTask((prev) =>
            prev ? { ...prev, status: 'Failed', phase: 'recover', summary: msg } : prev
          );
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? { ...m, content: `Unable to complete: ${msg}`, status: 'Failed' }
                : m
            )
          );
        }
      } finally {
        setRunning(false);
        if (runAbortRef.current === controller) runAbortRef.current = null;
      }
    },
    [applyAppLaunch, applyMediaAction, applyWindowsAction, companionState.connected, messages, persistMessage, running]
  );

  const handleConfirm = async (approved: boolean) => {
    if (!pendingConfirm) return;
    const target = pendingConfirm;
    setConfirmBusy(true);
    try {
      if (liveSessionRef.current?.isConnected()) {
        liveSessionRef.current.sendConfirmation(target.confirmationId, approved);
        setPendingConfirm(null);
        setActivityLabel(approved ? `Approved ${target.toolName}` : `Denied ${target.toolName}`);
      } else {
        const res = await confirmAgentActionApi(target.confirmationId, approved);
        setPendingConfirm(null);
        setStatus(res.status);
        setActivityLabel(res.status);
        setMessages((prev) => [
          ...prev,
          {
            id: `cfm_${Date.now()}`,
            role: 'assistant',
            content: res.summary,
            status: res.status,
            snapshot: res.browserSnapshot,
            terminal: res.terminalOutput,
          },
        ]);
      }
    } catch (err) {
      setActivityLabel(err instanceof Error ? err.message : 'Approval failed.');
    } finally {
      setConfirmBusy(false);
    }
  };

  useEffect(() => {
    void fetchCompanionStatus()
      .then((s) => setCompanionState(s))
      .catch(() => undefined);
    const unsubscribe = subscribeCompanionStatus((s) => setCompanionState(s));
    return () => {
      unsubscribe();
      liveSessionRef.current?.stop();
      runAbortRef.current?.abort();
    };
  }, []);

  const orbState: OrbState = speaking
    ? 'speaking'
    : running || voiceConnecting
      ? 'thinking'
      : voiceActive
        ? 'listening'
        : 'idle';

  const anyActive = voiceActive || voiceConnecting || speaking || running;

  return (
    <div className="flex h-dvh w-full flex-col bg-[#06060b] text-[#f4f4f8]">
      {/* Minimal Header — NOVA AI branding + install button + live activity indicator + sign out */}
      <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-white/[0.08] bg-[#080811]/90 px-3 backdrop-blur-md sm:px-6">
        <div className="flex items-center gap-2 min-w-0 shrink-0">
          <img
            src={NOVA_ASSETS.orbEmblem}
            alt=""
            aria-hidden="true"
            width={26}
            height={26}
            decoding="async"
            referrerPolicy="no-referrer"
            className="h-6.5 w-6.5 rounded-full border border-violet-400/35 object-cover shrink-0"
          />
          <span className="font-display text-base font-semibold tracking-tight text-white whitespace-nowrap">
            NOVA AI
          </span>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
          <div
            className="flex items-center gap-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] px-2.5 py-1 text-xs text-[#cfcfe4] max-w-[180px] md:max-w-[260px]"
            aria-live="polite"
          >
            <StatusGlyph status={voiceActive && !running && !speaking ? 'Running' : status} />
            <span className="truncate">{activityLabel}</span>
          </div>

          <button
            type="button"
            onClick={onSignOut}
            aria-label="Sign out"
            title="Sign out"
            className="rounded-lg p-1.5 text-[#8a8aa4] hover:bg-white/[0.06] hover:text-rose-400 transition-colors cursor-pointer shrink-0"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </header>

      {/* Central Voice Interface + Single Conversation Display */}
      <main className="flex flex-1 flex-col min-h-0 overflow-y-auto px-4 py-4 sm:px-6">
        <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-5">
          {/* Central Voice Orb Focal Point */}
          <div className={`flex flex-col items-center justify-center text-center transition-all ${messages.length === 0 ? 'flex-1 py-8' : 'py-2'}`}>
            <button
              type="button"
              onClick={() => void toggleLiveVoice()}
              aria-label={voiceActive ? 'Stop live voice session' : 'Start hands-free live voice session'}
              className="group relative rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400/70 cursor-pointer"
            >
              <NovaOrb
                state={orbState}
                size={messages.length === 0 ? 210 : 96}
                audioLevel={audioLevel}
              />
            </button>
            {messages.length === 0 && (
              <>
                <h1 className="mt-4 font-display text-2xl font-semibold tracking-tight text-white sm:text-3xl">
                  NOVA AI Live Voice Agent
                </h1>
                <p className="mt-2 max-w-sm text-sm leading-relaxed text-[#9696b2]">
                  Tap the orb or microphone to speak naturally in Tamil or English. I listen, act with real tools, and speak the result.
                </p>
              </>
            )}

            {activeTask && (
              <div className="mt-3 w-full max-w-xl rounded-xl border border-white/[0.09] bg-[#0b0b15] px-3.5 py-2.5 text-left text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <StatusGlyph status={activeTask.status} />
                    <span className="truncate font-medium text-white">{activeTask.goal}</span>
                  </div>
                  {running ? (
                    <button
                      type="button"
                      onClick={() => void stopAll()}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md bg-rose-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-rose-500 cursor-pointer"
                    >
                      <Square className="h-2.5 w-2.5 fill-white" />
                      Stop Agent
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setActiveTask(null)}
                      className="shrink-0 text-[11px] text-[#8d8da6] hover:text-white cursor-pointer"
                    >
                      Dismiss
                    </button>
                  )}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#9b9bb8]">
                  <span>
                    App: <span className="text-sky-300">{activeTask.app}</span>
                  </span>
                  <span>
                    Phase: <span className="uppercase text-violet-300">{activeTask.phase}</span>
                  </span>
                  <span>
                    Status:{' '}
                    <span
                      className={
                        activeTask.status === 'Completed and verified'
                          ? 'text-emerald-300'
                          : activeTask.status === 'Failed'
                            ? 'text-rose-300'
                            : 'text-amber-300'
                      }
                    >
                      {activeTask.status}
                    </span>
                  </span>
                </div>
                {activeTask.steps.length > 0 && (
                  <div className="mt-2 max-h-24 space-y-1 overflow-y-auto border-t border-white/[0.06] pt-1.5">
                    {activeTask.steps.slice(-4).map((step, idx) => (
                      <div key={`${step.timestamp}_${idx}`} className="flex items-start gap-1.5 text-[11px] text-[#b4b4ce]">
                        <span className="shrink-0 font-mono text-[10px] uppercase text-sky-400/90">
                          {step.phase}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{step.summary}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Live Conversation & Inline Action Results */}
          {messages.length > 0 && (
            <div className="flex flex-col gap-4 pb-4">
              {messages.map((msg) => (
                <div
                  key={msg.id}
                  className={`nova-fade-in flex flex-col gap-2 ${
                    msg.role === 'user' ? 'items-end' : 'items-start'
                  }`}
                >
                  {msg.role === 'user' ? (
                    <div className="max-w-[85%] rounded-2xl border border-violet-400/25 bg-violet-600/20 px-4 py-2.5 text-sm leading-relaxed text-white sm:max-w-[75%]">
                      {msg.content}
                    </div>
                  ) : (
                    <div className="w-full space-y-3 rounded-2xl border border-white/[0.07] bg-[#0b0b14] px-4 py-3.5 sm:px-5">
                      {msg.tools && msg.tools.length > 0 && (
                        <div className="space-y-1 border-b border-white/[0.06] pb-2.5">
                          {msg.tools.map((tool) => (
                            <div key={tool.id} className="flex items-start gap-2 text-xs text-[#a8a8c2]">
                              <StatusGlyph status={tool.status} />
                              <div className="min-w-0 flex-1">
                                <span className="font-mono text-sky-300">{tool.name}</span>
                                <span className="mx-1.5 text-white/25">·</span>
                                <span className="text-[#c5c5dc]">{tool.summary || tool.status}</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      {msg.content ? (
                        <MarkdownView content={msg.content} />
                      ) : (
                        <div className="flex items-center gap-2 text-xs text-[#9c9cb8]">
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-400" />
                          <span>{activityLabel}</span>
                        </div>
                      )}

                      {msg.filesChanged && msg.filesChanged.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          <Code2 className="h-3.5 w-3.5 text-violet-300" />
                          {msg.filesChanged.map((f) => (
                            <span
                              key={f}
                              className="rounded border border-violet-400/25 bg-violet-500/10 px-2 py-0.5 font-mono text-[11px] text-violet-200"
                            >
                              {f}
                            </span>
                          ))}
                        </div>
                      )}

                      {msg.terminal && (
                        <div className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#05050a] font-mono text-xs">
                          <div className="flex items-center justify-between border-b border-white/[0.06] px-3 py-1.5 text-[11px] text-[#8d8da6]">
                            <span className="inline-flex items-center gap-1.5 truncate">
                              <Terminal className="h-3 w-3 text-sky-400 shrink-0" />
                              {msg.terminal.command}
                            </span>
                            <span className={msg.terminal.passed ? 'text-emerald-400' : 'text-rose-400'}>
                              exit {msg.terminal.exitCode ?? 'null'} · {msg.terminal.durationMs}ms
                            </span>
                          </div>
                          <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words p-3 text-[#e0e0f2]">
                            {msg.terminal.stdout}
                            {msg.terminal.stderr ? `\n${msg.terminal.stderr}` : ''}
                            {!msg.terminal.stdout && !msg.terminal.stderr ? '(no output)' : ''}
                          </pre>
                        </div>
                      )}

                      {/* Real Playable YouTube Video / Music Player (NOT a thumbnail!) */}
                      {msg.mediaAction && msg.mediaAction.tracks.length > 0 && (
                        <YouTubePlayer
                          tracks={msg.mediaAction.tracks}
                          initialIndex={msg.mediaAction.activeIndex || 0}
                          autoPlay={Boolean(msg.mediaAction.autoPlayRequested)}
                          externalCommand={
                            activeMediaMessageIdRef.current === msg.id ? playerCommand : null
                          }
                          onStatusChange={(nextStatus, detail) => {
                            setStatus(nextStatus);
                            setActivityLabel(detail);
                            setMessages((prev) =>
                              prev.map((m) =>
                                m.id === msg.id ? { ...m, status: nextStatus } : m
                              )
                            );
                          }}
                        />
                      )}

                      {/* Real App / Website Launch Card */}
                      {msg.appLaunch && (
                        <div className="rounded-xl border border-sky-400/25 bg-sky-500/[0.06] p-3 space-y-2">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-xs font-semibold text-white">
                                {msg.appLaunch.appName}
                              </p>
                              <p className="mt-0.5 text-[11px] text-[#b4c4dc]">
                                {msg.launchNote || msg.appLaunch.note}
                              </p>
                            </div>
                            <StatusGlyph status={msg.status} />
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            {isAndroid && msg.appLaunch.androidIntentUri && (
                              <a
                                href={msg.appLaunch.androidIntentUri}
                                onClick={() => {
                                  setStatus('Opening application');
                                  setActivityLabel(`Launching ${msg.appLaunch?.appName} app...`);
                                }}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold text-black hover:bg-sky-400"
                              >
                                <Smartphone className="h-3.5 w-3.5" />
                                Open {msg.appLaunch.appName} App
                              </a>
                            )}
                            {msg.appLaunch.webUrl && (
                              <a
                                href={msg.appLaunch.webUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={() => {
                                  setStatus('Completed and verified');
                                  setActivityLabel(`Opened ${msg.appLaunch?.appName} in browser`);
                                }}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-400/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-100 hover:bg-sky-500/25"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                                Open {msg.appLaunch.appName} in Browser
                              </a>
                            )}
                          </div>
                        </div>
                      )}

                      {/* Windows Desktop Agent Control Card (real localhost bridge — never simulated) */}
                      {msg.windowsAction && (
                        <div className="rounded-xl border border-violet-400/25 bg-violet-500/[0.06] p-3 space-y-2.5">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex items-start gap-2 min-w-0">
                              <Monitor className="h-4 w-4 text-violet-300 shrink-0 mt-0.5" />
                              <div className="min-w-0">
                                <p className="text-xs font-semibold text-white">
                                  Windows Desktop Agent · {msg.windowsAction.description}
                                </p>
                                <p className="mt-0.5 text-[11px] text-[#c0c0d8]">
                                  {msg.windowsOutcome?.summary ||
                                    'Waiting for local Windows agent response (http://127.0.0.1:8765)...'}
                                </p>
                              </div>
                            </div>
                            <StatusGlyph status={msg.windowsOutcome?.status || msg.status} />
                          </div>

                          {msg.windowsOutcome?.needsToken && (
                            <div className="flex flex-wrap items-center gap-2 pt-1">
                              <input
                                type="password"
                                value={windowsTokenInput}
                                onChange={(e) => setWindowsTokenInput(e.target.value)}
                                placeholder="Paste token from windows_agent/.nova_pairing_token"
                                className="min-w-0 flex-1 rounded-lg border border-white/[0.14] bg-black/50 px-2.5 py-1.5 text-xs text-white placeholder-[#7d7d99] focus:border-violet-400 focus:outline-none"
                                aria-label="Windows agent pairing token"
                              />
                              <button
                                type="button"
                                disabled={windowsBusyMsgId === msg.id || !windowsTokenInput.trim()}
                                onClick={() => {
                                  const clean = windowsTokenInput.trim();
                                  saveWindowsToken(clean);
                                  if (msg.windowsAction) {
                                    void applyWindowsAction(msg.id, msg.windowsAction, clean);
                                  }
                                }}
                                className="rounded-lg bg-violet-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-400 disabled:opacity-50 cursor-pointer"
                              >
                                Pair & Retry
                              </button>
                            </div>
                          )}

                          {msg.windowsOutcome?.pendingEmail && (
                            <div className="rounded-lg border border-amber-400/35 bg-amber-500/10 p-2.5 space-y-2 text-[11px]">
                              <div className="space-y-0.5 text-amber-100">
                                <p>
                                  <span className="text-amber-300 font-medium">To:</span>{' '}
                                  {msg.windowsOutcome.pendingEmail.recipient}
                                </p>
                                <p>
                                  <span className="text-amber-300 font-medium">Subject:</span>{' '}
                                  {msg.windowsOutcome.pendingEmail.subject}
                                </p>
                                <p className="text-amber-100/80 whitespace-pre-wrap">
                                  {msg.windowsOutcome.pendingEmail.bodyPreview}
                                </p>
                              </div>
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  disabled={windowsBusyMsgId === msg.id}
                                  onClick={async () => {
                                    const pending = msg.windowsOutcome?.pendingEmail;
                                    if (!pending) return;
                                    setWindowsBusyMsgId(msg.id);
                                    try {
                                      const out =
                                        msg.windowsAction?.transport === 'relay'
                                          ? await sendConfirmedCompanionEmail(pending.confirmationId, true)
                                          : await confirmWindowsEmail(
                                              pending.confirmationId,
                                              true,
                                              msg.windowsAction?.bridgeUrl
                                            );
                                      setStatus(out.status);
                                      setActivityLabel(out.summary);
                                      setMessages((prev) =>
                                        prev.map((m) =>
                                          m.id === msg.id
                                            ? { ...m, windowsOutcome: out, status: out.status }
                                            : m
                                        )
                                      );
                                    } finally {
                                      setWindowsBusyMsgId((cur) => (cur === msg.id ? null : cur));
                                    }
                                  }}
                                  className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-black hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                                >
                                  Send Email
                                </button>
                                <button
                                  type="button"
                                  disabled={windowsBusyMsgId === msg.id}
                                  onClick={async () => {
                                    const pending = msg.windowsOutcome?.pendingEmail;
                                    if (!pending) return;
                                    setWindowsBusyMsgId(msg.id);
                                    try {
                                      const out =
                                        msg.windowsAction?.transport === 'relay'
                                          ? await sendConfirmedCompanionEmail(pending.confirmationId, false)
                                          : await confirmWindowsEmail(
                                              pending.confirmationId,
                                              false,
                                              msg.windowsAction?.bridgeUrl
                                            );
                                      setStatus(out.status);
                                      setActivityLabel(out.summary);
                                      setMessages((prev) =>
                                        prev.map((m) =>
                                          m.id === msg.id
                                            ? { ...m, windowsOutcome: out, status: out.status }
                                            : m
                                        )
                                      );
                                    } finally {
                                      setWindowsBusyMsgId((cur) => (cur === msg.id ? null : cur));
                                    }
                                  }}
                                  className="rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-white hover:bg-white/10 disabled:opacity-50 cursor-pointer"
                                >
                                  Cancel
                                </button>
                                {msg.windowsOutcome.mailtoUrl && (
                                  <a
                                    href={msg.windowsOutcome.mailtoUrl}
                                    className="inline-flex items-center gap-1 rounded-lg border border-sky-400/35 bg-sky-500/10 px-2.5 py-1.5 text-xs text-sky-200 hover:bg-sky-500/20"
                                  >
                                    <ExternalLink className="h-3 w-3" />
                                    Open Mail App
                                  </a>
                                )}
                              </div>
                            </div>
                          )}

                          {msg.windowsOutcome?.bridgeOffline && (
                            <p className="text-[11px] text-amber-200/90">
                              Desktop control is unavailable in this session.
                            </p>
                          )}
                        </div>
                      )}

                      {/* Separated Browser Verification Capture (never pretends a screenshot is the opened app) */}
                      {msg.snapshot && (
                        <div className="overflow-hidden rounded-xl border border-white/[0.1] bg-[#07070f]">
                          <div className="flex items-center justify-between gap-2 px-3 py-2 text-[11px] text-[#9b9bb5]">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <Globe className="h-3 w-3 text-sky-400 shrink-0" />
                              <span className="truncate font-medium text-white">
                                {msg.snapshot.title || msg.snapshot.url}
                              </span>
                            </div>
                            <div className="flex shrink-0 items-center gap-2">
                              {msg.snapshot.screenshotDataUrl && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setShownShots((prev) => ({
                                      ...prev,
                                      [msg.id]: !prev[msg.id],
                                    }))
                                  }
                                  className="text-sky-300 hover:text-sky-200 cursor-pointer"
                                >
                                  {shownShots[msg.id] ? 'Hide capture' : 'View capture'}
                                </button>
                              )}
                              <a
                                href={msg.snapshot.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 text-violet-300 hover:text-violet-200"
                              >
                                Open
                                <ExternalLink className="h-3 w-3" />
                              </a>
                            </div>
                          </div>
                          {msg.snapshot.screenshotDataUrl && shownShots[msg.id] && (
                            <button
                              type="button"
                              onClick={() => setExpandedShot(msg.snapshot?.screenshotDataUrl || null)}
                              className="block w-full border-t border-white/[0.07] cursor-zoom-in bg-black"
                              aria-label="Expand browser verification capture"
                            >
                              <img
                                src={msg.snapshot.screenshotDataUrl}
                                alt={`Browser verification capture of ${msg.snapshot.title || msg.snapshot.url}`}
                                className="max-h-72 w-full object-contain bg-black"
                              />
                            </button>
                          )}
                        </div>
                      )}

                      {msg.sources && msg.sources.length > 0 && (
                        <div className="space-y-1.5 border-t border-white/[0.06] pt-2.5">
                          {msg.sources.slice(0, 6).map((src) => (
                            <a
                              key={src.url}
                              href={src.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="flex items-start justify-between gap-2 rounded-lg border border-white/[0.07] bg-black/30 px-3 py-2 text-xs hover:border-sky-400/40 transition-colors"
                            >
                              <div className="min-w-0">
                                <p className="truncate font-medium text-sky-300">{src.title}</p>
                                {src.snippet && (
                                  <p className="mt-0.5 line-clamp-1 text-[11px] text-[#8d8da6]">{src.snippet}</p>
                                )}
                              </div>
                              <ExternalLink className="h-3 w-3 mt-0.5 shrink-0 text-[#7d7d99]" />
                            </a>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Inline Safety Confirmation Gate */}
          {pendingConfirm && (
            <div className="nova-fade-in rounded-2xl border border-amber-400/40 bg-amber-500/10 p-4 space-y-3">
              <div className="flex items-start gap-2.5">
                <ShieldAlert className="h-5 w-5 text-amber-300 shrink-0 mt-0.5" />
                <div className="min-w-0 text-xs">
                  <p className="text-sm font-semibold text-amber-100">Confirmation required</p>
                  <p className="mt-1 text-amber-200/90">{pendingConfirm.reason}</p>
                  <p className="mt-1 font-mono text-[11px] text-amber-300/80 break-all">
                    {pendingConfirm.toolName}({JSON.stringify(pendingConfirm.args)})
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={confirmBusy}
                  onClick={() => void handleConfirm(true)}
                  className="rounded-lg bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-black hover:bg-amber-400 disabled:opacity-50 cursor-pointer"
                >
                  Approve
                </button>
                <button
                  type="button"
                  disabled={confirmBusy}
                  onClick={() => void handleConfirm(false)}
                  className="rounded-lg border border-white/15 bg-black/40 px-3.5 py-1.5 text-xs font-medium text-[#e0e0f0] hover:bg-white/10 disabled:opacity-50 cursor-pointer"
                >
                  Deny
                </button>
              </div>
            </div>
          )}

          <div ref={bottomRef} />
        </div>
      </main>

      {/* Minimal Voice-First Control Bar: Microphone + Alternative Text Input + Stop + Send */}
      <footer className="shrink-0 border-t border-white/[0.08] bg-[#080811]/95 px-4 py-3 backdrop-blur-md sm:px-6">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void sendTextCommand(input);
          }}
          className="mx-auto flex w-full max-w-3xl items-end gap-2"
        >
          <button
            type="button"
            onClick={() => void toggleLiveVoice()}
            aria-label={voiceActive ? 'Turn off live voice' : 'Start hands-free live voice'}
            title={voiceActive ? 'Hands-free voice active (tap to stop)' : 'Start hands-free voice (Tamil / English)'}
            className={`flex h-[46px] w-[46px] shrink-0 items-center justify-center rounded-xl border transition-all cursor-pointer ${
              voiceActive
                ? 'border-sky-400/70 bg-sky-500/25 text-sky-100 shadow-[0_0_20px_rgba(56,189,248,0.28)]'
                : voiceConnecting
                  ? 'border-violet-400/60 bg-violet-500/20 text-violet-200'
                  : 'border-white/14 bg-[#0d0d17] text-[#d0d0e6] hover:border-violet-400/50 hover:text-white'
            }`}
          >
            {voiceConnecting ? (
              <Loader2 className="h-4.5 w-4.5 animate-spin" />
            ) : voiceActive ? (
              <MicOff className="h-4.5 w-4.5" />
            ) : (
              <Mic className="h-4.5 w-4.5" />
            )}
          </button>

          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendTextCommand(input);
              }
            }}
            rows={1}
            placeholder={voiceActive ? 'Hands-free voice active — or type here...' : 'Speak with the mic, or type in Tamil or English...'}
            aria-label="Alternative text command input"
            className="max-h-36 min-h-[46px] flex-1 resize-none rounded-xl border border-white/12 bg-[#0d0d17] px-3.5 py-3 text-sm text-white placeholder:text-[#747490] focus:border-violet-400/55 focus:outline-none"
          />

          <button
            type="button"
            onClick={() => void stopAll()}
            disabled={!anyActive}
            aria-label="Stop"
            title="Stop voice & current action"
            className={`flex h-[46px] w-[46px] shrink-0 items-center justify-center rounded-xl border transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
              anyActive
                ? 'border-rose-400/60 bg-rose-600 text-white hover:bg-rose-500'
                : 'border-white/12 bg-[#0d0d17] text-[#b4b4ce]'
            }`}
          >
            <Square className="h-3.5 w-3.5 fill-current" />
          </button>

          <button
            type="submit"
            disabled={(!voiceActive && running) || !input.trim()}
            aria-label="Send"
            title="Send text command"
            className="flex h-[46px] w-[46px] shrink-0 items-center justify-center rounded-xl bg-gradient-to-r from-violet-600 to-blue-600 text-white hover:from-violet-500 hover:to-blue-500 disabled:opacity-40 disabled:cursor-not-allowed transition-all cursor-pointer"
          >
            {running && !voiceActive ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          </button>
        </form>
      </footer>

      {expandedShot && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4 cursor-zoom-out"
          onClick={() => setExpandedShot(null)}
          role="dialog"
          aria-label="Expanded browser screenshot"
        >
          <img
            src={expandedShot}
            alt="Expanded browser view"
            className="max-h-[92vh] max-w-[95vw] rounded-xl border border-white/15 object-contain"
          />
        </div>
      )}
    </div>
  );
}
