import * as Linking from 'expo-linking';
import { useEffect, useState } from 'react';

import { handleOAuthCallback } from './authActions';

/**
 * Handles OAuth returns before the signed-out gate, including Android process restarts.
 * Busy (the app stays blank) only while the URL that cold-started the app is handled; a
 * warm callback is handled with the screens mounted. The exchange times out (15 s).
 */
export function useOAuthCallback() {
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    let active = true;
    const sub = Linking.addEventListener('url', ({ url }) => void handleOAuthCallback(url));
    void Linking.getInitialURL()
      .then((url) => handleOAuthCallback(url ?? Linking.getLinkingURL()))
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
