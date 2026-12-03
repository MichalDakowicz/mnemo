import { LINK_ATTEMPT_PARAM } from '@/lib/appLink';
import { supabase } from '@/lib/supabase';

import { forgetLinkCode, rememberLinkCode } from './ReturnTo';

/**
 * Google OAuth against Mnemo's Supabase project. The page redirects out and back;
 * supabase-js reads the code from the URL.
 */
export async function signInWithGoogle() {
  const attempt = rememberLinkCode();
  const redirectTo = attempt
    ? `${window.location.origin}/?${LINK_ATTEMPT_PARAM}=${encodeURIComponent(attempt)}`
    : `${window.location.origin}/`;
  const { error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo },
  });
  if (error) {
    forgetLinkCode();
    throw error;
  }
}

export async function signInWithEmail(email: string, password: string) {
  forgetLinkCode(); // email sign-in keeps the URL; nothing to carry over
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
}

/** Ends this device's session only; other devices stay signed in. */
export async function signOut() {
  forgetLinkCode();
  const { error } = await supabase.auth.signOut({ scope: 'local' });
  if (error) throw error;
}
