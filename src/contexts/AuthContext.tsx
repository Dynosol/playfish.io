import React, { createContext, useContext, useEffect, useState } from 'react';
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
    return onAuthStateChanged(auth, (currentUser) => {
      if (!currentUser) {
        // Everyone plays as an anonymous user; this fires again once signed in
        signInAnonymously(auth).catch((error) => {
          console.error('Failed to sign in anonymously:', error);
          setLoading(false);
        });
        return;
      }

      identifyUser(currentUser.uid);
      setUser(currentUser);
      setLoading(false);
      // The user document is created on demand by UserDocumentContext
    });
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading }}>
      {children}
    </AuthContext.Provider>
  );
};
