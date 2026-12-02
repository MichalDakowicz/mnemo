import { normalizeLinkCode } from './appLink';

// Parsed by hand: with a custom scheme, `mnemo://link?code=X` has `link` as the host and no path, while
// `mnemo:///link`, `https://host/link` and `exp://host/--/link` carry it in the path. All are the route `link`.
function parse(url: string | null | undefined): { last: string | null; query: Map<string, string> } | null {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^?#]*)(?:\?([^#]*))?/i.exec(url ?? '');
  if (!m) return null;
  const segments = m[1].split('/').filter(Boolean);
  const query = new Map<string, string>();
  for (const pair of (m[2] ?? '').split('&')) {
    if (!pair) continue;
    const [k, v = ''] = pair.split('=');
    try {
      if (!query.has(k)) query.set(decodeURIComponent(k), decodeURIComponent(v.replace(/\+/g, ' ')));
    } catch {
      // malformed escape: ignore the pair
    }
  }
  return { last: segments.length ? segments[segments.length - 1] : null, query };
}

/** The validated code of a `…/link?code=XXXX-XXXX` URL, in any of the URL shapes above. */
export function linkCodeFromUrl(url: string | null | undefined): string | null {
  const p = parse(url);
  return p?.last === 'link' ? normalizeLinkCode(p.query.get('code')) : null;
}

/** The OAuth code of a `…/auth-callback?code=…` URL (what Google sign-in returns to). */
export function oauthCodeFromUrl(url: string | null | undefined): string | null {
  const p = parse(url);
  return p?.last === 'auth-callback' ? p.query.get('code') || null : null;
}
