// Edits whose save failed, by title, so leaving the page and coming back (or the write that
// failed after the page closed) does not lose them: the page reopens with them and retries.
// A save that may have landed goes with them, so the reopened page replays it first under the
// same id (a lost answer is not applied twice). Cleared on sign-out and on a change of user.
// shortcut: lives as long as the tab/app process, not across reloads; persist it if that bites.

import type { EditForm } from '@/lib/editForm';
import { isStaleAttempt, type SaveAttempt } from '@/lib/serialSave';

/** `held`: not retried on reopen by itself (its earlier save expired); the user picks Retry or Discard. */
export type UnsavedEdit = { form: EditForm; base: EditForm; attempt: SaveAttempt<EditForm> | null; held?: boolean };

export const unsavedEdits = new Map<string, UnsavedEdit>();

let epoch = 0;
let signedInUser: string | null = null;

/** Bumped by every clear: a write that started before it must not put its draft back. */
export const unsavedEpoch = () => epoch;

/** Keeps a failed edit for a reopen, unless the drafts were cleared since `since` (sign-out). */
export function keepDraft(id: string, edit: UnsavedEdit, since: number) {
  if (epoch === since) unsavedEdits.set(id, edit);
}

export const sameEdit = (a: EditForm, b: EditForm) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * The draft to reopen title `id` with. A pending save too old to replay (the server has
 * forgotten its id) is dropped, never the edits made after it: those stay, held for the user
 * to retry or discard. `expired` says an old save was dropped either way.
 */
export function takeDraft(id: string, nowMs = Date.now()): { draft?: UnsavedEdit; expired: boolean } {
  const draft = unsavedEdits.get(id);
  if (!draft?.attempt || !isStaleAttempt(draft.attempt, nowMs)) return { draft, expired: false };
  if (sameEdit(draft.form, draft.attempt.form)) {
    unsavedEdits.delete(id);
    return { expired: true };
  }
  const kept: UnsavedEdit = { form: draft.form, base: draft.base, attempt: null, held: true };
  unsavedEdits.set(id, kept);
  return { draft: kept, expired: true };
}

export function clearUnsavedEdits() {
  unsavedEdits.clear();
  epoch += 1;
}

/** Drafts belong to the user who made them: a different user signing in drops them. */
export function noteSignedInUser(id: string | null | undefined) {
  if (!id) return;
  if (signedInUser !== null && signedInUser !== id) clearUnsavedEdits();
  signedInUser = id;
}
