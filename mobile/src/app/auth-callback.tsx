import { Redirect, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';

import { takeOAuthLinkCode } from '@/features/auth/authActions';

/** Restore the link only for the matching successful OAuth callback. */
export default function AuthCallback() {
  const { attempt } = useLocalSearchParams<{ attempt?: string }>();
  const [destination, setDestination] = useState<{ attempt?: string; href: string } | null>(null);
  const result = useRef<{ attempt?: string; code: Promise<string | null> } | null>(null);
  useEffect(() => {
    let active = true;
    if (!result.current || result.current.attempt !== attempt) {
      result.current = { attempt, code: takeOAuthLinkCode(attempt) };
    }
    void result.current.code.then((code) => {
      if (active) setDestination({ attempt, href: code ? `/link?code=${encodeURIComponent(code)}` : '/' });
    });
    return () => { active = false; };
  }, [attempt]);
  return destination && destination.attempt === attempt ? <Redirect href={destination.href} /> : null;
}
