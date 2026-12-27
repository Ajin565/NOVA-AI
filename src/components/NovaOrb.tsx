import { memo, useEffect, useRef } from 'react';

export type OrbState = 'idle' | 'listening' | 'thinking' | 'speaking';

interface NovaOrbProps {
  state: OrbState;
  size?: number;
  audioLevel?: number; // 0 to 1
  label?: string;
}

const STATE_PALETTES: Record<OrbState, { inner: string; mid: string; outer: string; ring: string }> = {
  idle: {
    inner: '#c4b5fd',
    mid: '#7c3aed',
    outer: '#2563eb',
    ring: 'rgba(139, 92, 246, 0.35)',
  },
  listening: {
    inner: '#bae6fd',
    mid: '#0ea5e9',
    outer: '#6366f1',
    ring: 'rgba(56, 189, 248, 0.55)',
  },
  thinking: {
    inner: '#f5d0fe',
    mid: '#9333ea',
    outer: '#3b82f6',
    ring: 'rgba(168, 85, 247, 0.55)',
  },
  speaking: {
    inner: '#e0e7ff',
    mid: '#4f46e5',
    outer: '#38bdf8',
    ring: 'rgba(99, 102, 241, 0.6)',
  },
};

export const NovaOrb = memo(function NovaOrb({ state, size = 220, audioLevel = 0 }: NovaOrbProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<OrbState>(state);
  const levelRef = useRef<number>(audioLevel);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    levelRef.current = audioLevel;
  }, [audioLevel]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrapper = wrapperRef.current;
    if (!canvas || !wrapper) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    ctx.scale(dpr, dpr);

    let rafId = 0;
    let phase = 0;
    let smoothLevel = 0;
    let visible = true;
    const prefersReduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    const renderFrame = () => {
      const current = stateRef.current;
      const palette = STATE_PALETTES[current];
      const targetLevel = levelRef.current;
      smoothLevel += (targetLevel - smoothLevel) * 0.16;

      const speed =
        current === 'thinking' ? 0.048 : current === 'speaking' ? 0.036 : current === 'listening' ? 0.03 : 0.012;
      if (!prefersReduced) {
        phase += speed;
      }

      ctx.clearRect(0, 0, size, size);
      const cx = size / 2;
      const cy = size / 2;
      const baseR = size * 0.31;
      const dynamicAmp =
        current === 'speaking'
          ? 7 + smoothLevel * 12 + Math.sin(phase * 3) * 4
          : current === 'listening'
            ? 5 + smoothLevel * 18
            : current === 'thinking'
              ? 6 + Math.sin(phase * 2) * 3
              : 2.5;

      // Ambient halo
      const halo = ctx.createRadialGradient(cx, cy, baseR * 0.4, cx, cy, size * 0.49);
      halo.addColorStop(0, palette.ring);
      halo.addColorStop(0.55, 'rgba(59, 130, 246, 0.08)');
      halo.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(cx, cy, size * 0.49, 0, Math.PI * 2);
      ctx.fill();

      // Orbital rings
      for (let rIdx = 0; rIdx < 2; rIdx++) {
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(phase * (rIdx === 0 ? 0.45 : -0.35) + rIdx * 1.1);
        ctx.scale(1, 0.42 + rIdx * 0.18);
        ctx.beginPath();
        ctx.arc(0, 0, baseR * (1.28 + rIdx * 0.12) + smoothLevel * 8, 0, Math.PI * 2);
        ctx.strokeStyle = rIdx === 0 ? 'rgba(139, 92, 246, 0.38)' : 'rgba(56, 189, 248, 0.32)';
        ctx.lineWidth = 1.25;
        ctx.stroke();
        ctx.restore();
      }

      // Organic fluid sphere contour
      ctx.save();
      ctx.beginPath();
      const segments = 72;
      for (let i = 0; i <= segments; i++) {
        const angle = (i / segments) * Math.PI * 2;
        const w1 = Math.sin(angle * 3 + phase * 1.6) * dynamicAmp * 0.45;
        const w2 = Math.cos(angle * 5 - phase * 1.2) * dynamicAmp * 0.3;
        const w3 = Math.sin(angle * 2 + phase * 0.9) * dynamicAmp * 0.25;
        const r = baseR + w1 + w2 + w3;
        const x = cx + Math.cos(angle) * r;
        const y = cy + Math.sin(angle) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();

      const orbGrad = ctx.createRadialGradient(
        cx - baseR * 0.28 + Math.sin(phase) * 6,
        cy - baseR * 0.28 + Math.cos(phase * 0.8) * 6,
        baseR * 0.08,
        cx,
        cy,
        baseR * 1.25
      );
      orbGrad.addColorStop(0, palette.inner);
      orbGrad.addColorStop(0.42, palette.mid);
      orbGrad.addColorStop(0.88, palette.outer);
      orbGrad.addColorStop(1, '#090916');
      ctx.fillStyle = orbGrad;
      ctx.fill();

      // Inner crisp glass highlight
      ctx.clip();
      const ribbonGrad = ctx.createLinearGradient(cx - baseR, cy - baseR, cx + baseR, cy + baseR);
      ribbonGrad.addColorStop(0, 'rgba(255, 255, 255, 0.32)');
      ribbonGrad.addColorStop(0.5, 'rgba(196, 181, 253, 0.08)');
      ribbonGrad.addColorStop(1, 'rgba(56, 189, 248, 0.22)');
      ctx.strokeStyle = ribbonGrad;
      ctx.lineWidth = 2;

      for (let k = 0; k < 3; k++) {
        ctx.beginPath();
        for (let x = -baseR * 1.3; x <= baseR * 1.3; x += 8) {
          const y =
            Math.sin((x / baseR) * 2.4 + phase * (1.2 + k * 0.35) + k * 2.1) *
            (10 + smoothLevel * 18 + k * 4);
          if (x === -baseR * 1.3) ctx.moveTo(cx + x, cy + y);
          else ctx.lineTo(cx + x, cy + y);
        }
        ctx.stroke();
      }
      ctx.restore();
    };

    const startLoop = () => {
      if (prefersReduced || rafId || !visible || document.visibilityState === 'hidden') return;
      const tick = () => {
        if (!visible || document.visibilityState === 'hidden') {
          rafId = 0;
          return;
        }
        renderFrame();
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    };

    const stopLoop = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const observer = new IntersectionObserver(
      (entries) => {
        visible = entries.some((e) => e.isIntersecting);
        if (visible) startLoop();
        else stopLoop();
      },
      { threshold: 0.05 }
    );
    observer.observe(wrapper);

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') stopLoop();
      else startLoop();
    };
    document.addEventListener('visibilitychange', onVisibility);

    renderFrame();
    startLoop();

    return () => {
      stopLoop();
      observer.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [size]);

  return (
    <div
      ref={wrapperRef}
      className="relative inline-flex items-center justify-center select-none will-change-transform"
      style={{ width: size, height: size }}
    >
      <canvas ref={canvasRef} style={{ width: size, height: size }} aria-hidden="true" />
    </div>
  );
});
