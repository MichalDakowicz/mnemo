import { Redirect } from 'expo-router';
import { useEffect, useRef, useState } from 'react';

import { consumeOAuthSuccess, waitForOAuthExchange } from '@/features/auth/authActions';
import { forgetLinkCode, takeLinkCode } from '@/features/auth/linkReturn';

/** Only an exchange that succeeded in this process can restore the saved link. */
export default function AuthCallback() {
  const [to, setTo] = useState<string | null>(null);
  const result = useRef<Promise<string | null> | null>(null);
  useEffect(() => {
    let active = true;
    result.current ??= (async () => {
      await waitForOAuthExchange();
      const code = consumeOAuthSuccess() ? await takeLinkCode() : (await forgetLinkCode(), null);
      return code;
    })();
    void result.current.then((code) => {
      if (active) setTo(code ? `/link?code=${encodeURIComponent(code)}` : '/');
    });
    return () => { active = false; };
  }, []);
  return to ? <Redirect href={to} /> : null;
}
