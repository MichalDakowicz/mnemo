import { Redirect } from 'expo-router';
import { useEffect, useState } from 'react';

import { takeLinkCode } from '@/features/auth/linkReturn';

// Google sign-in returns to mnemo://auth-callback. The PKCE code is exchanged in features/auth/authActions
// once the browser session closes; the router only has to land somewhere real instead of "unmatched route".
// If the sign-in began from a Matro link, land back on it with the same (validated) code.
export default function AuthCallback() {
  const [to, setTo] = useState<string | null>(null);
  useEffect(() => {
    void takeLinkCode().then((code) => setTo(code ? `/link?code=${encodeURIComponent(code)}` : '/'));
  }, []);
  return to ? <Redirect href={to} /> : null;
}
