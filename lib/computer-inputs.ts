import { prisma } from '@/lib/db';
import { removeCommand } from '@/lib/computer-job-files';

/** Cleanup of leftover copies of ended jobs: this many folders in a page, and at most this many pages in one run (more is left for the next job's end and said so). */
const CLEANUP_PAGE = 10;
const CLEANUP_PAGES = 5;

/**
 * Takes the copies of jobs that are over off the computer: only jobs that are over, only their own folders. Taken in bounded pages until none is left, so a backlog of more than one page is not reported as
 * clean; a folder that could not be removed keeps its rows (it is tried again at the next job's end or ask) and is not asked again in this run, so a failing machine never makes this loop.
 * Returns true when some copy is still left.
 */
export async function sweepLeftoverInputs(botId: string, provider: { exec: (ref: string, command: string, options?: { timeoutMs?: number }) => Promise<{ exitCode: number }> }, ref: string, exceptJobId: string): Promise<boolean> {
  let incomplete = false;
  const tried: string[] = [];
  for (let page = 0; page < CLEANUP_PAGES; page++) {
    const left = await prisma.computerJobInput.findMany({
      where: { state: { in: ['pending', 'copying', 'copied', 'failed'] }, job: { botId, status: { in: ['done', 'stopped', 'failed'] }, id: { notIn: [exceptJobId, ...tried] } } },
      select: { jobId: true },
      distinct: ['jobId'],
      take: CLEANUP_PAGE,
    });
    if (left.length === 0) break;
    for (const { jobId: over } of left) {
      tried.push(over);
      const answer = await provider.exec(ref, removeCommand(over), { timeoutMs: 30_000 }).catch(() => null);
      if (answer?.exitCode === 0) await prisma.computerJobInput.updateMany({ where: { jobId: over, state: { in: ['pending', 'copying', 'copied', 'failed'] } }, data: { state: 'removed' } });
      else incomplete = true;
    }
    if (page === CLEANUP_PAGES - 1) incomplete = true;
  }
  return incomplete;
}
