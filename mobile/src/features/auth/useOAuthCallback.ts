import * as Linking from 'expo-linking';
import { useEffect, useState } from 'react';

import { parseAuthCallbackUrl } from '@/lib/deepLink';

import { exchangeOAuthCode } from './authActions';
import { forgetLinkCode } from './linkReturn';

/** Handle OAuth before the signed-out gate, including Android process restarts. */
export function useOAuthCallback() {
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    let active = true;
    let pending = 0;
    let initialLoaded = false;
    const update = () => {
      if (active) setBusy(!initialLoaded || pending > 0);
    };
    const handle = async (url: string | null) => {
      const callback = parseAuthCallbackUrl(url);
      if (!callback) return;
      pending++;
      update();
      try {
        if (callback.code) await exchangeOAuthCode(callback.code);
        else await forgetLinkCode();
      } finally {
        pending--;
        update();
      }
    };
    const sub = Linking.addEventListener('url', ({ url }) => void handle(url));
    void Linking.getInitialURL().then(async (url) => {
      await handle(url ?? Linking.getLinkingURL());
    }).catch(() => {
      // A new sign-in remains available if the initial URL cannot be read.
    }).finally(() => {
      initialLoaded = true;
      update();
    });
    return () => {
      active = false;
      sub.remove();
    };
  }, []);

  return busy;
}
