import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fromMovie } from './editForm';
import { clearUnsavedEdits, keepDraft, noteSignedInUser, sameEdit, unsavedEdits, unsavedEpoch } from './unsavedEdits';
import type { Movie } from '@/types/movie';

const form = fromMovie({ id: 'm1', title: 'X', type: 'movie', ratings: {}, watchDates: [], episodesWatched: {}, episodeWatchDates: {} } as unknown as Movie);
const draft = { form, base: form, attempt: null };

beforeEach(() => noteSignedInUser('a'));
afterEach(clearUnsavedEdits);

describe('keepDraft', () => {
  it('keeps a draft while signed in', () => {
    keepDraft('m1', draft, unsavedEpoch());
    expect(unsavedEdits.get('m1')).toEqual(draft);
  });

  it('a write started before a clear does not put its draft back', () => {
    const since = unsavedEpoch();
    clearUnsavedEdits();
    keepDraft('m1', draft, since);
    expect(unsavedEdits.has('m1')).toBe(false);
  });

  it("a page's last flush after sign-out keeps nothing", () => {
    noteSignedInUser(null);
    keepDraft('m1', draft, unsavedEpoch());
    expect(unsavedEdits.has('m1')).toBe(false);
  });
});

describe('noteSignedInUser', () => {
  it('another user signing in clears, even after a sign-out in between; the same user does not', () => {
    unsavedEdits.set('m1', draft);
    noteSignedInUser(null);
    noteSignedInUser('a');
    expect(unsavedEdits.has('m1')).toBe(true);
    noteSignedInUser('b');
    expect(unsavedEdits.has('m1')).toBe(false);
  });
});

describe('sameEdit', () => {
  it('compares forms by content', () => {
    expect(sameEdit(form, { ...form })).toBe(true);
    expect(sameEdit(form, { ...form, notes: 'x' })).toBe(false);
  });
});
