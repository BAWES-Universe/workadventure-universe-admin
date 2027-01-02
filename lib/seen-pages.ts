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
/** Set when a sign-in or sign-out could not be written down: until one is, nothing here is read or added. */
export const UNSETTLED_KEY = 'universe.seenPagesUnsettled';
let unsettled = false;
/** The owner recorded for a sign-in that could not be confirmed: nothing is added until the next sign-in or sign-out. */
const UNCONFIRMED = '?';
/** When the list was last taken from someone, so a page loaded before then adds nothing to it. */
const CHANGED_KEY = 'universe.seenPagesChangedAt';
/** The change this page made itself, which does not make it an older page. */
let changedHere: string | null = null;

function noteChange(): void {
  changedHere = String(Date.now());
  try {
    window.localStorage.setItem(CHANGED_KEY, changedHere);
  } catch {
    // Other open pages are not told
  }
}

/** Whether this page may add to the list. */
function mayAdd(): boolean {
  if (isUnsettled()) return false;
  try {
    if (window.localStorage.getItem(OWNER_KEY) === UNCONFIRMED) return false;
    const changed = window.localStorage.getItem(CHANGED_KEY);
    return changed === null || changed === changedHere || Number(changed) <= window.performance.timeOrigin;
  } catch {
    return false;
  }
}

function setUnsettled(value: boolean): void {
  unsettled = value;
  // Kept for the tab too, so the next page load in it knows
  try {
    if (value) window.sessionStorage.setItem(UNSETTLED_KEY, '1');
    else window.sessionStorage.removeItem(UNSETTLED_KEY);
  } catch {
    // Only this page load knows
  }
}

function isUnsettled(): boolean {
  try {
    return unsettled || window.sessionStorage.getItem(UNSETTLED_KEY) !== null;
  } catch {
    return unsettled;
  }
}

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
  if (isUnsettled()) return undefined;
  return read().find(([page]) => page === artifactId)?.[1];
}

export function rememberSeenPage(artifactId: string, proof: string): void {
  if (!mayAdd()) return;
  try {
    const others = read().filter(([page]) => page !== artifactId);
    window.localStorage.setItem(KEY, JSON.stringify([...others, [artifactId, proof]].slice(-KEPT)));
  } catch {
    // No storage (private window, full): nothing is remembered
  }
}

/** Whether the list of opened pages is gone for certain. */
function removePages(): boolean {
  try {
    window.localStorage.removeItem(KEY);
    return true;
  } catch {
    // Emptying it does as well
  }
  try {
    window.localStorage.setItem(KEY, '[]');
    return true;
  } catch {
    return false;
  }
}

function removeOwner(): void {
  try {
    window.localStorage.removeItem(OWNER_KEY);
  } catch {
    // It stays, and the next sign-in by someone else forgets again
  }
}

/** On sign-out: the next person at this browser learns nothing of what was opened before them. */
export function forgetSeenPages(): void {
  noteChange();
  // The owner is only removed along with the pages
  const removed = removePages();
  if (removed) removeOwner();
  setUnsettled(!removed);
}

/**
 * On every sign-in, with the person's uuid, or null when it could not be confirmed. What an earlier person opened is
 * forgotten unless this is known to be them. Pages opened before anyone signed in here stay, as long as the sign-in
 * can be written down beside them.
 */
export function claimSeenPages(userUuid: string | null): void {
  let owner: string | null | undefined;
  try {
    owner = window.localStorage.getItem(OWNER_KEY);
  } catch {
    // Unreadable: nobody can say the pages are this person's
  }
  const theirs = owner !== undefined && (owner ? owner === userUuid : !isUnsettled());
  if (!theirs) {
    noteChange();
    if (!removePages()) return setUnsettled(true);
  }
  // Written over the old owner, so a failed write leaves that one in place
  const now = userUuid ?? UNCONFIRMED;
  if (owner !== now) {
    try {
      window.localStorage.setItem(OWNER_KEY, now);
    } catch {
      removePages();
      return setUnsettled(true);
    }
  }
  setUnsettled(false);
}
