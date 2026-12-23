import React, { createContext, useContext, useEffect, useState } from 'react';

// Backoff for retrying a failed anonymous sign-in (network blips, rate limits)
const SIGN_IN_RETRY_DELAYS_MS = [1_000, 3_000, 10_000, 30_000];
import { auth } from '../firebase/config';
import { signInAnonymously, onAuthStateChanged } from 'firebase/auth';
import type { User } from 'firebase/auth';
import { identifyUser } from '../firebase/analytics';

interface AuthContextType {
  user: User | null;
  loading: boolean;
}

const AuthContext = createContext<AuthContextType>({ user: null, loading: true });

// eslint-disable-next-line react-refresh/only-export-components
export const useAuth = () => useContext(AuthContext);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;

    // Everyone plays as an anonymous user; onAuthStateChanged fires again once signed in
    const signIn = () => {
      signInAnonymously(auth).catch((error) => {
        console.error('Failed to sign in anonymously:', error);
        const delay = SIGN_IN_RETRY_DELAYS_MS[Math.min(attempts, SIGN_IN_RETRY_DELAYS_MS.length - 1)];
        attempts += 1;
        retryTimer = setTimeout(signIn, delay);
      });
    };

    const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
      if (!currentUser) {
        signIn();
        return;
      }

      if (retryTimer) clearTimeout(retryTimer);
      identifyUser(currentUser.uid);
      setUser(currentUser);
      setLoading(false);
      // The user document is created on demand by UserDocumentContext
    });

    return () => {
      unsubscribe();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading }}>
      {children}
    </AuthContext.Provider>
  );
};
