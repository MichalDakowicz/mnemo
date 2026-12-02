import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { decodeLinkReturn, encodeLinkReturn, normalizeLinkCode } from '@/lib/appLink';

const KEY = 'mnemo:link-code';

/**
 * Google sign-in leaves the page and returns to `/`, which would drop the code. Only a validated code from
 * `/link?code=` is kept, for this attempt; any other sign-in clears it.
 */
export function rememberLinkCode() {
  try {
    const { pathname, search } = window.location;
    const code = pathname === '/link' ? normalizeLinkCode(new URLSearchParams(search).get('code')) : null;
    if (code) sessionStorage.setItem(KEY, encodeLinkReturn(code, Date.now()));
    else sessionStorage.removeItem(KEY);
  } catch {
    // storage blocked: they land on the library and can reopen the link
  }
}

export function forgetLinkCode() {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // storage blocked
  }
}

/** Mounted once the user is signed in: picks the remembered code back up and opens /link with it. */
export function ReturnTo() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  useEffect(() => {
    if (pathname !== '/') return;
    try {
      const code = decodeLinkReturn(sessionStorage.getItem(KEY), Date.now());
      sessionStorage.removeItem(KEY);
      if (code) navigate(`/link?code=${encodeURIComponent(code)}`, { replace: true });
    } catch {
      // storage blocked
    }
  }, [pathname, navigate]);
  return null;
}
