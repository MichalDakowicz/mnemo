import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

const KEY = 'mnemo:return-to';

/** Google sign-in redirects to `/`, which would drop a `/link?code=` the user arrived with: keep it for the way back. */
export function rememberReturnTo() {
  try {
    const { pathname, search } = window.location;
    if (pathname === '/link') sessionStorage.setItem(KEY, pathname + search);
  } catch {
    // storage blocked: they land on the library and can reopen the link
  }
}

/** Mounted once the user is signed in: picks the remembered `/link` URL back up. */
export function ReturnTo() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  useEffect(() => {
    if (pathname !== '/') return;
    try {
      const to = sessionStorage.getItem(KEY);
      if (!to) return;
      sessionStorage.removeItem(KEY);
      navigate(to, { replace: true });
    } catch {
      // storage blocked
    }
  }, [pathname, navigate]);
  return null;
}
