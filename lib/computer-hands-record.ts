/**
 * The record of a job the Brick does itself (lib/computer-hands), kept so that a bot server that restarts loses nothing: what the
 * person said and what was said back, how their messages were placed, which files came, what was pressed and where the work stood.
 * The next owner of the job reads it, with the job's steps, and goes on. Commands, their output and file contents are not in it.
 *
 * Append only, numbered by the writer (writing an entry again changes nothing), and gone when the job is over (the database removes it
 * in the statement that ends the job, trigger `computer_jobs_hand_record_gone`).
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { lockJob } from '@/lib/computer-owner';

/** The most entries one write carries, the most one entry may hold, and the most a job keeps. */
export const RECORD_BATCH = 100;
export const RECORD_ENTRY_BYTES = 64_000;
export const RECORD_MOST = 5_000;

export interface RecordEntry {
  n: number;
  /** When it happened, in milliseconds. */
  at: number;
  kind: string;
  data: Record<string, unknown>;
}

export type RecordRefusal = { ok: false; reason: 'not_found' | 'not_running' | 'superseded' | 'full' };

const over = (status: string) => status === 'done' || status === 'stopped' || status === 'failed';

export async function writeRecord(jobId: string, epoch: number, entries: RecordEntry[]): Promise<{ ok: true } | RecordRefusal> {
  return prisma.$transaction(
    async (tx) => {
      const job = await lockJob(tx, jobId);
      if (!job) return { ok: false as const, reason: 'not_found' as const };
      if (job.ownerEpoch !== epoch) return { ok: false as const, reason: 'superseded' as const };
      const more = await tx.computerJob.findUniqueOrThrow({ where: { id: jobId }, select: { hands: true } });
      if (!more.hands || over(job.status)) return { ok: false as const, reason: 'not_running' as const };
      if ((await tx.computerHandRecord.count({ where: { jobId } })) + entries.length > RECORD_MOST) return { ok: false as const, reason: 'full' as const };
      await tx.computerHandRecord.createMany({
        data: entries.map((e) => ({ jobId, n: e.n, at: new Date(e.at), kind: e.kind, data: e.data as Prisma.InputJsonObject })),
        skipDuplicates: true,
      });
      return { ok: true as const };
    },
    { timeout: 15_000, maxWait: 15_000 },
  );
}

/** For the job's owner only: its record in order, and how each of its steps stands. */
export async function readRecord(jobId: string, epoch: number): Promise<{ ok: true; entries: RecordEntry[]; steps: { stepId: string; kind: string; state: string }[] } | RecordRefusal> {
  const job = await prisma.computerJob.findUnique({ where: { id: jobId }, select: { hands: true, status: true, ownerEpoch: true } });
  if (!job) return { ok: false, reason: 'not_found' };
  if (job.ownerEpoch !== epoch) return { ok: false, reason: 'superseded' };
  if (!job.hands || over(job.status)) return { ok: false, reason: 'not_running' };
  const [rows, steps] = await Promise.all([
    prisma.computerHandRecord.findMany({ where: { jobId }, orderBy: { n: 'asc' } }),
    prisma.computerHandStep.findMany({ where: { jobId }, orderBy: { seq: 'asc' }, select: { stepId: true, kind: true, state: true } }),
  ]);
  return { ok: true, entries: rows.map((r) => ({ n: r.n, at: r.at.getTime(), kind: r.kind, data: r.data as Record<string, unknown> })), steps };
}
