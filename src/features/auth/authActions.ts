import { supabase } from '@/lib/supabase';

import { forgetLinkCode, rememberLinkCode } from './ReturnTo';

/**
 * Google OAuth against Mnemo's Supabase project. The page redirects out and back;
 * supabase-js reads the code from the URL.
 */
export async function signInWithGoogle() {
  rememberLinkCode();
  const { error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: window.location.origin + '/' },
  });
  if (error) throw error;
}

export async function signInWithEmail(email: string, password: string) {
  forgetLinkCode(); // email sign-in keeps the URL; nothing to carry over
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
}

/** Ends this device's session only; other devices stay signed in. */
export async function signOut() {
  const { error } = await supabase.auth.signOut({ scope: 'local' });
  if (error) throw error;
}
