import { useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import { auth, googleProvider } from './lib/firebase';
import { clearApiTokenCache } from './lib/api';
import { NOVA_OWNER_EMAIL } from './lib/constants';
import { clearFirestoreCache, ensureOwnerProfile } from './lib/firestoreService';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LiveAgent } from './components/LiveAgent';
import { OfflineIndicator } from './components/OfflineIndicator';
import { OwnerGate } from './components/OwnerGate';

function NovaLiveShell() {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
    });
    return unsub;
  }, []);

  const isAuthorizedOwner = Boolean(
    user && user.emailVerified && user.email?.toLowerCase() === NOVA_OWNER_EMAIL.toLowerCase()
  );

  useEffect(() => {
    if (!authReady || !isAuthorizedOwner || !user) return;
    void ensureOwnerProfile(
      user.uid,
      user.email || NOVA_OWNER_EMAIL,
      user.displayName || 'Owner'
    ).catch(() => {});
  }, [authReady, isAuthorizedOwner, user]);

  const handleSignIn = useCallback(async () => {
    setAuthBusy(true);
    setAuthError(null);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sign-in cancelled.';
      if (!msg.includes('popup-closed-by-user')) {
        setAuthError(msg);
      }
    } finally {
      setAuthBusy(false);
    }
  }, []);

  const handleSignOut = useCallback(async () => {
    clearFirestoreCache();
    clearApiTokenCache();
    await signOut(auth);
  }, []);

  if (!authReady) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#06060b] text-sm text-[#9898b0]">
        Loading NOVA AI...
      </div>
    );
  }

  if (!user) {
    return (
      <OwnerGate
        mode="signin"
        loading={authBusy}
        error={authError}
        onSignIn={() => void handleSignIn()}
        onSignOut={() => void handleSignOut()}
      />
    );
  }

  if (!isAuthorizedOwner) {
    return (
      <OwnerGate
        mode="unauthorized"
        userEmail={user.email}
        onSignIn={() => void handleSignIn()}
        onSignOut={() => void handleSignOut()}
      />
    );
  }

  return <LiveAgent ownerId={user.uid} onSignOut={() => void handleSignOut()} />;
}

export default function App() {
  return (
    <ErrorBoundary>
      <NovaLiveShell />
      <OfflineIndicator />
    </ErrorBoundary>
  );
}
