import * as Linking from 'expo-linking';
import * as WebBrowser from 'expo-web-browser';

import { supabase } from '@/lib/supabase';

import { forgetLinkCode, rememberLinkCode } from './linkReturn';

WebBrowser.maybeCompleteAuthSession();

/**
 * Google OAuth against Mnemo's Supabase project, in the system browser. Returns to
 * `mnemo://auth-callback` (add it to Supabase's redirect allowlist) with a PKCE code.
 */
export async function signInWithGoogle() {
  await rememberLinkCode();
  const redirectTo = Linking.createURL('auth-callback');
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo, skipBrowserRedirect: true },
  });
  if (error) throw error;
  const result = await WebBrowser.openAuthSessionAsync(data.url, redirectTo);
  if (result.type !== 'success') return;
  const code = new URL(result.url).searchParams.get('code');
  if (!code) throw new Error('Google sign-in did not return a code');
  const { error: exchangeError } = await supabase.auth.exchangeCodeForSession(code);
  if (exchangeError) throw exchangeError;
}

export async function signInWithEmail(email: string, password: string) {
  await forgetLinkCode(); // email sign-in stays on the same screen; nothing to carry over
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
}

/** Ends this device's session only; other devices stay signed in. */
export async function signOut() {
  const { error } = await supabase.auth.signOut({ scope: 'local' });
  if (error) throw error;
}
