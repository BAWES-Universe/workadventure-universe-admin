/**
 * Proofs that this browser really opened shared pages, as lib/artifact-seen signed them. Sent back when a link no longer
 * opens, so a page its owner has since taken back can say so. Kept in the browser only, and forgotten on sign-out or
 * when someone else signs in.
 */
const KEY = 'universe.seenPages';
/** Who last signed in here. Kept apart from the session, which an expiry or a refusal clears. */
const OWNER_KEY = 'universe.seenPagesOwner';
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
    window.localStorage.removeItem(OWNER_KEY);
  } catch {
    // No storage: nothing was remembered
  }
}

/**
 * On every sign-in, with the person's uuid, or null when it could not be confirmed. What an earlier person opened is
 * forgotten unless this is known to be them. Pages opened before anyone signed in here stay.
 */
export function claimSeenPages(userUuid: string | null): void {
  try {
    const owner = window.localStorage.getItem(OWNER_KEY);
    if (owner && owner !== userUuid) forgetSeenPages();
    if (userUuid) window.localStorage.setItem(OWNER_KEY, userUuid);
  } catch {
    // No storage: nothing was remembered
  }
}
