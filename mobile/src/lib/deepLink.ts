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
    const eq = pair.indexOf('=');
    const rawK = eq < 0 ? pair : pair.slice(0, eq);
    const rawV = eq < 0 ? '' : pair.slice(eq + 1);
    try {
      const k = decodeURIComponent(rawK);
      if (!query.has(k)) query.set(k, decodeURIComponent(rawV.replace(/\+/g, ' ')));
    } catch {
      // malformed escape: ignore the pair
    }
  }
  return { last: segments.length ? segments[segments.length - 1].toLowerCase() : null, query };
}

/** The validated code of a `…/link?code=XXXX-XXXX` URL, in any of the URL shapes above. */
export function linkCodeFromUrl(url: string | null | undefined): string | null {
  const p = parse(url);
  return p?.last === 'link' ? normalizeLinkCode(p.query.get('code')) : null;
}

export type AuthCallbackParams = { code: string | null; error: string | null };

/** Parses a `…/auth-callback` URL (hostname or path form); null for any other URL. */
export function parseAuthCallbackUrl(url: string | null | undefined): AuthCallbackParams | null {
  const p = parse(url);
  if (p?.last !== 'auth-callback') return null;
  const code = p.query.get('code')?.trim() || null;
  const error = p.query.get('error_description')?.trim() || p.query.get('error')?.trim() || null;
  return { code, error };
}

/** The OAuth code of a `…/auth-callback?code=…` URL (what Google sign-in returns to). */
export function oauthCodeFromUrl(url: string | null | undefined): string | null {
  return parseAuthCallbackUrl(url)?.code ?? null;
}
