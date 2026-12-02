import { describe, expect, it } from 'vitest';

import {
  formatLinkCodeInput,
  linkDates,
  linkErrorKind,
  linkTitle,
  matroAppUrl,
  matroWebUrl,
  normalizeLinkCode,
  pickMatroLink,
  type AppLink,
} from './appLink';

const link = (over: Partial<AppLink>): AppLink => ({
  id: 'a',
  app: 'matro',
  label: null,
  serverUrl: 'https://matro.example.com',
  createdAt: '2026-12-01T10:00:00.000Z',
  lastUsedAt: null,
  revokedAt: null,
  ...over,
});

describe('normalizeLinkCode', () => {
  it('accepts any case, dash or space', () => {
    expect(normalizeLinkCode('abcd-2345')).toBe('ABCD-2345');
    expect(normalizeLinkCode(' ABCD 2345 ')).toBe('ABCD-2345');
    expect(normalizeLinkCode('ABCD2345')).toBe('ABCD-2345');
  });
  it('rejects wrong length and ambiguous characters', () => {
    expect(normalizeLinkCode('ABCD-234')).toBeNull();
    expect(normalizeLinkCode('ABCD-23456')).toBeNull();
    expect(normalizeLinkCode('ABCD-0O1I')).toBeNull();
    expect(normalizeLinkCode(null)).toBeNull();
    expect(normalizeLinkCode('')).toBeNull();
  });
});

describe('formatLinkCodeInput', () => {
  it('uppercases, inserts the dash and caps at eight', () => {
    expect(formatLinkCodeInput('ab')).toBe('AB');
    expect(formatLinkCodeInput('abcde')).toBe('ABCD-E');
    expect(formatLinkCodeInput('abcd-2345-xyz')).toBe('ABCD-2345');
    expect(formatLinkCodeInput('a b!c')).toBe('ABC');
  });
});

describe('linkErrorKind', () => {
  it('maps the raised errors', () => {
    expect(linkErrorKind({ message: 'invalid_code' })).toBe('invalid_code');
    expect(linkErrorKind(new Error('code_expired'))).toBe('code_expired');
    expect(linkErrorKind({ message: 'not_authenticated' })).toBe('not_authenticated');
    expect(linkErrorKind(new TypeError('Failed to fetch'))).toBe('network');
    expect(linkErrorKind({ message: 'boom' })).toBe('unknown');
  });
});

describe('Matro URLs', () => {
  it('builds web and app links', () => {
    expect(matroWebUrl('https://matro.example.com/', 'movie', 603)).toBe('https://matro.example.com/#/title/movie/603');
    expect(matroAppUrl('tv', 1399)).toBe('matro://title/tv/1399');
  });
  it('refuses non-http servers', () => {
    expect(matroWebUrl('javascript:alert(1)', 'movie', 1)).toBeNull();
    expect(matroWebUrl('', 'movie', 1)).toBeNull();
    expect(matroWebUrl(null, 'movie', 1)).toBeNull();
  });
});

describe('pickMatroLink', () => {
  const lib = (linkId: string, tmdbId = 603, type: 'movie' | 'tv' = 'movie') => ({ linkId, tmdbId, type });
  it('needs a live matro link that holds the title', () => {
    expect(pickMatroLink([link({ id: 'a' })], [], 603, 'movie')).toBeNull();
    expect(pickMatroLink([link({ id: 'a' })], [lib('a', 604)], 603, 'movie')).toBeNull();
    expect(pickMatroLink([link({ id: 'a' })], [lib('a', 603, 'tv')], 603, 'movie')).toBeNull();
    expect(pickMatroLink([link({ id: 'a', revokedAt: '2026-12-02T00:00:00Z' })], [lib('a')], 603, 'movie')).toBeNull();
    expect(pickMatroLink([link({ id: 'a', app: 'mcp' })], [lib('a')], 603, 'movie')).toBeNull();
    expect(pickMatroLink([link({ id: 'a', serverUrl: null })], [lib('a')], 603, 'movie')).toBeNull();
    expect(pickMatroLink([link({ id: 'a' })], [lib('a')], 603, 'movie')?.id).toBe('a');
  });
  it('prefers the most recently used', () => {
    const links = [
      link({ id: 'a', lastUsedAt: '2026-12-02T08:00:00Z' }),
      link({ id: 'b', lastUsedAt: '2026-12-03T08:00:00Z' }),
      link({ id: 'c', createdAt: '2026-12-10T00:00:00Z' }),
    ];
    expect(pickMatroLink(links, [lib('a'), lib('b')], 603, 'movie')?.id).toBe('b');
    expect(pickMatroLink(links, [lib('a'), lib('b'), lib('c')], 603, 'movie')?.id).toBe('c');
  });
});

describe('labels', () => {
  it('titles a link by app, label and host without repeats', () => {
    expect(linkTitle(link({ label: 'Living room', serverUrl: 'https://matro.example.com/' }))).toBe('Matro · Living room · matro.example.com');
    expect(linkTitle(link({ label: 'Matro', serverUrl: null }))).toBe('Matro');
  });
  it('words the dates', () => {
    expect(linkDates(link({}))).toBe('Linked 1 Dec 2026 · Not used yet');
    expect(linkDates(link({ lastUsedAt: '2026-12-05T12:00:00Z' }))).toBe('Linked 1 Dec 2026 · Last used 5 Dec 2026');
  });
});
