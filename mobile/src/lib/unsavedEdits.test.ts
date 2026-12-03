import { afterEach, describe, expect, it } from 'vitest';

import { fromMovie } from './editForm';
import { clearUnsavedEdits, keepDraft, noteSignedInUser, takeDraft, unsavedEdits, unsavedEpoch } from './unsavedEdits';
import type { Movie } from '@/types/movie';

const form = fromMovie({ id: 'm1', title: 'X', type: 'movie', ratings: {}, watchDates: [], episodesWatched: {}, episodeWatchDates: {} } as unknown as Movie);
const later = { ...form, notes: 'edited after' };
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const attempt = (now: string) => ({ key: 'm1', form, base: form, id: 'a', now });
const OLD = '2026-12-02T12:00:00.000Z';

afterEach(clearUnsavedEdits);

describe('takeDraft', () => {
  it('reopens with a draft and its recent pending save', () => {
    unsavedEdits.set('m1', { form, base: form, attempt: attempt('2026-12-03T00:00:00.000Z') });
    expect(takeDraft('m1', NOW)).toMatchObject({ expired: false, draft: { attempt: { id: 'a' } } });
  });

  it('drops an expired save with nothing after it, and says so', () => {
    unsavedEdits.set('m1', { form: { ...form }, base: form, attempt: attempt(OLD) });
    expect(takeDraft('m1', NOW)).toEqual({ expired: true });
    expect(unsavedEdits.has('m1')).toBe(false);
  });

  it('keeps edits made after an expired save, held, without the save', () => {
    unsavedEdits.set('m1', { form: later, base: form, attempt: attempt(OLD) });
    const { draft, expired } = takeDraft('m1', NOW);
    expect(expired).toBe(true);
    expect(draft).toEqual({ form: later, base: form, attempt: null, held: true });
    expect(unsavedEdits.get('m1')).toEqual(draft);
  });

  it('keeps a plain draft with no pending save', () => {
    unsavedEdits.set('m1', { form, base: form, attempt: null });
    expect(takeDraft('m1', NOW)).toMatchObject({ expired: false, draft: { form } });
  });
});

describe('sign-out and user change', () => {
  it('a write started before a clear does not put its draft back', () => {
    const since = unsavedEpoch();
    clearUnsavedEdits();
    keepDraft('m1', { form, base: form, attempt: null }, since);
    expect(unsavedEdits.has('m1')).toBe(false);
    keepDraft('m1', { form, base: form, attempt: null }, unsavedEpoch());
    expect(unsavedEdits.has('m1')).toBe(true);
  });

  it('another user signing in clears, even after a sign-out in between; the same user does not', () => {
    noteSignedInUser('a');
    unsavedEdits.set('m1', { form, base: form, attempt: null });
    noteSignedInUser(null);
    noteSignedInUser('a');
    expect(unsavedEdits.has('m1')).toBe(true);
    noteSignedInUser('b');
    expect(unsavedEdits.has('m1')).toBe(false);
  });
});
