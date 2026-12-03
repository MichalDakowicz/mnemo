import { afterEach, describe, expect, it } from 'vitest';

import { fromMovie } from './editForm';
import { clearUnsavedEdits, takeDraft, unsavedEdits } from './unsavedEdits';
import type { Movie } from '@/types/movie';

const form = fromMovie({ id: 'm1', title: 'X', type: 'movie', ratings: {}, watchDates: [], episodesWatched: {}, episodeWatchDates: {} } as unknown as Movie);
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const attempt = (now: string) => ({ key: 'm1', form, base: form, id: 'a', now });

afterEach(clearUnsavedEdits);

describe('takeDraft', () => {
  it('reopens with a draft and its recent pending save', () => {
    unsavedEdits.set('m1', { form, base: form, attempt: attempt('2026-12-03T00:00:00.000Z') });
    expect(takeDraft('m1', NOW)?.attempt?.id).toBe('a');
  });

  it('discards a draft whose pending save is older than the server remembers ids', () => {
    unsavedEdits.set('m1', { form, base: form, attempt: attempt('2026-12-02T12:00:00.000Z') });
    expect(takeDraft('m1', NOW)).toBeUndefined();
    expect(unsavedEdits.has('m1')).toBe(false);
  });

  it('keeps a plain draft with no pending save, and sign-out clears everything', () => {
    unsavedEdits.set('m1', { form, base: form, attempt: null });
    expect(takeDraft('m1', NOW)).toBeDefined();
    clearUnsavedEdits();
    expect(takeDraft('m1', NOW)).toBeUndefined();
  });
});
