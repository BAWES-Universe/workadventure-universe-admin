import { prisma } from '@/lib/db';
import { removeCommand, strayListCommand, strayRemoveCommand } from '@/lib/computer-job-files';

/** Cleanup of leftover copies of ended jobs: this many folders in a page, and at most this many pages in one run (more is left for the next job's end and said so). */
const CLEANUP_PAGE = 10;
const CLEANUP_PAGES = 5;
/** One removal may take the machine this long (a folder that cannot be removed in time stays on the list). */
const REMOVE_MS = 30_000;
/** The whole sweep stops at this time (only what is not tried yet is left, for the next job's end): the end of a job and a bring never wait for a backlog on a machine that does not answer. */
export const SWEEP_BUDGET_MS = 15_000;

const LEFT = ['pending', 'copying', 'copied', 'failed', 'removing', 'dropped'];

/**
 * A database step held to the time that is left: its answer if it comes in time, else nothing (a step that fails or does not answer in time is "not done", never an answer). The step is given as a function and only
 * STARTED when time is left (none left: it is not begun at all). Once begun it is not cancelled, so only reads and idempotent writes go through it.
 */
async function within<T>(start: () => PromiseLike<T>, ms: number): Promise<{ ok: true; value: T } | { ok: false }> {
  if (ms <= 0) return { ok: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    Promise.resolve(start()).then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const })
    ),
    new Promise<{ ok: false }>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false }), Math.max(0, ms));
    }),
  ]);
  if (timer) clearTimeout(timer);
  return result;
}

/**
 * Takes the copies of jobs that are over off the computer: only jobs that are over, only their own folders. Taken in bounded pages until none is left or the time is up, so a backlog is not reported as
 * clean; a folder that could not be removed keeps its rows (it is tried again at the next job's end or ask) and is not asked again in this run, so a failing machine never makes this loop.
 * Returns true when some copy may still be left: a removal failed, the time ran out, or (after the last page) a job with a copy is still waiting.
 */
export async function sweepLeftoverInputs(
  botId: string,
  provider: { exec: (ref: string, command: string, options?: { timeoutMs?: number }) => Promise<{ exitCode: number }> },
  ref: string,
  exceptJobId: string,
  budgetMs: number = SWEEP_BUDGET_MS,
  clock: () => number = Date.now
): Promise<boolean> {
  const endsAt = clock() + budgetMs;
  let incomplete = false;
  const tried: string[] = [];
  const waiting = () => ({ state: { in: LEFT }, job: { botId, status: { in: ['done', 'stopped', 'failed'] }, id: { notIn: [exceptJobId, ...tried] } } });
  for (let page = 0; page < CLEANUP_PAGES; page++) {
    // Every database step has only the time that is left: a page that is read late, a state that is written late or a last look that is late is a sweep that did not finish (the rows stay, and a removal is idempotent, so it is tried again)
    const read = await within(() => prisma.computerJobInput.findMany({ where: waiting(), select: { jobId: true }, distinct: ['jobId'], take: CLEANUP_PAGE }), endsAt - clock());
    if (!read.ok) return true;
    const left = read.value;
    // Nothing left: clean only when this was learned in time (a page that came back after the time was up is no answer)
    if (left.length === 0) return incomplete || endsAt - clock() < 0;
    for (const { jobId: over } of left) {
      const remaining = endsAt - clock();
      // The time is up: what is not tried stays for the next job's end
      if (remaining <= 0) return true;
      tried.push(over);
      const answer = await provider.exec(ref, removeCommand(over), { timeoutMs: Math.min(REMOVE_MS, remaining) }).catch(() => null);
      if (answer?.exitCode === 0) {
        // The folder is gone; its rows say so only when the write is confirmed in time (the time that is left of the one budget, and none when the removal took it all), else they stay on the list and the next removal
        // (which finds nothing to remove) says it. A write that is still under way when the time is up may land later: it only says what is true (the machine said the folder is gone)
        // No time left: nothing is written (the write is not even begun)
        if (endsAt - clock() <= 0) incomplete = true;
        else {
          const wrote = await within(() => prisma.computerJobInput.updateMany({ where: { jobId: over, state: { in: LEFT } }, data: { state: 'removed' } }), endsAt - clock());
          if (!wrote.ok) incomplete = true;
        }
      } else incomplete = true;
    }
  }
  // The last page was taken: only a job that is still waiting makes it "not clean" (a backlog of exactly the pages' size is clean)
  if (!incomplete) {
    const last = await within(() => prisma.computerJobInput.findFirst({ where: waiting(), select: { id: true } }), endsAt - clock());
    if (!last.ok || last.value) incomplete = true;
  }
  // A sweep that finished after its time was up is not clean
  return incomplete || endsAt - clock() < 0;
}

/** Folders taken off by one command (the command's length stays small); more go in the next command of the same sweep. */
const STRAY_CHUNK = 40;

/**
 * Takes off the computer every copy folder of Orbit's that no job of this Brick that is still going owns (see `strayListCommand`): a restore from a saved copy of the disk can bring back the folder of a job that ended after the copy was
 * taken, and the database's `removed` says nothing about what is on the machine. In three steps, in this order: the machine says which marked folders it holds, the database says which of those ids are jobs still going (read AFTER the
 * list, so a job that began before its folder was listed is among them), and only the others are removed, by name. A folder that appears later is never taken by this run. Run before a job works on the machine, with a short time of its own.
 * True when the machine answered that nothing of that kind is left.
 */
export async function sweepStrayInputs(
  botId: string,
  provider: { exec: (ref: string, command: string, options?: { timeoutMs?: number }) => Promise<{ exitCode: number; stdout?: string; truncated?: boolean }> },
  ref: string,
  budgetMs: number = 5_000,
  clock: () => number = Date.now
): Promise<boolean> {
  const endsAt = clock() + Math.max(1_000, budgetMs);
  // The time that is left of ONE budget for every part (the list, the look at the jobs, each removal): none of them is given more than is left, and a part that comes back after the time is up is not "nothing left"
  const left = () => endsAt - clock();
  const listed = await provider.exec(ref, strayListCommand(), { timeoutMs: Math.max(1, left()) }).catch(() => null);
  // A listing that was cut short shows only some of the folders: what is not shown is not known to be gone
  if (listed?.exitCode !== 0 || listed.truncated) return false;
  // A listing that came back after the time was up is no answer in time: it is not even read
  if (left() <= 0) return false;
  const names = [...new Set((listed.stdout ?? '').split('\n').map((line) => line.trim()).filter((line) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(line)))];
  if (names.length === 0) return true;
  // The jobs still going are read AFTER the list, and only for as long as the budget lasts: a database that does not answer in time is no answer
  const looked = await within(() => prisma.computerJob.findMany({ where: { id: { in: names }, status: { notIn: ['done', 'stopped', 'failed'] } }, select: { id: true } }), left());
  if (!looked.ok || left() <= 0) return false;
  const going = looked.value;
  const keep = new Set(going.map((job) => job.id));
  const doomed = names.filter((name) => !keep.has(name));
  for (let at = 0; at < doomed.length; at += STRAY_CHUNK) {
    // The time is up: what is not taken is still on the machine, which is not "nothing left"
    if (left() <= 0) return false;
    const answer = await provider.exec(ref, strayRemoveCommand(doomed.slice(at, at + STRAY_CHUNK)), { timeoutMs: left() }).catch(() => null);
    if (answer?.exitCode !== 0) return false;
  }
  // A removal that came back after the time was up has taken what it took, but the sweep as a whole did not finish in its budget
  return left() >= 0;
}
