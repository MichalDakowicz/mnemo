// Edits whose save failed, by title, so leaving the page and coming back (or the write that
// failed after the page closed) does not lose them: the page reopens with them and retries.
// A save that may have landed goes with them, so the reopened page replays it first under the
// same id (a lost answer is not applied twice). Cleared on sign-out and on a change of user.
// shortcut: lives as long as the tab/app process, not across reloads; persist it if that bites.

import type { EditForm } from '@/lib/editForm';
import { isStaleAttempt, type SaveAttempt } from '@/lib/serialSave';

export type UnsavedEdit = { form: EditForm; base: EditForm; attempt: SaveAttempt<EditForm> | null };

export const unsavedEdits = new Map<string, UnsavedEdit>();

/**
 * The draft to reopen title `id` with. One whose pending save is too old to replay (the server
 * has forgotten its id) is discarded with its edit: the page shows the row as it is now.
 */
export function takeDraft(id: string, nowMs = Date.now()): UnsavedEdit | undefined {
  const draft = unsavedEdits.get(id);
  if (draft?.attempt && isStaleAttempt(draft.attempt, nowMs)) {
    unsavedEdits.delete(id);
    return undefined;
  }
  return draft;
}

export function clearUnsavedEdits() {
  unsavedEdits.clear();
}
