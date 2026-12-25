/**
 * Ending the Brick's steps on its computer (lib/computer-hands): Stop, Pause, take over, and the job's own end all come here.
 * Kept apart from the door itself so the places that end a job can call it without the door's imports.
 *
 * A step is only ever ended on a machine that is already working: nothing here wakes one. What could not be ended is left for the
 * sweep (`hand_cut_seq` behind `hand_seq`).
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { lockJob } from '@/lib/computer-owner';
import { gateCommand, killCommand, sessionsOf, tidyCommand } from '@/lib/computer-hands-script';
import type { ComputerProvider } from '@/lib/computer-provider';

/** A machine that is working now, or null. */
export type HandsReach = (botId: string) => Promise<{ ref: string; provider: Pick<ComputerProvider, 'exec'> } | null>;

const GATE_MS = 15_000;
const KILL_MS = 30_000;

/**
 * Ends every step of one job that was admitted so far, with everything it started. True when the computer proved nothing of them is
 * left (or the job never ran one).
 */
async function cutJob(botId: string, jobId: string, reach: HandsReach): Promise<boolean> {
  // The number is read under the job's row lock: every step admitted before this is at or under it, and every one after it is admitted by a job that changed since
  const seq = await prisma.$transaction(async (tx) => {
    if (!(await lockJob(tx, jobId))) return null;
    const row = await tx.computerJob.findUnique({ where: { id: jobId }, select: { handSeq: true } });
    return row?.handSeq ?? null;
  });
  if (seq === null || seq === 0) return true;
  const machine = await reach(botId);
  if (!machine) return false;
  const gate = await machine.provider.exec(machine.ref, gateCommand(jobId, seq), { timeoutMs: GATE_MS });
  if (gate.exitCode !== 0 || !gate.stdout.includes('gate=ok')) return false;
  const killed = await machine.provider.exec(machine.ref, killCommand(jobId, seq, sessionsOf(gate.stdout)), { user: 'root', timeoutMs: KILL_MS });
  if (killed.exitCode !== 0 || !/(?:^|\n)left=0(?:\n|$)/.test(killed.stdout)) return false;
  await prisma.$transaction([
    prisma.computerHandStep.updateMany({ where: { jobId, seq: { lte: seq }, state: 'running' }, data: { state: 'cut', endedAt: new Date() } }),
    prisma.computerJob.updateMany({ where: { id: jobId, handCutSeq: { lt: seq } }, data: { handCutSeq: seq } }),
  ]);
  return true;
}

/** Ends the steps of a Brick's jobs done with its computer as their own tools (of one job, when it is named). Never throws. */
export async function cutHandSteps(botId: string, reach: HandsReach, jobId?: string): Promise<void> {
  try {
    const jobs = await prisma.computerJob.findMany({ where: { botId, hands: true, handSeq: { gt: 0 }, ...(jobId ? { id: jobId } : {}) }, select: { id: true, handSeq: true, handCutSeq: true, status: true, control: true } });
    for (const job of jobs) {
      // A job that is over and proven clean has nothing left; one still going may have started something since
      if (job.handCutSeq >= job.handSeq && job.status !== 'running' && job.status !== 'waiting') continue;
      if (!(await cutJob(botId, job.id, reach))) console.error('[Computer] A step could not be proved ended yet; the sweep tries again');
    }
  } catch (error) {
    console.error('[Computer] Could not end the Brick’s steps:', error instanceof Error ? error.message : 'unknown');
  }
}

/** The output of an ended job's steps leaves the computer (its gate stays, so nothing still on its way runs). Never throws. */
export async function tidyHandSteps(botId: string, jobId: string, reach: HandsReach): Promise<void> {
  try {
    const machine = await reach(botId);
    if (machine) await machine.provider.exec(machine.ref, tidyCommand(jobId), { timeoutMs: GATE_MS });
  } catch (error) {
    console.error('[Computer] Could not clear the folders of a job’s steps:', error instanceof Error ? error.message : 'unknown');
  }
}

/**
 * Jobs that are no longer Brick's to work (over, in line or paused, or in a person's hands) with a step nobody has proved ended: a
 * server that stopped between the decision and the cut, or a computer that did not answer. Only machines that are working.
 */
export async function sweepHandSteps(reach: HandsReach, batch: number): Promise<void> {
  const rows = await prisma.$queryRaw<Array<{ id: string; bot_id: string }>>(Prisma.sql`
    SELECT j."id", j."bot_id" FROM "computer_jobs" j JOIN "brick_computers" c ON c."bot_id" = j."bot_id"
    WHERE j."hands" AND j."hand_seq" > j."hand_cut_seq" AND c."machine" = 'working'
      AND (j."status" IN ('done', 'stopped', 'failed', 'queued') OR j."control" = 'person')
    LIMIT ${batch}`);
  for (const row of rows) await cutHandSteps(row.bot_id, reach, row.id);
}
