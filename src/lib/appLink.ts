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

/** Live formatting while typing: uppercase, drop junk, dash after four characters, at most eight. */
export function formatLinkCodeInput(raw: string): string {
  const c = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  return c.length > 4 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

export type LinkErrorKind = 'invalid_code' | 'code_expired' | 'not_authenticated' | 'network' | 'unknown';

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
  if (/fetch|network|timeout|offline/i.test(msg)) return 'network';
  return 'unknown';
}

export const LINK_ERROR_COPY: Record<LinkErrorKind, string> = {
  invalid_code: 'That code is not valid, or it has already been used. Check it in Matro and try again.',
  code_expired: 'That code has expired. Start the link again in Matro to get a new one.',
  not_authenticated: 'You are signed out. Sign in to Mnemo, then approve again.',
  network: 'Could not reach Mnemo. Check your connection and try again.',
  unknown: 'Something went wrong. Try again in a moment.',
};

// server_url comes from whoever called link_start (anonymous), so only http(s) is ever opened.
function httpBase(serverUrl: string | null | undefined): string | null {
  const s = (serverUrl ?? '').trim();
  if (!/^https?:\/\/[^\s/]+/i.test(s)) return null;
  return s.replace(/\/+$/, '');
}

/** Matro web: `{server_url}/#/title/movie/603`. Null when the link has no usable server. */
export function matroWebUrl(serverUrl: string | null | undefined, type: 'movie' | 'tv', tmdbId: number): string | null {
  const base = httpBase(serverUrl);
  return base ? `${base}/#/title/${type}/${tmdbId}` : null;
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
    .filter((l) => l.app === 'matro' && !l.revokedAt && holding.has(l.id) && httpBase(l.serverUrl))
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
  const app = l.app === 'matro' ? 'Matro' : l.app === 'mcp' ? 'MCP' : l.app;
  const host = l.serverUrl ? l.serverUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '') : '';
  return [app, l.label, host].filter((p, i, a) => p && a.indexOf(p) === i).join(' · ');
}

/** 'Linked 2 Dec 2026 · Last used 5 Dec 2026' */
export function linkDates(l: AppLink): string {
  const made = day(l.createdAt);
  const used = day(l.lastUsedAt);
  return [made ? `Linked ${made}` : null, used ? `Last used ${used}` : 'Not used yet'].filter(Boolean).join(' · ');
}
