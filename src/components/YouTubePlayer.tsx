import { useEffect, useId, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  Pause,
  Play,
  SkipForward,
  Smartphone,
  Square,
  XCircle,
} from 'lucide-react';
import type { AgentExecutionStatus, AgentYouTubeTrack } from '../lib/agentApi';
import { isAndroidDevice } from '../lib/androidBridge';

interface YTPlayerInstance {
  playVideo: () => void;
  pauseVideo: () => void;
  stopVideo: () => void;
  loadVideoById: (videoId: string) => void;
  destroy: () => void;
  getPlayerState: () => number;
}

interface YTNamespace {
  Player: new (
    elementId: string,
    options: {
      videoId: string;
      width?: string | number;
      height?: string | number;
      playerVars?: Record<string, string | number>;
      events?: {
        onReady?: (event: { target: YTPlayerInstance }) => void;
        onStateChange?: (event: { data: number; target: YTPlayerInstance }) => void;
        onError?: (event: { data: number; target: YTPlayerInstance }) => void;
      };
    }
  ) => YTPlayerInstance;
  PlayerState: {
    UNSTARTED: number;
    ENDED: number;
    PLAYING: number;
    PAUSED: number;
    BUFFERING: number;
    CUED: number;
  };
}

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let ytApiPromise: Promise<YTNamespace> | null = null;

function loadYouTubeIframeApi(): Promise<YTNamespace> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('YouTube Player requires a browser window.'));
  }
  if (window.YT?.Player) {
    return Promise.resolve(window.YT);
  }
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise<YTNamespace>((resolve, reject) => {
    const existing = document.querySelector('script[src="https://www.youtube.com/iframe_api"]');
    const prevReady = window.onYouTubeIframeAPIReady;
    const timeout = window.setTimeout(() => {
      ytApiPromise = null;
      reject(new Error('YouTube IFrame Player API timed out while loading.'));
    }, 12_000);

    window.onYouTubeIframeAPIReady = () => {
      window.clearTimeout(timeout);
      prevReady?.();
      if (window.YT?.Player) resolve(window.YT);
      else reject(new Error('YouTube Player failed to initialize.'));
    };

    if (!existing) {
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.onerror = () => {
        window.clearTimeout(timeout);
        ytApiPromise = null;
        reject(new Error('Could not load YouTube IFrame Player API.'));
      };
      document.head.appendChild(script);
    }
  });

  return ytApiPromise;
}

export interface PlayerCommand {
  action: 'pause' | 'resume' | 'stop' | 'next';
  seq: number;
}

interface YouTubePlayerProps {
  tracks: AgentYouTubeTrack[];
  initialIndex?: number;
  autoPlay?: boolean;
  externalCommand?: PlayerCommand | null;
  onStatusChange?: (status: AgentExecutionStatus, detail: string) => void;
}

function describeYouTubeError(code: number): string {
  switch (code) {
    case 2:
      return 'Invalid YouTube video ID.';
    case 5:
      return 'HTML5 player error for this video.';
    case 100:
      return 'This video was removed or marked private on YouTube.';
    case 101:
    case 150:
      return 'The video owner restricts embedded playback. Open it directly in YouTube App or browser.';
    default:
      return `YouTube player reported error code ${code}.`;
  }
}

export function YouTubePlayer({
  tracks,
  initialIndex = 0,
  autoPlay = true,
  externalCommand,
  onStatusChange,
}: YouTubePlayerProps) {
  const safeDomId = `nova_yt_${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const [activeIndex, setActiveIndex] = useState(
    Math.max(0, Math.min(initialIndex, Math.max(0, tracks.length - 1)))
  );
  const [playerStatus, setPlayerStatus] = useState<AgentExecutionStatus>('Loading media');
  const [statusDetail, setStatusDetail] = useState('Loading YouTube player...');
  const [apiReady, setApiReady] = useState(false);

  const playerRef = useRef<YTPlayerInstance | null>(null);
  const lastSeqRef = useRef<number>(0);
  const playingConfirmedRef = useRef<boolean>(false);
  const autoplayTimerRef = useRef<number | null>(null);
  const onStatusChangeRef = useRef(onStatusChange);
  const android = isAndroidDevice();

  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  const activeTrack = tracks[activeIndex];

  const updateStatus = (next: AgentExecutionStatus, detail: string) => {
    setPlayerStatus(next);
    setStatusDetail(detail);
    onStatusChangeRef.current?.(next, detail);
  };

  useEffect(() => {
    if (!activeTrack) return;
    let cancelled = false;
    playingConfirmedRef.current = false;
    updateStatus('Loading media', `Loading "${activeTrack.title}"...`);

    if (autoplayTimerRef.current) {
      window.clearTimeout(autoplayTimerRef.current);
      autoplayTimerRef.current = null;
    }

    loadYouTubeIframeApi()
      .then((YT) => {
        if (cancelled) return;
        setApiReady(true);

        if (playerRef.current) {
          playerRef.current.loadVideoById(activeTrack.videoId);
          return;
        }

        playerRef.current = new YT.Player(safeDomId, {
          width: '100%',
          height: '100%',
          videoId: activeTrack.videoId,
          playerVars: {
            autoplay: autoPlay ? 1 : 0,
            playsinline: 1,
            rel: 0,
            modestbranding: 1,
            enablejsapi: 1,
          },
          events: {
            onReady: (ev) => {
              if (cancelled) return;
              if (autoPlay) {
                try {
                  ev.target.playVideo();
                } catch {
                  // Autoplay blocked by browser policy
                }
                // Honest verification: if PLAYING doesn't fire within 3.5s, ask user to tap Play
                autoplayTimerRef.current = window.setTimeout(() => {
                  if (!playingConfirmedRef.current && !cancelled) {
                    updateStatus(
                      'Waiting for user interaction',
                      'Tap Play inside the player (autoplay restricted by browser policy).'
                    );
                  }
                }, 3500);
              } else {
                updateStatus('Waiting for user interaction', 'Ready — tap Play to start.');
              }
            },
            onStateChange: (ev) => {
              if (cancelled) return;
              if (ev.data === YT.PlayerState.PLAYING) {
                playingConfirmedRef.current = true;
                if (autoplayTimerRef.current) {
                  window.clearTimeout(autoplayTimerRef.current);
                  autoplayTimerRef.current = null;
                }
                updateStatus('Playing', `Playing "${activeTrack.title}"`);
              } else if (ev.data === YT.PlayerState.PAUSED) {
                updateStatus('Paused', `Paused "${activeTrack.title}"`);
              } else if (ev.data === YT.PlayerState.BUFFERING) {
                updateStatus('Loading media', `Buffering "${activeTrack.title}"...`);
              } else if (ev.data === YT.PlayerState.ENDED) {
                if (activeIndex < tracks.length - 1) {
                  setActiveIndex((idx) => Math.min(tracks.length - 1, idx + 1));
                } else {
                  updateStatus('Completed and verified', `Finished "${activeTrack.title}"`);
                }
              }
            },
            onError: (ev) => {
              if (cancelled) return;
              if (autoplayTimerRef.current) {
                window.clearTimeout(autoplayTimerRef.current);
                autoplayTimerRef.current = null;
              }
              updateStatus('Failed', describeYouTubeError(ev.data));
            },
          },
        });
      })
      .catch((err) => {
        if (cancelled) return;
        updateStatus('Failed', err instanceof Error ? err.message : 'Could not load YouTube player.');
      });

    return () => {
      cancelled = true;
      if (autoplayTimerRef.current) {
        window.clearTimeout(autoplayTimerRef.current);
        autoplayTimerRef.current = null;
      }
    };
  }, [activeTrack?.videoId]);

  // Cleanup player instance strictly on unmount
  useEffect(() => {
    return () => {
      if (autoplayTimerRef.current) window.clearTimeout(autoplayTimerRef.current);
      try {
        playerRef.current?.destroy();
      } catch {
        // Ignore teardown errors
      }
      playerRef.current = null;
    };
  }, []);

  // Respond to real voice / text media commands (pause, resume, stop, next)
  useEffect(() => {
    if (!externalCommand || externalCommand.seq === lastSeqRef.current) return;
    lastSeqRef.current = externalCommand.seq;
    const player = playerRef.current;

    if (externalCommand.action === 'pause' && player) {
      player.pauseVideo();
      updateStatus('Paused', 'Paused by command.');
    } else if (externalCommand.action === 'resume' && player) {
      player.playVideo();
      updateStatus('Loading media', 'Resuming playback...');
    } else if (externalCommand.action === 'stop' && player) {
      player.stopVideo();
      updateStatus('Completed and verified', 'Playback stopped.');
    } else if (externalCommand.action === 'next' && tracks.length > 1) {
      setActiveIndex((idx) => (idx + 1) % tracks.length);
    }
  }, [externalCommand, tracks.length]);

  if (!activeTrack) return null;

  const badgeIcon =
    playerStatus === 'Playing' ? (
      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
    ) : playerStatus === 'Failed' ? (
      <XCircle className="h-3.5 w-3.5 text-rose-400 shrink-0" />
    ) : playerStatus === 'Waiting for user interaction' ? (
      <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0" />
    ) : playerStatus === 'Paused' ? (
      <Pause className="h-3.5 w-3.5 text-sky-300 shrink-0" />
    ) : (
      <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400 shrink-0" />
    );

  return (
    <div className="overflow-hidden rounded-xl border border-violet-400/25 bg-[#070710]">
      {/* Real embedded YouTube IFrame Player (never a static thumbnail pretending to play) */}
      <div className="relative aspect-video w-full bg-black">
        <div id={safeDomId} className="h-full w-full" />
        {!apiReady && playerStatus === 'Loading media' && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/70 text-xs text-[#c7c7de]">
            <Loader2 className="mr-2 h-4 w-4 animate-spin text-violet-400" />
            Loading official YouTube player...
          </div>
        )}
      </div>

      {/* Honest status + track metadata */}
      <div className="space-y-2.5 p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-white">{activeTrack.title}</p>
            <p className="truncate text-[11px] text-[#9898b5]">
              {activeTrack.channel}
              {activeTrack.duration ? ` · ${activeTrack.duration}` : ''}
              {activeTrack.views ? ` · ${activeTrack.views}` : ''}
            </p>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 rounded border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] text-[#d6d6eb]">
            {badgeIcon}
            {playerStatus}
          </span>
        </div>

        <p className="text-[11px] text-[#a7a7c2]">{statusDetail}</p>

        {/* Real playback controls wired straight to YT.Player + real app/browser destinations */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              if (!playerRef.current) return;
              if (playerStatus === 'Playing') {
                playerRef.current.pauseVideo();
              } else {
                playerRef.current.playVideo();
                updateStatus('Loading media', 'Starting playback...');
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-violet-400/35 bg-violet-600/20 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-violet-600/35 cursor-pointer"
          >
            {playerStatus === 'Playing' ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
            {playerStatus === 'Playing' ? 'Pause' : 'Play'}
          </button>

          <button
            type="button"
            onClick={() => {
              playerRef.current?.stopVideo();
              updateStatus('Completed and verified', 'Playback stopped.');
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-2.5 py-1.5 text-xs text-[#d6d6eb] hover:bg-white/[0.1] cursor-pointer"
          >
            <Square className="h-3 w-3 fill-current" />
            Stop
          </button>

          {tracks.length > 1 && (
            <button
              type="button"
              onClick={() => setActiveIndex((idx) => (idx + 1) % tracks.length)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-2.5 py-1.5 text-xs text-[#d6d6eb] hover:bg-white/[0.1] cursor-pointer"
            >
              <SkipForward className="h-3.5 w-3.5" />
              Next
            </button>
          )}

          {android && (
            <a
              href={activeTrack.androidIntentUri}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-400/40 bg-sky-500/20 px-2.5 py-1.5 text-xs font-medium text-sky-100 hover:bg-sky-500/30"
            >
              <Smartphone className="h-3.5 w-3.5" />
              YouTube App
            </a>
          )}

          <a
            href={activeTrack.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-2.5 py-1.5 text-xs text-sky-300 hover:border-sky-400/40"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            Open Full Video
          </a>
        </div>

        {/* Playable queue selector */}
        {tracks.length > 1 && (
          <div className="space-y-1 border-t border-white/[0.06] pt-2">
            {tracks.slice(0, 4).map((t, idx) => (
              <button
                key={t.videoId}
                type="button"
                onClick={() => setActiveIndex(idx)}
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left text-[11px] transition-colors cursor-pointer ${
                  idx === activeIndex
                    ? 'bg-violet-500/15 text-white'
                    : 'text-[#9b9bb5] hover:bg-white/[0.04] hover:text-white'
                }`}
              >
                <span className="truncate">
                  {idx + 1}. {t.title}
                </span>
                <span className="shrink-0 text-[#7d7d99]">{t.duration}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
