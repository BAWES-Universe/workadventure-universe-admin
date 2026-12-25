import { Pool } from 'pg';
import { prisma } from '@/lib/db';

/**
 * Who is at a Brick's computer, told to every server through the database (a release runs two for a while). Two marks, each a shared advisory lock:
 *  - a look holds `look` from before it reads the computer's row until its command ends. A rest and a take-over write the row first and then wait for no `look` to be held,
 *    so a look either reads what they wrote and sends nothing, or is waited for;
 *  - a fence holds `fence` for as long as it runs (some fences write nothing on the row). A look that sees it sends nothing.
 *
 * All of them are held on ONE connection of their own, whatever their number: the marks are shared and nobody ever asks for one alone, so taking one never waits. The pool the
 * app works with is not touched, no transaction is held open, and a server that stops (or loses that connection) lets go of them all.
 */
const lookKey = (botId: string): string => `computer-look:${botId}`;
const fenceKey = (botId: string): string => `computer-look-fence:${botId}`;

/** The longest a command sent by a look may take. Whoever waits for a look waits longer than that. */
export const LONGEST_COMMAND_MS = 20_000;
const LOOK_WAIT_MS = LONGEST_COMMAND_MS + 6_000;
const LOOK_POLL_MS = 200;

let holding: Pool | null = null;
function holder(): Pool {
  if (!holding) {
    // Never closed for being idle: closing it would let go of what it holds
    holding = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, idleTimeoutMillis: 0, connectionTimeoutMillis: 5_000, allowExitOnIdle: true });
    holding.on('error', (error) => console.error('[Computer] The connection that marks looks was lost:', error.message));
  }
  return holding;
}

/** Holds a mark, and gives the way to let go of it. */
async function mark(key: string): Promise<() => Promise<void>> {
  const { rows } = await holder().query<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM (SELECT pg_advisory_lock_shared(hashtextextended($1, 0))) AS taken', [key]);
  const pid = rows[0].pid;
  return async () => {
    // Only on the connection that took it: a new one may hold the same mark for somebody else
    await holder()
      .query('SELECT pg_advisory_unlock_shared(hashtextextended($1, 0)) WHERE pg_backend_pid() = $2', [key, pid])
      .catch((error) => console.error('[Computer] Could not let go of a look mark:', error instanceof Error ? error.message : 'unknown'));
  };
}

/** Whether any server holds this mark now. Read from the database's own list of locks: asking takes nothing, so two who ask never see each other. */
async function marked(key: string): Promise<boolean> {
  const [row] = await prisma.$queryRaw<{ held: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM pg_locks l, (SELECT hashtextextended(${key}, 0) AS id) want
      WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
        AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND l.classid::bigint = ((want.id >> 32) & 4294967295) AND l.objid::bigint = (want.id & 4294967295)
    ) AS held`;
  return row.held;
}

/** Runs `run` marked as a look. `'fenced'` when a fence is running: nothing was run. */
export async function underLookLock<T>(botId: string, run: () => Promise<T>): Promise<T | 'fenced'> {
  const done = await mark(lookKey(botId));
  try {
    // Asked after the look is marked, so a fence that starts later waits for this look
    if (await marked(fenceKey(botId))) return 'fenced';
    return await run();
  } finally {
    await done();
  }
}

/** Waits until no server's look at this computer is running (at most `maxMs`). Call it after the row, or a fence's mark, says why no new look may send. */
export async function untilLookedElsewhere(botId: string, maxMs: number = LOOK_WAIT_MS): Promise<void> {
  const until = Date.now() + maxMs;
  try {
    while (await marked(lookKey(botId))) {
      if (Date.now() >= until) return;
      await new Promise((resolve) => setTimeout(resolve, LOOK_POLL_MS));
    }
  } catch (error) {
    console.error('[Computer] Could not wait for a look at a computer:', error instanceof Error ? error.message : 'unknown');
  }
}

/** Runs a fence while no look may start on any server. A fence is never stopped by this: when it cannot be marked, it runs without. */
export async function withLooksHeldOff<T>(botId: string, run: () => Promise<T>): Promise<T> {
  const done = await mark(fenceKey(botId)).catch((error) => {
    console.error('[Computer] Could not hold looks off a computer:', error instanceof Error ? error.message : 'unknown');
    return null;
  });
  try {
    return await run();
  } finally {
    await done?.();
  }
}
