import { describe, expect, it } from 'vitest';

import { normalizeEpisodeWatchDates } from './episodes';
import { normalizeWatchDates } from './watchDates';

// The same cases as the parity check in supabase/tests/app_links.test.sql: the database keeps
// exactly the stamps Mnemo's readers keep. Change both together.
const CASES: [string, boolean][] = [
  ['2026-12-01T10:00:00.000Z', true],
  ['2026-12-01T10:00:00Z', true],
  ['2026-12-01T10:00:00+01:00', true],
  ['2026-12-01T10:00:00.123456+00:00', true],
  ['2026-12-01T10:00:00', true],
  ['2026-12-01 10:00:00+00', true],
  ['2026-12-01 10:00:00+00:00', true],
  ['2026-12-01', true],
  ['Tue, 01 Dec 2026 10:00:00 GMT', true],
  ['December 1, 2026', true],
  ['12/01/2026', true],
  ['2026', true],
  ['2026-02-30', true],
  ['now', false],
  ['today', false],
  ['epoch', false],
  ['infinity', false],
  ['', false],
  ['garbage', false],
  ['2026-13-45T10:00:00Z', false],
  ['1700000000000', false],
  ['2026-12-01T25:00:00Z', false],
];

describe('legacy stamp parity with the database', () => {
  it.each(CASES)('%j keep=%s', (stamp, keep) => {
    expect(normalizeWatchDates([stamp])).toHaveLength(keep ? 1 : 0);
    expect(Object.keys(normalizeEpisodeWatchDates({ s1e1: [stamp] }))).toHaveLength(keep ? 1 : 0);
  });
});
