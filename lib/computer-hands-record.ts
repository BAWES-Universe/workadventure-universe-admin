/**
 * The record of a job the Brick does itself (lib/computer-hands), kept so that a bot server that restarts loses nothing: what the
 * person said and what was said back, how their messages were placed, which files came, what was pressed and where the work stood.
 * The next owner of the job reads it, with the steps still running, and goes on. Commands, their output and file contents are not
 * in it.
 *
 * Append only, numbered by the writer (writing an entry again changes nothing). When the job is over its words go (the database
 * removes them in the statement that ends the job, trigger `computer_jobs_hand_record_gone`); its file facts stay, so a later job
 * of the same Brick for the same person knows what is on the computer and where it came from.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { lockJob } from '@/lib/computer-owner';

/** The most entries one write carries, the most one entry may hold, and the most a job keeps. */
export const RECORD_BATCH = 100;
export const RECORD_ENTRY_BYTES = 64_000;
export const RECORD_MOST = 5_000;
/** One page of a record that is read, and how many file facts of earlier jobs come with the first. */
export const RECORD_PAGE = 500;
export const RECORD_EARLIER = 200;
/** How many of the newest facts are looked through for that many different files. */
const EARLIER_LOOKED = 2_000;
/** What is not words, and outlives its job. */
const FACTS = ['file', 'measured'];

export interface RecordEntry {
  n: number;
  /** When it happened, in milliseconds. */
  at: number;
  kind: string;
  data: Record<string, unknown>;
}

export type RecordRefusal = { ok: false; reason: 'not_found' | 'not_running' | 'superseded' | 'full' };

const over = (status: string) => status === 'done' || status === 'stopped' || status === 'failed';

/** Postgres refuses a NUL and half a surrogate pair in JSON, and would refuse the same entry for ever: neither is kept. */
function clean(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/\u0000/g, '').replace(/\p{Cs}/gu, '\uFFFD');
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [clean(key) as string, clean(inner)]));
  return value;
}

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
        data: entries.map((e) => ({ jobId, n: e.n, at: new Date(e.at), kind: e.kind, data: clean(e.data) as Prisma.InputJsonObject })),
        skipDuplicates: true,
      });
      return { ok: true as const };
    },
    { timeout: 15_000, maxWait: 15_000 },
  );
}

type Kept = { n: number; at: Date; kind: string; data: Prisma.JsonValue };
const shown = (r: Kept): RecordEntry => ({ n: r.n, at: r.at.getTime(), kind: r.kind, data: r.data as Record<string, unknown> });

export interface RecordPage {
  ok: true;
  entries: RecordEntry[];
  /** Ask again after this number for the rest; null when this was the last page. */
  next: number | null;
  /** With the first page: the steps that may still be running, and the file facts of the Brick's earlier jobs for this person. */
  steps: { stepId: string; kind: string; state: string }[];
  earlier: RecordEntry[];
}

/** Newest first in: one `file` fact a path and one `measured` a checksum, so a page written thirty times counts once. */
function newestPerFile(facts: Kept[]): Kept[] {
  const seen = new Set<string>();
  return facts
    .filter((row) => {
      const data = row.data as { path?: unknown; sha256?: unknown };
      const key = `${row.kind}:${String(row.kind === 'file' ? data.path : data.sha256)}`;
      return !seen.has(key) && !!seen.add(key);
    })
    .slice(0, RECORD_EARLIER);
}

/** For the job's owner only: its record in order, a page at a time. */
export async function readRecord(jobId: string, epoch: number, after = 0): Promise<RecordPage | RecordRefusal> {
  const job = await prisma.computerJob.findUnique({ where: { id: jobId }, select: { hands: true, status: true, ownerEpoch: true, botId: true, personId: true } });
  if (!job) return { ok: false, reason: 'not_found' };
  if (job.ownerEpoch !== epoch) return { ok: false, reason: 'superseded' };
  if (!job.hands || over(job.status)) return { ok: false, reason: 'not_running' };
  const rows = await prisma.computerHandRecord.findMany({ where: { jobId, n: { gt: after } }, orderBy: { n: 'asc' }, take: RECORD_PAGE + 1 });
  const page = rows.slice(0, RECORD_PAGE);
  const [steps, earlier] = after
    ? [[], []]
    : await Promise.all([
        prisma.computerHandStep.findMany({ where: { jobId, state: { in: ['running', 'unknown'] } }, orderBy: { seq: 'asc' }, select: { stepId: true, kind: true, state: true } }),
        prisma.computerHandRecord.findMany({ where: { kind: { in: FACTS }, job: { botId: job.botId, personId: job.personId, id: { not: jobId } } }, orderBy: [{ at: 'desc' }, { n: 'desc' }], take: EARLIER_LOOKED }),
      ]);
  return { ok: true, entries: page.map(shown), next: rows.length > RECORD_PAGE ? page[page.length - 1].n : null, steps, earlier: newestPerFile(earlier).reverse().map(shown) };
}
