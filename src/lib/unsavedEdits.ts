// Edits whose save failed, by title, so leaving the page and coming back (or the write that
// failed after the page closed) does not lose them: the page reopens with them and retries.
// A save that may have landed goes with them, so the reopened page replays it first under the
// same id (a lost answer is not applied twice). Cleared on sign-out and on a change of user.
// shortcut: lives as long as the tab/app process, not across reloads; persist it if that bites.

import type { EditForm } from '@/lib/editForm';
import type { SaveAttempt } from '@/lib/serialSave';

/** `held`: edits made after a save that expired; only Retry sends them (Discard drops them). */
export type UnsavedEdit = { form: EditForm; base: EditForm; attempt: SaveAttempt<EditForm> | null; held?: boolean };

export const unsavedEdits = new Map<string, UnsavedEdit>();

let epoch = 0;
let lastUser: string | null = null; // kept across a sign-out
let signedIn = false;

/** Bumped by every clear: a write that started before it must not put its draft back. */
export const unsavedEpoch = () => epoch;

/**
 * Keeps a failed edit for a reopen, unless the drafts were cleared since `since` (a sign-out
 * or another user) or nobody is signed in (a page's last flush after sign-out).
 */
export function keepDraft(id: string, edit: UnsavedEdit, since: number) {
  if (epoch === since && signedIn) unsavedEdits.set(id, edit);
}

export const sameEdit = (a: EditForm, b: EditForm) => a === b || JSON.stringify(a) === JSON.stringify(b);

export function clearUnsavedEdits() {
  unsavedEdits.clear();
  epoch += 1;
}

/** Who is signed in (null: nobody). Drafts are theirs: a different user signing in drops them. */
export function noteSignedInUser(id: string | null | undefined) {
  signedIn = !!id;
  if (!id) return;
  if (lastUser !== null && lastUser !== id) clearUnsavedEdits();
  lastUser = id;
}
