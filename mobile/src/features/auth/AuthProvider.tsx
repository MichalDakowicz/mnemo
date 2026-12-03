import type { Session, User } from '@supabase/supabase-js';
import { createContext, useContext, useEffect, useState } from 'react';

import { supabase } from '@/lib/supabase';
import { clearUnsavedEdits } from '@/lib/unsavedEdits';

import { clearOAuthError, clearPendingAuth } from './authActions';

type AuthContextValue = {
  session: Session | null;
  user: User | null;
  loading: boolean;
};

const AuthContext = createContext<AuthContextValue>({
  session: null,
  user: null,
  loading: true,
});

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // Unsaved title edits are the signed-in user's: drop them on sign-out or a change of user.
    let userId: string | null = null;
    const track = (next: Session | null) => {
      const id = next?.user.id ?? null;
      if (id !== userId && userId !== null) clearUnsavedEdits();
      userId = id;
    };
    supabase.auth.getSession().then(({ data }) => {
      if (data.session) clearOAuthError();
      track(data.session);
      setSession(data.session);
      setLoading(false);
    });

    const { data: subscription } = supabase.auth.onAuthStateChange((event, nextSession) => {
      if (nextSession) clearOAuthError();
      if (event === 'SIGNED_OUT') {
        clearUnsavedEdits();
        void clearPendingAuth().catch(() => {});
      }
      track(nextSession);
      setSession(nextSession);
      setLoading(false);
    });

    return () => {
      subscription.subscription.unsubscribe();
    };
  }, []);

  return (
    <AuthContext.Provider value={{ session, user: session?.user ?? null, loading }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
