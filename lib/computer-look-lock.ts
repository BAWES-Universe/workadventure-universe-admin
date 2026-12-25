import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

/**
 * A look sends its command while it holds a database lock on its Brick, shared with other looks; a rest and a take-over ask for that lock alone before they go on. The database
 * keeps it, so it stands between two servers as well (a release runs both for a while), and it is let go of when a server stops. Whoever holds it reads the computer's row again
 * first: a look that gets it after a rest was claimed sees that and sends nothing.
 */
const lockKey = (botId: string): string => `computer-look:${botId}`;

/** A command under the lock keeps a database connection until it ends: no more than this many at once on one server. */
export const LOOKS_AT_ONCE = 3;
let running = 0;
const queue: (() => void)[] = [];

/** Runs `run` under the shared lock, reading through `db` (the connection that holds it). With every place taken: `'full'`, or with `wait` it takes its turn. */
export async function underLookLock<T>(botId: string, commandMs: number, run: (db: Prisma.TransactionClient) => Promise<T>, { wait = false } = {}): Promise<T | 'full'> {
  if (running < LOOKS_AT_ONCE) running++;
  else if (!wait) return 'full';
  else await new Promise<void>((turn) => queue.push(turn));
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${lockKey(botId)}, 0))`;
        return run(tx);
      },
      { maxWait: 2_000, timeout: commandMs + 5_000 },
    );
  } finally {
    // The place passes straight to whoever waits for it
    const next = queue.shift();
    if (next) next();
    else running--;
  }
}

/** Waits until no server's look at this computer is running (at most `maxMs`, longer than a look's command may take). Call it after the row says why no new look may send. */
export async function untilLookedElsewhere(botId: string, maxMs: number = 20_000): Promise<void> {
  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${maxMs}ms`}, true)`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(botId)}, 0))`;
      },
      { maxWait: 5_000, timeout: maxMs + 5_000 },
    );
  } catch (error) {
    console.error('[Computer] Could not wait for a look at a computer:', error instanceof Error ? error.message : 'unknown');
  }
}
