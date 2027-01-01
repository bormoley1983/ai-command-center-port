/**
 * D6c bridge between the Board (which owns drafts, selection and the
 * focused run) and the SignedInShell session actions. The Board registers
 * live handlers; the shell reads them when the user signs out, closes a
 * tab, or stops a task — so draft protection and Stop task use real
 * board state instead of shell-local placeholders.
 */
export interface BoardLifecycle {
  /** Persist the most recent server draft, if any; best effort. */
  /** Persist local drafts; resolves false when any draft failed
   *  (conflict or transient error) so navigation can be blocked
   *  instead of discarding the only local copy. */
  persistDraft: () => Promise<boolean>;
  /** True when the board holds unsaved draft input. */
  hasUnsavedInput: () => boolean;
  /** The run the operator is currently looking at, if any. */
  selectedRun: () => Promise<{ id: number; stateVersion: number } | null>;
}

export function draftHasUnsavedText(draft: {
  newGoal: string;
  answers: Record<string, string>;
}): boolean {
  return (
    draft.newGoal.trim() !== '' ||
    Object.values(draft.answers).some((answer) => answer.trim() !== '')
  );
}

let current: BoardLifecycle | null = null;

export function registerBoardLifecycle(lifecycle: BoardLifecycle): () => void {
  current = lifecycle;
  return () => {
    if (current === lifecycle) {
      current = null;
    }
  };
}

export function getBoardLifecycle(): BoardLifecycle | null {
  return current;
}
