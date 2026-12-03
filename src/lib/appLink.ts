// Matro <-> Mnemo link (contract: ../MNEMO-LINK.md). Pure helpers; I/O lives in features/links.

export type AppLink = {
  id: string;
  app: string;
  label: string | null;
  serverUrl: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export type AppLinkRow = {
  id: string;
  app: string;
  label: string | null;
  server_url: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

export type LinkLibraryEntry = { linkId: string; tmdbId: number; type: 'movie' | 'tv' };

export function toAppLink(r: AppLinkRow): AppLink {
  return {
    id: r.id,
    app: r.app,
    label: r.label,
    serverUrl: r.server_url,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    revokedAt: r.revoked_at,
  };
}

// Same alphabet as private.app_link_code in the migration: no I, O, 0 or 1.
const CODE_CHARS = /^[A-HJ-NP-Z2-9]{8}$/;

/** 'abcd-2345', 'ABCD 2345' -> 'ABCD-2345'. Null when it cannot be a code. */
export function normalizeLinkCode(raw: string | null | undefined): string | null {
  const c = (raw ?? '').toUpperCase().replace(/[\s-]/g, '');
  return CODE_CHARS.test(c) ? `${c.slice(0, 4)}-${c.slice(4)}` : null;
}

/**
 * Live formatting while typing: uppercase, no spaces or dashes, dash after four characters. Anything that
 * cannot be a code is kept as typed (not shortened into a different code), so it shows as invalid.
 */
export function formatLinkCodeInput(raw: string): string {
  const c = raw.toUpperCase().replace(/[\s-]/g, '');
  return c.length > 4 && c.length <= 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

export type LinkErrorKind = 'invalid_code' | 'code_expired' | 'not_authenticated' | 'rate_limited' | 'network' | 'unknown';

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error && 'message' in error) return String((error as { message: unknown }).message);
  return String(error ?? '');
}

/** Maps what link_approve raised (or a failed request) to one of the states the page words. */
export function linkErrorKind(error: unknown): LinkErrorKind {
  const msg = messageOf(error);
  if (msg.includes('invalid_code')) return 'invalid_code';
  if (msg.includes('code_expired')) return 'code_expired';
  if (msg.includes('not_authenticated')) return 'not_authenticated';
  if (msg.includes('rate_limited')) return 'rate_limited';
  if (/fetch|network|timeout|offline/i.test(msg)) return 'network';
  return 'unknown';
}

export const LINK_ERROR_COPY: Record<LinkErrorKind, string> = {
  invalid_code: 'That code is not valid, or it has already been used. Check it in Matro and try again.',
  code_expired: 'That code has expired. Start the link again in Matro to get a new one.',
  not_authenticated: 'You are signed out. Sign in to Mnemo, then approve again.',
  rate_limited: 'Too many tries. Wait a few minutes, then check the code again.',
  network: 'Could not reach Mnemo. Check your connection and try again.',
  unknown: 'Something went wrong. Try again in a moment.',
};

export type ServerUrl = { /** `https://host[:port][/path]`, no credentials, query or fragment, no trailing slash. */ base: string; host: string };

/**
 * server_url comes from whoever called link_start (anonymous), so it is parsed, never string-matched:
 * http(s) only, a real host, no credentials. Everything shown or opened is built from the parse.
 */
export function parseServerUrl(raw: string | null | undefined): ServerUrl | null {
  let u: URL;
  try {
    u = new URL((raw ?? '').trim());
  } catch {
    return null;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname || u.username || u.password) return null;
  return { base: `${u.origin}${u.pathname.replace(/\/+$/, '')}`, host: u.host };
}

/** Matro web: `{server_url}/#/title/movie/603`. Null when the link has no usable server. */
export function matroWebUrl(serverUrl: string | null | undefined, type: 'movie' | 'tv', tmdbId: number): string | null {
  const s = parseServerUrl(serverUrl);
  return s ? `${s.base}/#/title/${type}/${tmdbId}` : null;
}

/** Matro on Android. */
export function matroAppUrl(type: 'movie' | 'tv', tmdbId: number): string {
  return `matro://title/${type}/${tmdbId}`;
}

/** The Matro link to open for a title: live, with a server, that holds the title; most recently used wins. */
export function pickMatroLink(links: AppLink[], library: LinkLibraryEntry[], tmdbId: number, type: 'movie' | 'tv'): AppLink | null {
  const holding = new Set(library.filter((e) => e.tmdbId === tmdbId && e.type === type).map((e) => e.linkId));
  const stamp = (l: AppLink) => Date.parse(l.lastUsedAt ?? l.createdAt) || 0;
  const live = links
    .filter((l) => l.app === 'matro' && !l.revokedAt && holding.has(l.id) && parseServerUrl(l.serverUrl))
    .sort((a, b) => stamp(b) - stamp(a));
  return live[0] ?? null;
}

const DATE = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
function day(iso: string | null): string | null {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? null : DATE.format(t);
}

/** 'Matro · Living room · matro.example.com' */
export function linkTitle(l: AppLink): string {
  const app = appName(l.app);
  const host = parseServerUrl(l.serverUrl)?.host ?? '';
  return [app, l.label, host].filter((p, i, a) => p && a.indexOf(p) === i).join(' · ');
}

/** 'Linked 2 Dec 2026 · Last used 5 Dec 2026' */
export function linkDates(l: AppLink): string {
  const made = day(l.createdAt);
  const used = day(l.lastUsedAt);
  return [made ? `Linked ${made}` : null, used ? `Last used ${used}` : 'Not used yet'].filter(Boolean).join(' · ');
}

export type LinkPreview = { app: string; label: string | null; serverUrl: string | null; scopes: string[]; expiresAt: string | null };

export function toLinkPreview(r: { app: string; label?: string | null; server_url?: string | null; scopes?: string[] | null; expires_at?: string | null }): LinkPreview {
  return { app: r.app, label: r.label ?? null, serverUrl: r.server_url ?? null, scopes: r.scopes ?? [], expiresAt: r.expires_at ?? null };
}

export function appName(app: string): string {
  return app === 'matro' ? 'Matro' : app === 'mcp' ? 'MCP' : app;
}

const SCOPE_WORDS: Record<string, string> = {
  read: 'Read your ratings and watchlist',
  write: 'Add ratings and watches to your titles',
};

/** What the scopes allow, in plain words. Unknown scopes are shown as-is rather than hidden. */
export function scopeWords(scopes: string[]): string[] {
  return scopes.map((s) => SCOPE_WORDS[s] ?? `Scope: ${s}`);
}

// A code survives a Google sign-in (the page or app is left and re-entered) for this attempt only.
const RETURN_TTL_MS = 15 * 60 * 1000;

export const LINK_ATTEMPT_PARAM = 'link_attempt';

export function encodeLinkReturn(code: string, now: number, attempt?: string): string {
  return JSON.stringify(attempt ? { code, at: now, attempt } : { code, at: now });
}

/** The remembered code, if it is well formed, fresh, and matches the attempt (when bound); null otherwise. */
export function decodeLinkReturn(raw: string | null | undefined, now: number, attempt?: string | null): string | null {
  try {
    const v = JSON.parse(raw ?? '') as { code?: unknown; at?: unknown; attempt?: unknown };
    if (typeof v.code !== 'string' || typeof v.at !== 'number' || now - v.at > RETURN_TTL_MS || v.at > now + 1000) return null;
    if (v.attempt !== undefined || attempt !== undefined) {
      if (typeof v.attempt !== 'string' || !v.attempt || v.attempt !== attempt) return null;
    }
    return normalizeLinkCode(v.code);
  } catch {
    return null;
  }
}

/**
 * On web, Google OAuth returns to `/?link_attempt=<nonce>&code=<pkce>`. Returns the nonce only when both
 * the attempt nonce and the OAuth `code` param are present on `/`.
 */
export function oauthAttemptFromLocation(pathname: string, search: string): string | null {
  if (pathname !== '/') return null;
  const params = new URLSearchParams(search);
  const code = params.get('code')?.trim();
  const attempt = params.get(LINK_ATTEMPT_PARAM)?.trim();
  return code && attempt ? attempt : null;
}
