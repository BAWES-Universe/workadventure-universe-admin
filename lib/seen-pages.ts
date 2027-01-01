/**
 * Proofs that this browser really opened shared pages, as lib/artifact-seen signed them. Sent back when a link no longer
 * opens, so a page its owner has since taken back can say so. Kept in the browser only, and forgotten on sign-out.
 */
const KEY = 'universe.seenPages';
/** The newest ones kept, as the game keeps them: an older page just answers "can't open". */
const KEPT = 200;

function read(): [string, string][] {
  try {
    const kept: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? '[]');
    if (!Array.isArray(kept)) return [];
    return kept.filter(
      (entry): entry is [string, string] => Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string',
    );
  } catch {
    return [];
  }
}

export function seenProofOf(artifactId: string): string | undefined {
  return read().find(([page]) => page === artifactId)?.[1];
}

export function rememberSeenPage(artifactId: string, proof: string): void {
  try {
    const others = read().filter(([page]) => page !== artifactId);
    window.localStorage.setItem(KEY, JSON.stringify([...others, [artifactId, proof]].slice(-KEPT)));
  } catch {
    // No storage (private window, full): nothing is remembered
  }
}

/** On sign-out: the next person at this browser learns nothing of what was opened before them. */
export function forgetSeenPages(): void {
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    // No storage: nothing was remembered
  }
}
