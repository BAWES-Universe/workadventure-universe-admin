import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

/**
 * Two database locks on a Brick's computer. They stand between two servers as well as inside one (a release runs both for a while), and are let go of when a server stops.
 * The look lock: a look sends its command while it holds it, shared; a rest and a take-over ask for it alone before they go on. Whoever holds it reads the computer's row
 * again first, so a look that gets it after a rest was claimed sends nothing.
 * The fence lock: held, shared, for as long as a fence runs, for a fence that writes nothing on the row a look would read. Fences never wait for one another on it (one takes
 * over from another that stalled). A look that finds it held sends nothing.
 */
const lookKey = (botId: string): string => `computer-look:${botId}`;
const fenceKey = (botId: string): string => `computer-look-fence:${botId}`;

/** The longest a command sent under the look lock may take, and how much longer its transaction is given. Whoever waits for the lock waits longer than the two together. */
export const LONGEST_COMMAND_MS = 20_000;
const TRANSACTION_SPARE_MS = 5_000;
const LOOK_WAIT_MS = LONGEST_COMMAND_MS + TRANSACTION_SPARE_MS + 1_000;
const FENCE_TRANSACTION_MS = 5 * 60_000;

/** A holder of a lock keeps a database connection until it ends, so there are only so many places on one server. */
function places(most: number) {
  let running = 0;
  const queue: (() => void)[] = [];
  const release = (): void => {
    // The place passes straight to whoever waits for it
    const next = queue.shift();
    if (next) next();
    else running--;
  };
  return {
    /** A place now, as the way to give it back; null when all are taken. */
    tryTake(): (() => void) | null {
      if (running >= most) return null;
      running++;
      return release;
    },
    /** A place, after whoever asked before. */
    async take(): Promise<() => void> {
      if (running < most) running++;
      else await new Promise<void>((turn) => queue.push(turn));
      return release;
    },
  };
}

/** Looks a person is waiting on, and the reads after a job: apart, so the second never take a place from the first. */
export const lookPlaces = places(3);
export const inventoryPlaces = places(2);
const fencePlaces = places(2);

/** Runs `run` under the shared look lock, reading through `db` (the connection that holds it). `'fenced'` when a fence is running: nothing was run. Take a place first. */
export async function underLookLock<T>(botId: string, commandMs: number, run: (db: Prisma.TransactionClient) => Promise<T>): Promise<T | 'fenced'> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${lookKey(botId)}, 0))`;
      // Asked after the look lock is held, so a fence that starts later waits for this look. Had alone for a moment and given straight back: that only works with no fence on it
      const [fence] = await tx.$queryRaw<{ free: boolean }[]>`SELECT pg_try_advisory_lock(hashtextextended(${fenceKey(botId)}, 0)) AS free`;
      if (!fence?.free) return 'fenced' as const;
      await tx.$executeRaw`SELECT pg_advisory_unlock(hashtextextended(${fenceKey(botId)}, 0))`;
      return run(tx);
    },
    { maxWait: 2_000, timeout: commandMs + TRANSACTION_SPARE_MS },
  );
}

/** Waits until no server's look at this computer is running. Call it after the row, or the fence lock, says why no new look may send. */
export async function untilLookedElsewhere(botId: string, maxMs: number = LOOK_WAIT_MS): Promise<void> {
  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${maxMs}ms`}, true)`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lookKey(botId)}, 0))`;
      },
      { maxWait: 5_000, timeout: maxMs + TRANSACTION_SPARE_MS },
    );
  } catch (error) {
    console.error('[Computer] Could not wait for a look at a computer:', error instanceof Error ? error.message : 'unknown');
  }
}

/** Runs a fence while no look may start on any server. A fence is never stopped by this: when the lock cannot be had, it runs without it. */
export async function withLooksHeldOff<T>(botId: string, run: () => Promise<T>): Promise<T> {
  const release = fencePlaces.tryTake();
  if (!release) return run();
  let ran: Promise<T> | null = null;
  const once = (): Promise<T> => (ran ??= run());
  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${LOOK_WAIT_MS}ms`}, true)`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${fenceKey(botId)}, 0))`;
        await once();
      },
      { maxWait: 5_000, timeout: FENCE_TRANSACTION_MS },
    );
  } catch (error) {
    // What the fence itself threw comes out below; anything else is the lock's
    if (!ran) console.error('[Computer] Could not hold looks off a computer:', error instanceof Error ? error.message : 'unknown');
  } finally {
    release();
  }
  return once();
}
