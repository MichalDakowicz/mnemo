import * as Linking from 'expo-linking';
import { useEffect, useState } from 'react';

import { parseAuthCallbackUrl } from '@/lib/deepLink';

import { exchangeOAuthCode, isGoogleSignInPending, rememberOAuthError } from './authActions';
import { forgetLinkCode } from './linkReturn';

/**
 * Handles OAuth returns before the signed-out gate, including Android process restarts.
 * Busy (the app stays blank) only while the URL that cold-started the app is handled; a
 * warm callback is handled with the screens mounted. The exchange times out (15 s).
 */
export function useOAuthCallback() {
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    let active = true;
    const handle = async (url: string | null, cold: boolean) => {
      const callback = parseAuthCallbackUrl(url);
      if (!callback) return;
      // Any app can open mnemo://auth-callback: only a sign-in this app started counts, apart
      // from the URL that cold-started it (Android can restart the app mid sign-in).
      if (!cold && !isGoogleSignInPending()) return;
      if (callback.code) {
        const result = await exchangeOAuthCode(callback.code);
        if (!result.ok) rememberOAuthError(result.error.message);
      } else {
        await forgetLinkCode();
      }
    };
    const sub = Linking.addEventListener('url', ({ url }) => void handle(url, false));
    void Linking.getInitialURL()
      .then((url) => handle(url ?? Linking.getLinkingURL(), true))
      .catch(() => {
        // A new sign-in remains available if the initial URL cannot be read.
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
      sub.remove();
    };
  }, []);

  return busy;
}
