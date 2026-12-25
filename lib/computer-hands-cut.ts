/**
 * Ending the Brick's steps on its computer (lib/computer-hands): Stop, Pause, take over, and the job's own end all come here.
 * Kept apart from the door itself so the places that end a job can call it without the door's imports.
 *
 * WHAT TO END is decided with the decision itself: the database writes `hand_cut_to = hand_seq` in the very statement that stops,
 * pauses, ends or hands over a job (trigger `computer_jobs_hand_cut`). A cut ends the steps up to that number and never past it, so
 * one that comes late never touches what was started after a Resume. A job with `hand_cut_to` above `hand_cut_seq` still has steps
 * nobody has proved ended.
 *
 * A step is only ever ended on a machine that is already working: nothing here wakes one. What could not be ended is left for the sweep.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { gateCommand, killCommand, sessionsOf, tidyCommand } from '@/lib/computer-hands-script';
import type { ComputerProvider } from '@/lib/computer-provider';

/** A machine that is working now, or null. */
export type HandsReach = (botId: string) => Promise<{ ref: string; provider: Pick<ComputerProvider, 'exec'> } | null>;

const GATE_MS = 15_000;
const KILL_MS = 30_000;

/** Runs the kill as root and then as the normal user (who alone can read the agent's processes on a real computer). True when both find nothing left. */
export async function killed(provider: Pick<ComputerProvider, 'exec'>, ref: string, command: string, timeoutMs: number): Promise<boolean> {
  let clean = true;
  for (const user of ['root', undefined] as const) {
    const answer = await provider.exec(ref, command, { ...(user ? { user } : {}), timeoutMs });
    if (answer.exitCode !== 0 || !/(?:^|\n)left=0(?:\n|$)/.test(answer.stdout)) clean = false;
  }
  return clean;
}

/** Ends the steps of one job up to the number decided for it. True when the computer proved nothing of them is left (or there was nothing to end). */
async function cutJob(botId: string, jobId: string, reach: HandsReach): Promise<boolean> {
  const job = await prisma.computerJob.findUnique({ where: { id: jobId }, select: { handCutTo: true, handCutSeq: true } });
  if (!job || job.handCutTo <= job.handCutSeq) return true;
  const seq = job.handCutTo;
  const machine = await reach(botId);
  if (!machine) return false;
  const gate = await machine.provider.exec(machine.ref, gateCommand(jobId, seq), { timeoutMs: GATE_MS });
  if (gate.exitCode !== 0 || !gate.stdout.includes('gate=ok')) return false;
  if (!(await killed(machine.provider, machine.ref, killCommand(jobId, seq, sessionsOf(gate.stdout)), KILL_MS))) return false;
  await prisma.$transaction([
    prisma.computerHandStep.updateMany({ where: { jobId, seq: { lte: seq }, state: { in: ['running', 'unknown'] } }, data: { state: 'cut', endedAt: new Date() } }),
    prisma.computerJob.updateMany({ where: { id: jobId, handCutSeq: { lt: seq } }, data: { handCutSeq: seq } }),
  ]);
  return true;
}

/**
 * Decides that everything admitted so far on a Brick's computer is to be ended, whatever state its jobs are in: for the fence, which
 * stops everything on the machine that is not the computer's own.
 */
export async function closeHandSteps(botId: string): Promise<void> {
  try {
    await prisma.$executeRaw(Prisma.sql`UPDATE "computer_jobs" SET "hand_cut_to" = "hand_seq" WHERE "bot_id" = ${botId} AND "hands" AND "hand_seq" > "hand_cut_to"`);
  } catch (error) {
    console.error('[Computer] Could not close the Brick’s steps:', error instanceof Error ? error.message : 'unknown');
  }
}

/** Ends what was decided to end of the steps of a Brick's jobs (of one job, when it is named). Never throws. */
export async function cutHandSteps(botId: string, reach: HandsReach, jobId?: string): Promise<void> {
  try {
    const jobs = await prisma.computerJob.findMany({ where: { botId, hands: true, handCutTo: { gt: 0 }, ...(jobId ? { id: jobId } : {}) }, select: { id: true, handCutTo: true, handCutSeq: true } });
    for (const job of jobs) {
      if (job.handCutTo <= job.handCutSeq) continue;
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
 * Every job with steps that were decided to end and are not proved ended, whatever it is doing now: a server that stopped between the
 * decision and the cut, or a computer that did not answer. Only machines that are working; the one tried longest ago goes first, so a
 * computer that keeps failing never holds the others back.
 */
export async function sweepHandSteps(reach: HandsReach, batch: number): Promise<void> {
  const rows = await prisma.$queryRaw<Array<{ id: string; bot_id: string }>>(Prisma.sql`
    SELECT j."id", j."bot_id" FROM "computer_jobs" j JOIN "brick_computers" c ON c."bot_id" = j."bot_id"
    WHERE j."hands" AND j."hand_cut_to" > j."hand_cut_seq" AND c."machine" = 'working'
    ORDER BY j."hand_cut_tried" ASC NULLS FIRST, j."id"
    LIMIT ${batch}`);
  for (const row of rows) {
    await prisma.computerJob.updateMany({ where: { id: row.id }, data: { handCutTried: new Date() } });
    await cutHandSteps(row.bot_id, reach, row.id);
  }
}
