import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import {
  LINK_ATTEMPT_PARAM,
  decodeLinkReturn,
  encodeLinkReturn,
  normalizeLinkCode,
  oauthAttemptFromLocation,
} from '@/lib/appLink';

const KEY = 'mnemo:link-code';

function makeAttempt(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

// Captured once at load, before supabase-js exchanges the PKCE code and strips `code` from the URL.
let pendingAttempt: string | null =
  typeof window !== 'undefined' ? oauthAttemptFromLocation(window.location.pathname, window.location.search) : null;

/**
 * Google sign-in leaves the page and returns to `/`, which would drop the code. Only a validated code from
 * `/link?code=` is kept, bound to a one-time attempt nonce; any other sign-in clears it.
 */
export function rememberLinkCode(): string | null {
  try {
    const { pathname, search } = window.location;
    const code = pathname === '/link' ? normalizeLinkCode(new URLSearchParams(search).get('code')) : null;
    if (!code) {
      sessionStorage.removeItem(KEY);
      return null;
    }
    const attempt = makeAttempt();
    sessionStorage.setItem(KEY, encodeLinkReturn(code, Date.now(), attempt));
    return attempt;
  } catch {
    // storage blocked: they land on the library and can reopen the link
    return null;
  }
}

export function forgetLinkCode() {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // storage blocked
  }
}

/**
 * Mounted once the user is signed in: restores the remembered code only right after the matching OAuth
 * return (attempt nonce + `code` param in the landing URL), never on a later signed-in visit to `/`.
 */
export function ReturnTo() {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const redirected = useRef(false);
  useEffect(() => {
    if (pathname !== '/' || redirected.current) return;
    const attempt = pendingAttempt;
    pendingAttempt = null;
    try {
      const raw = sessionStorage.getItem(KEY);
      sessionStorage.removeItem(KEY);
      const codeConsumed = !new URLSearchParams(window.location.search).has('code');
      const code = attempt && codeConsumed ? decodeLinkReturn(raw, Date.now(), attempt) : null;
      if (code) {
        redirected.current = true;
        navigate(`/link?code=${encodeURIComponent(code)}`, { replace: true });
        return;
      }
    } catch {
      // storage blocked
    }
    const next = new URLSearchParams(search);
    if (next.has(LINK_ATTEMPT_PARAM)) {
      next.delete(LINK_ATTEMPT_PARAM);
      const qs = next.toString();
      navigate(qs ? `/?${qs}` : '/', { replace: true });
    }
  }, [pathname, search, navigate]);
  return null;
}
