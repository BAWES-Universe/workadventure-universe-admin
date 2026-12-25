import { Client } from 'pg';
import { prisma } from '@/lib/db';

/**
 * Who is at a Brick's computer, told to every server through the database (a release runs two for a while). Two marks, each a shared advisory lock:
 *  - a look holds `look` from before it reads the computer's row until its command ends. A rest and a take-over write the row first and then wait for no `look` to be held,
 *    so a look either reads what they wrote and sends nothing, or is waited for;
 *  - a fence holds `fence` for as long as it runs (some fences write nothing on the row). A look that sees it sends nothing.
 *
 * A server holds all its marks on ONE connection of its own. This process keeps the list of marks it wants, and one step at a time makes the connection agree with that list:
 * takes what is missing, lets go of what is no longer wanted. A connection that does not answer is thrown away (its session ended from the next one) and the wanted marks are
 * taken again on a new one, so no mark is left behind and none that is still wanted stays lost. The marks are shared and nobody ever asks for one alone, so taking one never
 * waits for another holder; the app's own pool is not touched and no transaction is held open.
 */
const lookKey = (botId: string): string => `computer-look:${botId}`;
const fenceKey = (botId: string): string => `computer-look-fence:${botId}`;

/** The longest a command sent by a look may take. */
export const LONGEST_COMMAND_MS = 20_000;
/** A command goes out this soon after its look was marked, or not at all: whoever waits for looks waits longer than this and the longest command together. */
export const SEND_WITHIN_MS = 4_000;
const LOOK_WAIT_MS = LONGEST_COMMAND_MS + SEND_WITHIN_MS + 2_000;
const LOOK_POLL_MS = 200;
const CONNECT_MS = 3_000;
const ANSWER_MS = 2_000;
const MARK_MS = 7_000;
const AGAIN_MS = 500;

interface Held {
  client: Client;
  pid: number;
  since: string;
  keys: Set<string>;
}

/** How many in this process want each mark. */
const wanted = new Map<string, number>();
let connection: Held | null = null;
/** Sessions of connections that were thrown away: the database may not know yet, and still hold their marks. */
let stranded: { pid: number; since: string }[] = [];
let steps: Promise<void> = Promise.resolve();
let again: ReturnType<typeof setTimeout> | null = null;

const said = (error: unknown): string => (error instanceof Error ? error.message : 'unknown');

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('the database did not answer in time')), ms);
    timer.unref?.();
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const ask = async <Row>(client: Client, sql: string, values: unknown[] = []): Promise<Row[]> => (await within(client.query(sql, values), ANSWER_MS)).rows as Row[];

const socketOf = (client: Client) => (client as unknown as { connection?: { stream?: { destroy(): void; unref?(): void } } }).connection?.stream;
/** Closes the socket at once: a polite goodbye on a connection that does not answer would not end either. */
const cut = (client: Client): void => socketOf(client)?.destroy();

function drop(lost: Held): void {
  if (connection !== lost) return;
  connection = null;
  stranded.push({ pid: lost.pid, since: lost.since });
  cut(lost.client);
}

async function open(): Promise<Held> {
  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: CONNECT_MS, keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
  let made: Held | null = null;
  const lost = (error?: Error): void => {
    if (!made || connection !== made) return;
    console.error('[Computer] The connection that marks looks was lost:', said(error));
    drop(made);
    soon();
  };
  client.on('error', lost);
  client.on('end', () => lost());
  try {
    await within(client.connect(), CONNECT_MS + 500);
    // So that the database also lets go by itself when it can no longer reach this server
    await ask(client, "SELECT set_config('tcp_keepalives_idle', '30', false), set_config('tcp_keepalives_interval', '10', false), set_config('tcp_keepalives_count', '3', false)");
    const [me] = await ask<{ pid: number; since: string }>(client, 'SELECT pid, backend_start::text AS since FROM pg_stat_activity WHERE pid = pg_backend_pid()');
    for (const old of stranded) {
      await ask(client, 'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid = $1 AND backend_start::text = $2 AND usename = current_user', [old.pid, old.since]);
    }
    stranded = [];
    // It stays open between looks, so it must not by itself keep a process from ending
    socketOf(client)?.unref?.();
    made = { client, pid: me.pid, since: me.since, keys: new Set() };
    return made;
  } catch (error) {
    cut(client);
    throw error;
  }
}

/** One step: the connection holds exactly the wanted marks. */
async function agree(): Promise<void> {
  if (!connection && wanted.size === 0 && stranded.length === 0) return;
  const on = (connection ??= await open());
  try {
    for (const key of [...wanted.keys()]) {
      if (on.keys.has(key)) continue;
      await ask(on.client, 'SELECT pg_advisory_lock_shared(hashtextextended($1, 0))', [key]);
      on.keys.add(key);
    }
    for (const key of [...on.keys]) {
      if (wanted.has(key)) continue;
      await ask(on.client, 'SELECT pg_advisory_unlock_shared(hashtextextended($1, 0))', [key]);
      on.keys.delete(key);
    }
  } catch (error) {
    drop(on);
    throw error;
  }
}

function sync(): Promise<void> {
  const step = steps.then(agree);
  steps = step.catch((error) => {
    console.error('[Computer] Could not mark a look:', said(error));
    soon();
  });
  return step;
}

/** Tries again while the database does not hold what is wanted. */
function soon(): void {
  if (again) return;
  again = setTimeout(() => {
    again = null;
    void sync().catch(() => undefined);
  }, AGAIN_MS);
  again.unref?.();
}

/** Wants a mark. `taken` settles within MARK_MS; `release` returns at once (the database is told behind it). Until then the mark is retaken if a connection is lost. */
function mark(key: string): { taken: Promise<void>; release: () => void } {
  wanted.set(key, (wanted.get(key) ?? 0) + 1);
  const release = (): void => {
    const left = (wanted.get(key) ?? 1) - 1;
    if (left > 0) wanted.set(key, left);
    else wanted.delete(key);
    void sync().catch(() => undefined);
  };
  return { taken: within(sync(), MARK_MS), release };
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

/** Runs `run` marked as a look. `'fenced'` when a fence is running: nothing was run. `run` asks `inTime` right before it sends. Throws when the look cannot be marked. */
export async function underLookLock<T>(botId: string, run: (inTime: () => boolean) => Promise<T>): Promise<T | 'fenced'> {
  const look = mark(lookKey(botId));
  try {
    await look.taken;
    const from = Date.now();
    // Asked after the look is marked, so a fence that starts later waits for this look
    if (await marked(fenceKey(botId))) return 'fenced';
    return await run(() => Date.now() - from < SEND_WITHIN_MS);
  } finally {
    look.release();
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
    console.error('[Computer] Could not wait for a look at a computer:', said(error));
  }
}

/** Runs a fence while no look may start on any server. A fence is never stopped by this: when it cannot be marked in time, it runs without, and is marked as soon as it can be. */
export async function withLooksHeldOff<T>(botId: string, run: () => Promise<T>): Promise<T> {
  const fence = mark(fenceKey(botId));
  try {
    await fence.taken.catch((error) => console.error('[Computer] Could not hold looks off a computer:', said(error)));
    return await run();
  } finally {
    fence.release();
  }
}

/** For tests: as a server that just started. */
export function resetLookMarksForTests(): void {
  if (again) clearTimeout(again);
  again = null;
  if (connection) cut(connection.client);
  connection = null;
  stranded = [];
  wanted.clear();
}
