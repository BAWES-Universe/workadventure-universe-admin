import { prisma } from '@/lib/db';
import { removeCommand } from '@/lib/computer-job-files';

/** Cleanup of leftover copies of ended jobs: this many folders in a page, and at most this many pages in one run (more is left for the next job's end and said so). */
const CLEANUP_PAGE = 10;
const CLEANUP_PAGES = 5;
/** One removal may take the machine this long (a folder that cannot be removed in time stays on the list). */
const REMOVE_MS = 30_000;
/** The whole sweep stops at this time (only what is not tried yet is left, for the next job's end): the end of a job and a bring never wait for a backlog on a machine that does not answer. */
export const SWEEP_BUDGET_MS = 15_000;

const LEFT = ['pending', 'copying', 'copied', 'failed'];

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
    const left = await prisma.computerJobInput.findMany({ where: waiting(), select: { jobId: true }, distinct: ['jobId'], take: CLEANUP_PAGE });
    if (left.length === 0) return incomplete;
    for (const { jobId: over } of left) {
      const remaining = endsAt - clock();
      // The time is up: what is not tried stays for the next job's end
      if (remaining <= 0) return true;
      tried.push(over);
      const answer = await provider.exec(ref, removeCommand(over), { timeoutMs: Math.max(1_000, Math.min(REMOVE_MS, remaining)) }).catch(() => null);
      if (answer?.exitCode === 0) await prisma.computerJobInput.updateMany({ where: { jobId: over, state: { in: LEFT } }, data: { state: 'removed' } });
      else incomplete = true;
    }
  }
  // The last page was taken: only a job that is still waiting makes it "not clean" (a backlog of exactly the pages' size is clean)
  if (!incomplete && (await prisma.computerJobInput.findFirst({ where: waiting(), select: { id: true } }))) incomplete = true;
  return incomplete;
}
