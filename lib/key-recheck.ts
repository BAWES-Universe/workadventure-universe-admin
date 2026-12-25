/** How long a Down key waits before it is tried again (text keys and voice keys). Free of server code, so pages can say it in minutes. */
export const RECHECK_MS = 5 * 60_000;

/** The wait in whole minutes, for the line a person reads. */
export const RECHECK_MINUTES = Math.round(RECHECK_MS / 60_000);

/** How long a check being run is held after its last sign of life, so one lost to a restart is made again this soon, not RECHECK_MS later. */
export const CHECK_HELD_MS = 30_000;

/** The check time that says a check is out now: the next is due CHECK_HELD_MS from this moment. */
export const heldStamp = (now = new Date()) => new Date(now.getTime() - RECHECK_MS + CHECK_HELD_MS);

/**
 * Runs `work` while keeping its claim on a key's check time. `move` replaces the stamp held with a new one and says whether it
 * was still ours to move. `held.at` is the stamp in the database once this returns.
 */
export async function whileHeld<T>(held: { at: Date }, move: (from: Date, to: Date) => Promise<boolean>, work: () => Promise<T>): Promise<T> {
  let beat: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    beat = beat.then(async () => {
      const to = heldStamp();
      if (await move(held.at, to).catch(() => false)) held.at = to;
    });
  }, CHECK_HELD_MS / 3);
  try {
    return await work();
  } finally {
    clearInterval(timer);
    await beat;
  }
}

/** Refusals this long apart don't add up: a count left behind (by a copy of Orbit that doesn't keep it, say) is started over. */
export const RUN_STALE_MS = 24 * 60 * 60_000;

/** A check time that says the next check is due now, without counting as long ago: a run of refusals is started over only once. */
export const overdue = (now = new Date()) => new Date(now.getTime() - RECHECK_MS - 1_000);
