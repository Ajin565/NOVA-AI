import { useState } from 'react';
import { Lock, LogOut, ShieldCheck } from 'lucide-react';
import { NOVA_ASSETS } from '../lib/constants';

interface OwnerGateProps {
  mode: 'signin' | 'unauthorized';
  userEmail?: string | null;
  loading?: boolean;
  error?: string | null;
  onSignIn: () => void;
  onSignOut: () => void;
}

export function OwnerGate({ mode, userEmail, loading, error, onSignIn, onSignOut }: OwnerGateProps) {
  const [imgFailed, setImgFailed] = useState(false);
  const [orbFailed, setOrbFailed] = useState(false);

  return (
    <div className="relative flex min-h-screen w-full items-center justify-center overflow-hidden bg-[#06060a] px-6 py-12">
      {/* Generated ambient light sculpture backdrop */}
      {!imgFailed && (
        <img
          src={NOVA_ASSETS.backdrop}
          alt=""
          aria-hidden="true"
          decoding="async"
          fetchPriority="high"
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
          className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-55"
        />
      )}
      <div
        className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#06060a] via-[#06060a]/70 to-[#06060a]/60"
        aria-hidden="true"
      />
      <div
        className="pointer-events-none absolute left-1/2 top-1/2 h-[520px] w-[520px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-violet-600/12 blur-[120px]"
        aria-hidden="true"
      />

      <main className="relative z-10 w-full max-w-md rounded-2xl border border-white/10 bg-[#0d0d16]/85 p-8 backdrop-blur-xl sm:p-10">
        <div className="flex flex-col items-center text-center">
          <div className="relative mb-6 flex h-20 w-20 items-center justify-center overflow-hidden rounded-full border border-violet-400/25 bg-black">
            {!orbFailed ? (
              <img
                src={NOVA_ASSETS.orbEmblem}
                alt="NOVA AI emblem"
                width={80}
                height={80}
                decoding="async"
                fetchPriority="high"
                referrerPolicy="no-referrer"
                onError={() => setOrbFailed(true)}
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="h-12 w-12 rounded-full bg-gradient-to-tr from-violet-600 to-sky-400" />
            )}
          </div>

          <h1 className="font-display text-3xl font-semibold tracking-tight text-white">NOVA AI</h1>
          <p className="mt-2 max-w-xs text-sm leading-relaxed text-[#a4a4bc]">
            {mode === 'signin'
              ? 'Private hands-free Live Voice Agent with natural Tamil and English conversation.'
              : 'Access to this Live Voice Agent is locked strictly to its verified owner account.'}
          </p>
        </div>

        <div className="mt-8 space-y-4">
          {mode === 'signin' ? (
            <>
              <button
                type="button"
                onClick={onSignIn}
                disabled={loading}
                className="flex w-full items-center justify-center gap-2.5 rounded-xl bg-gradient-to-r from-violet-600 to-blue-600 px-5 py-3 text-sm font-semibold text-white hover:from-violet-500 hover:to-blue-500 disabled:opacity-60 transition-all cursor-pointer"
              >
                <ShieldCheck className="h-4 w-4 shrink-0" />
                <span>{loading ? 'Verifying identity...' : 'Sign in with Google'}</span>
              </button>

              <div className="flex items-center justify-center gap-2 text-xs text-[#8a8aa4]">
                <Lock className="h-3.5 w-3.5 shrink-0" />
                <span>Owner-only access</span>
                <span aria-hidden="true">·</span>
                <span>Public registration disabled</span>
              </div>
            </>
          ) : (
            <div className="space-y-4">
              <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-4 py-3 text-xs leading-relaxed text-rose-200">
                Signed in as <span className="font-medium text-white">{userEmail || 'unknown account'}</span>. This
                private instance does not accept other accounts.
              </div>
              <button
                type="button"
                onClick={onSignOut}
                className="flex w-full items-center justify-center gap-2 rounded-xl border border-white/12 bg-white/5 px-5 py-2.5 text-sm font-medium text-white hover:bg-white/10 transition-colors cursor-pointer"
              >
                <LogOut className="h-4 w-4" />
                <span>Sign out</span>
              </button>
            </div>
          )}

          {error && (
            <p className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-3.5 py-2.5 text-center text-xs text-rose-300">
              {error}
            </p>
          )}
        </div>

        <div className="mt-8 border-t border-white/[0.07] pt-5 flex items-center justify-center gap-2 text-xs text-[#7c7c96]">
          <span>Tamil & English</span>
          <span aria-hidden="true">·</span>
          <span>Encrypted Cloud Firestore</span>
          <span aria-hidden="true">·</span>
          <span>Server-Side Gemini</span>
        </div>
      </main>
    </div>
  );
}
