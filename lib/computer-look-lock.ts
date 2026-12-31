import { Client } from 'pg';
import { prisma } from '@/lib/db';
import { reportFailure } from '@/lib/report-failure';

/**
 * Who is at a Brick's computer, told to every server through the database (a release runs two for a while). Two marks, each a shared advisory lock:
 *  - a look holds `look` from before it reads the computer's row until its command ends. A rest and a take-over write the row first and then wait for no `look` to be held,
 *    so a look either reads what they wrote and sends nothing, or is waited for;
 *  - a fence holds `fence` for as long as it runs (some fences write nothing on the row). A look that sees it sends nothing.
 *
 * A server holds all its marks on ONE connection of its own. This process keeps the list of marks it wants, and one step at a time makes the connection agree with that list:
 * takes what is missing, lets go of what is no longer wanted. A connection that does not answer is thrown away and the wanted marks are taken on a new one at once; only then is
 * the old session ended, so no mark is left behind and none that is still wanted stays lost. The marks are shared and nobody ever asks for one alone, so taking one never
 * waits for another holder; a look does not touch the app's own pool and holds no transaction open. Two exceptions, each a transaction of the pool, a few at most at once (with
 * none free it is asked again for as long as the look or the fence runs): a look's mark that is lost from that connection while its look runs, and a fence's mark, which is
 * held this second way for as long as the fence runs.
 */
const lookKey = (botId: string): string => `computer-look:${botId}`;
const fenceKey = (botId: string): string => `computer-look-fence:${botId}`;

/** The longest a command sent by a look may take. */
export const LONGEST_COMMAND_MS = 20_000;
/** A command goes out this soon after its look was marked, or not at all: whoever waits for looks waits longer than this and the longest command together. */
export const SEND_WITHIN_MS = 4_000;
const LOOK_WAIT_MS = LONGEST_COMMAND_MS + SEND_WITHIN_MS + 2_000;
const LOOK_POLL_MS = 200;
/** A mark that reads as gone may be one whose connection was lost, and which is being taken again (the pool takes it within 100 ms): it counts as gone only after staying gone this long. */
const CLEAR_MS = 250;
/** How often a wait for looks asks again. A take over and a rest sit through at least one clear stretch, so it is kept short. */
const CLEAR_POLL_MS = 100;
/** A connection that has had no mark to hold for `idleMs` is closed: looks are rare, and it is opened again by the next one. */
export const LOOK_TIMING = { idleMs: 60_000 };
/** How long a wait for looks goes on while the database will not say: then it stops, so a rest or a fence is not held up for the whole of a look's time. */
const UNKNOWN_MS = 5_000;
const CONNECT_MS = 3_000;
const ANSWER_MS = 2_000;
const MARK_MS = 7_000;
/** The longest a mark is held by the pool, when the marking connection could not. */
const POOL_HOLD_MS = 5 * 60_000;
/** How many marks may be held on pool connections at once: whoever holds one needs the pool for its own work too, so they never take all of it. */
const POOL_HOLDS = 3;
let poolHolds = 0;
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
let again: { timer: ReturnType<typeof setTimeout>; at: number } | null = null;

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
  soon(0);
}

async function open(): Promise<Held> {
  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: CONNECT_MS, keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
  let made: Held | null = null;
  const lost = (error?: Error): void => {
    if (!made || connection !== made) return;
    console.error('[Computer] The connection that marks looks was lost:', said(error));
    drop(made);
  };
  client.on('error', lost);
  client.on('end', () => lost());
  try {
    await within(client.connect(), CONNECT_MS + 500);
    // So that the database also lets go by itself when it can no longer reach this server
    await ask(client, "SELECT set_config('tcp_keepalives_idle', '30', false), set_config('tcp_keepalives_interval', '10', false), set_config('tcp_keepalives_count', '3', false)");
    const [me] = await ask<{ pid: number; since: string }>(client, 'SELECT pid, backend_start::text AS since FROM pg_stat_activity WHERE pid = pg_backend_pid()');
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
    // Old sessions are ended only now that the wanted marks are held here, so none of them is ever let go of in between
    for (const old of [...stranded]) {
      await ask(on.client, 'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid = $1 AND backend_start::text = $2 AND usename = current_user', [old.pid, old.since]);
      stranded = stranded.filter((one) => one !== old);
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
  if (wanted.size === 0 && stranded.length === 0) closeWhenIdle();
}

let idle: ReturnType<typeof setTimeout> | null = null;

/** Closes the marking connection once nothing has been wanted of it for a while. It goes through the line of steps, so it is never closed under one. */
function closeWhenIdle(): void {
  if (idle) clearTimeout(idle);
  idle = setTimeout(() => {
    idle = null;
    steps = steps.then(async () => {
      if (wanted.size > 0 || stranded.length > 0 || !connection) return;
      const done = connection;
      // Let go of first, so its end is not read as a loss
      connection = null;
      await within(done.client.end(), ANSWER_MS).catch(() => cut(done.client));
    });
  }, LOOK_TIMING.idleMs);
  idle.unref?.();
}

function sync(): Promise<void> {
  const step = steps.then(agree);
  steps = step.catch((error) => {
    console.error('[Computer] Could not mark a look:', said(error));
    reportFailure('lib/computer-look-lock', '[Computer] Could not mark a look', error);
    soon();
  });
  return step;
}

/** Tries again while the database does not hold what is wanted. */
function soon(after: number = AGAIN_MS): void {
  const at = Date.now() + after;
  if (again && again.at <= at) return;
  if (again) clearTimeout(again.timer);
  const timer = setTimeout(() => {
    again = null;
    void sync().catch(() => undefined);
  }, after);
  timer.unref?.();
  again = { timer, at };
}

/** Wants a mark. `taken` settles within MARK_MS; `release` returns at once (the database is told behind it). Until then the mark is retaken if a connection is lost. */
function mark(key: string): { taken: Promise<void>; release: () => void } {
  wanted.set(key, (wanted.get(key) ?? 0) + 1);
  let released = false;
  // A step that fails (a connection that had died quietly) is tried again, on a new connection, while there is time
  const held = async (): Promise<void> => {
    const until = Date.now() + MARK_MS;
    for (;;) {
      try {
        return await within(sync(), Math.max(1, until - Date.now()));
      } catch (error) {
        if (released || Date.now() + LOOK_POLL_MS >= until) throw error;
        await new Promise((resolve) => setTimeout(resolve, LOOK_POLL_MS));
      }
    }
  };
  const release = (): void => {
    released = true;
    const left = (wanted.get(key) ?? 1) - 1;
    if (left > 0) wanted.set(key, left);
    else wanted.delete(key);
    void sync().catch(() => undefined);
  };
  return { taken: held(), release };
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

/** Runs `run` marked as a look. `'fenced'` when a fence is running: nothing was run. `run` asks `inTime` right before it sends (false once the mark was lost, too). Throws when the look cannot be marked. */
export async function underLookLock<T>(botId: string, run: (inTime: () => boolean) => Promise<T>): Promise<T | 'fenced'> {
  const look = mark(lookKey(botId));
  try {
    await look.taken;
    // The connection that holds the mark: once it is lost another server may have rested or fenced the machine without seeing this look, so nothing more is sent
    const on = connection;
    const from = Date.now();
    // Asked after the look is marked, so a fence that starts later waits for this look
    if (await within(marked(fenceKey(botId)), ANSWER_MS)) return 'fenced';
    // Should the mark be lost and not taken again, the pool holds it until the command ends: whoever waits for this look must not read it as over
    const { ended, end } = ending();
    let spare: Promise<void> | null = null;
    const watch = setInterval(() => {
      if (!spare && !connection?.keys.has(lookKey(botId))) spare = holdByThePool(lookKey(botId), ended);
    }, LOOK_POLL_MS / 2);
    watch.unref?.();
    try {
      return await run(() => on !== null && connection === on && Date.now() - from < SEND_WITHIN_MS);
    } finally {
      clearInterval(watch);
      end();
    }
  } finally {
    look.release();
  }
}

/** Waits until no server's look at this computer is running (at most `maxMs`). Call it after the row, or a fence's mark, says why no new look may send. */
export async function untilLookedElsewhere(botId: string, maxMs: number = LOOK_WAIT_MS): Promise<void> {
  const until = Date.now() + maxMs;
  let clearSince: number | null = null;
  let failingSince: number | null = null;
  let failed: unknown;
  for (;;) {
    try {
      if (await within(marked(lookKey(botId)), ANSWER_MS)) clearSince = null;
      else clearSince ??= Date.now();
      failed = undefined;
      failingSince = null;
    } catch (error) {
      // Not knowing is not "no look": it is asked again while there is time
      clearSince = null;
      failed = error;
      failingSince ??= Date.now();
      if (Date.now() - failingSince >= UNKNOWN_MS) break;
    }
    if (clearSince !== null && Date.now() - clearSince >= CLEAR_MS) return;
    if (Date.now() >= until) break;
    await new Promise((resolve) => setTimeout(resolve, CLEAR_POLL_MS));
  }
  if (failed) console.error('[Computer] Could not wait for a look at a computer:', said(failed));
}

/** A promise that is kept by calling `end`. */
function ending(): { ended: Promise<void>; end: () => void } {
  let end: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  return { ended, end };
}

/**
 * The same mark, held by a transaction of the app's pool until `ended`. With as many held that way as may be, or no transaction to be had, it is tried again until then.
 * `held` is called once the mark is there; `covered` says the mark is held elsewhere for now, and then not having it here is not worth saying.
 */
async function holdByThePool(key: string, ended: Promise<void>, held: () => void = () => undefined, covered: () => boolean = () => false): Promise<void> {
  let over = false;
  void ended.then(() => { over = true; });
  let told = false;
  const sayOnce = (why: string): void => {
    if (told || covered()) return;
    console.error('[Computer] Could not hold a mark yet:', why);
    told = true;
  };
  while (!over) {
    if (poolHolds < POOL_HOLDS) {
      poolHolds += 1;
      try {
        await prisma.$transaction(
          async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`;
            held();
            await ended;
          },
          { maxWait: ANSWER_MS, timeout: POOL_HOLD_MS },
        );
        return;
      } catch (error) {
        sayOnce(said(error));
      } finally {
        poolHolds -= 1;
      }
    } else sayOnce('too many are held by the pool already');
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([ended, new Promise<void>((resolve) => { timer = setTimeout(resolve, AGAIN_MS); })]);
    clearTimeout(timer);
  }
}

/**
 * Runs a fence while no look may start on any server. A fence is never stopped by this: when it cannot be marked in time, it runs without, and is marked as soon as it can be.
 * Its mark is held twice from the start, on the marking connection and by the pool: a look asks only once whether a fence runs, so losing either one must not open a gap while it is taken again.
 */
export async function withLooksHeldOff<T>(botId: string, run: () => Promise<T>): Promise<T> {
  const key = fenceKey(botId);
  const fence = mark(key);
  const { ended, end } = ending();
  let held: () => void = () => undefined;
  const inPool = new Promise<void>((resolve) => { held = resolve; });
  // With every place in the pool taken, the fence stands on its connection's mark: that is said only when it has no mark at all
  const spare = holdByThePool(key, ended, held, () => connection?.keys.has(key) ?? false);
  try {
    const taken = await fence.taken.then(() => true, (error) => {
      console.error('[Computer] Could not hold looks off a computer:', said(error));
      return false;
    });
    // The pool holds it: the fence waits a moment for that, and no longer
    if (!taken) await within(inPool, ANSWER_MS).catch(() => undefined);
    return await run();
  } finally {
    end();
    // A database that does not answer does not hold the fence's own end up
    await within(spare, ANSWER_MS).catch(() => undefined);
    fence.release();
  }
}

/** For tests: as a server that just started. */
export function resetLookMarksForTests(): void {
  if (again) clearTimeout(again.timer);
  again = null;
  if (idle) clearTimeout(idle);
  idle = null;
  if (connection) cut(connection.client);
  connection = null;
  stranded = [];
  wanted.clear();
}
