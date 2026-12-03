import { normalizeLinkCode } from './appLink';

// Parsed by hand: with a custom scheme, `mnemo://link?code=X` has `link` as the host and no path, while
// `mnemo:///link`, `https://host/link` and `exp://host/--/link` carry it in the path. All are the route `link`.
function parseParams(value: string) {
  const query = new Map<string, string>();
  for (const pair of value.split('&')) {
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
  return query;
}

function parse(url: string | null | undefined) {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^?#]*)(?:\?([^#]*))?(?:#(.*))?/i.exec(url ?? '');
  if (!m) return null;
  return { last: m[1].split('/').filter(Boolean).at(-1)?.toLowerCase(), query: parseParams(m[2] ?? ''), fragment: m[3] };
}

/** The validated code of a `…/link?code=XXXX-XXXX` URL, in any of the URL shapes above. */
export function linkCodeFromUrl(url: string | null | undefined): string | null {
  const p = parse(url);
  return p?.last === 'link' ? normalizeLinkCode(p.query.get('code')) : null;
}

export type AuthCallbackParams = { attempt: string | null; code: string | null; error: string | null };

/** Parses a `…/auth-callback` URL (hostname or path form); null for any other URL. */
export function parseAuthCallbackUrl(url: string | null | undefined): AuthCallbackParams | null {
  const p = parse(url);
  if (p?.last !== 'auth-callback') return null;
  const attempt = p.query.get('attempt') || null;
  const code = p.query.get('code')?.trim() || null;
  const fragment = parseParams(p.fragment ?? '');
  const error = p.query.get('error_description')?.trim() || p.query.get('error')?.trim()
    || fragment.get('error_description')?.trim() || fragment.get('error')?.trim() || null;
  return { attempt, code, error };
}
