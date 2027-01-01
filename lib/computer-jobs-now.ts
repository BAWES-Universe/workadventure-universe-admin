import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { cleanStepLabel } from '@/lib/computer-redact';
import { PREVIOUS_ATTEMPT, previousAttemptId, screenHeldByPerson } from '@/lib/computer-values';
import { endingFacts, effectsOf, fileNameOf, filesMadeBy, outwardOf, type ReportEffect } from '@/lib/computer-report';
import { handedPathsOf } from '@/lib/computer-file-cards';
import { shownName } from '@/lib/computer-job-files';

/**
 * What a Brick is told, with every message of its owner, about the jobs on its own computer (the Brick chat audit, 26 Nov, findings 3 and 4): the jobs that are working, waiting for
 * the person or in line now, and the few that ended lately with how they ended and what they left. Read fresh from Orbit's own record, never from the chat: a Brick that only saw
 * the jobs still going said "there was no job" about one that had finished, and spoke of a second job that was never started.
 *
 * What it says is only what the record proves: the state, the step the runner reported (cleaned as the page shows it), the files the job handed over or that appeared while it ran
 * (names only), what it sent, filled in, submitted or paid (where only, never what), and for a job that could not go on the one sentence it gave, cleaned of links and markup. IDs are only for the bot server to reconcile attempts, never for the model. No price or machine. Reads only: it never makes or wakes anything.
 */

/** The most ended jobs told, newest first. */
export const JOBS_NOW_ENDED_MAX = 3;
/** Ended jobs older than this are not told: the person moved on. */
export const JOBS_NOW_ENDED_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;
/** The most file names told for one ended job. */
export const JOBS_NOW_FILES_MAX = 5;

export interface LiveJobNow {
  id: string;
  continuesJobId: string | null;
  title: string;
  /** running: it has the computer now. waiting: it waits for the person (`waitingFor`). queued: it has not started, or it is paused (`queuedFor`). */
  status: 'running' | 'waiting' | 'queued';
  queuedFor: string | null;
  waitingFor: string | null;
  /** A person can use the screen only once control has finished changing hands. */
  screenHeldByPerson: boolean;
  control: 'brick' | 'person';
  stepDone: number;
  stepTotal: number | null;
  stepLabel: string | null;
  askedAt: Date;
  startedAt: Date | null;
  /** It has the computer on record but the computer is still waking: nothing of it has run yet. Only ever there when true. */
  starting?: true;
  /**
   * The chat files this job was given, by name, and where each is: `there` (copied onto its computer), `copying` (not there yet) or `failed` (never got there).
   * Empty when none was, so a Brick never says its computer has a file it was not sent, or one that has not arrived.
   */
  brought: Array<{ name: string; state: 'there' | 'copying' | 'failed' }>;
}

export interface EndedJobNow {
  id: string;
  continuesJobId: string | null;
  title: string;
  status: 'done' | 'failed' | 'stopped';
  /** Why it stopped, in Orbit's words (person, allowance, pool, off, deleted, error, unanswered, rule), or null (a job that finished, or a failure the computer gave). */
  endedBy: string | null;
  endedAt: Date | null;
  /** The files it handed over and the ones that appeared while it ran, by name only. */
  files: string[];
  /** The chat files that reached the job's computer, and those meant for it that never did, by name. */
  brought: string[];
  missed: string[];
  /** For a job that could not go on: the one sentence it gave, cleaned. Null otherwise. */
  why: string | null;
  /** What reached a site, or was tried and is not known, as the report says it (kind, state, where). Empty when nothing went out. */
  wentOut: ReportEffect[];
  /** Sending or paying was part of the job (the same test as the report): only then is "nothing was sent or paid" worth saying when they ask. */
  outward: boolean;
}

export interface JobsNow {
  live: LiveJobNow[];
  ended: EndedJobNow[];
}

const LIVE = ['running', 'waiting', 'queued'];

/** The jobs of `personId` on `botId` now: the live ones in the order the line takes them, then the latest few that ended (within a week), newest first. */
export async function jobsNow(botId: string, personId: string, now: Date = new Date()): Promise<JobsNow> {
  // Both lists from one snapshot: a job that ends between two reads must not show as both working and finished
  const [liveRows, endedRows, computer] = await prisma.$transaction(
    [
      prisma.computerJob.findMany({
        where: { botId, personId, status: { in: LIVE } },
        orderBy: [{ queueRank: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, continues: PREVIOUS_ATTEMPT, title: true, status: true, queuedFor: true, waitingFor: true, control: true, stepDone: true, stepTotal: true, stepLabel: true, createdAt: true, startedAt: true, stretchStarted: true, secondsRun: true, secondsBilled: true, turnSeenAt: true, inputs: { select: { name: true, state: true }, orderBy: { createdAt: 'asc' } } },
      }),
      prisma.computerJob.findMany({
        where: { botId, personId, status: { in: ['done', 'failed', 'stopped'] }, endedAt: { gte: new Date(now.getTime() - JOBS_NOW_ENDED_WITHIN_MS) } },
        orderBy: [{ endedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        take: JOBS_NOW_ENDED_MAX,
        select: {
          id: true,
          continues: PREVIOUS_ATTEMPT,
          secondsRun: true,
          title: true,
          status: true,
          endedBy: true,
          endedAt: true,
          endNote: true,
          writes: true,
          endFiles: true,
          startFiles: true,
          waitingFor: true,
          endWaitingFor: true,
          outwardStep: true,
          effects: { select: { effectKey: true, kind: true, state: true, evidence: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
          inputs: { select: { name: true, copiedAt: true, arrivedBeforeAt: true }, orderBy: { createdAt: 'asc' } },
        },
      }),
      prisma.brickComputer.findUnique({ where: { botId }, select: { controlState: true } }),
    ],
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  // A job that holds the computer comes first, as the bar shows it
  const holding = (status: string) => (status === 'running' || status === 'waiting' ? 0 : 1);
  const live: LiveJobNow[] = liveRows
    .map((row, at) => ({ row, at }))
    .sort((a, b) => holding(a.row.status) - holding(b.row.status) || a.at - b.at)
    .map(({ row }) => ({
      id: row.id,
      continuesJobId: previousAttemptId(row.continues, botId, personId),
      screenHeldByPerson: screenHeldByPerson(row, computer?.controlState),
      title: row.title,
      status: row.status as LiveJobNow['status'],
      queuedFor: row.status === 'queued' ? row.queuedFor : null,
      waitingFor: row.status === 'waiting' ? row.waitingFor : null,
      control: row.control === 'person' ? 'person' : 'brick',
      stepDone: row.stepDone,
      stepTotal: row.stepTotal,
      stepLabel: cleanStepLabel(row.stepLabel),
      askedAt: row.createdAt,
      startedAt: row.startedAt,
      // A job is put on the computer as `running` before the computer is up, and its stretch starts only once it is (`markReady`). A pause or a resume sets the stretch and its seconds back, never what was billed or a turn seen
      ...(row.status === 'running' && row.control !== 'person' && !row.stretchStarted && row.secondsRun === 0 && row.stepDone === 0 && row.secondsBilled === 0 && !row.turnSeenAt ? { starting: true as const } : {}),
      brought: row.inputs.flatMap((one) => {
        const name = fileNameOf(shownName(one.name));
        // `removed` on a job still going: taken off with the job's folder, so its computer does not have it
        return name ? [{ name, state: one.state === 'copied' ? ('there' as const) : one.state === 'failed' || one.state === 'removing' || one.state === 'dropped' || one.state === 'removed' ? ('failed' as const) : ('copying' as const) }] : [];
      }),
    }));
  const handedRows =
    endedRows.length === 0
      ? []
      : await prisma.computerJobFile.findMany({ where: { jobId: { in: endedRows.map((row) => row.id) } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { jobId: true, name: true } });
  const handedPaths = await handedPathsOf(endedRows.map((row) => row.id));
  const facts = await endingFacts(endedRows);
  const ended: EndedJobNow[] = endedRows.map((row) => {
    const files: string[] = [];
    for (const one of handedRows) {
      if (one.jobId !== row.id) continue;
      const name = fileNameOf(one.name);
      if (name && !files.includes(name)) files.push(name);
    }
    if (row.status === 'done' && row.writes) {
      for (const name of filesMadeBy(row.endFiles, row.startFiles, new Set(handedPaths.get(row.id) ?? []))) if (!files.includes(name)) files.push(name);
    }
    return {
      id: row.id,
      continuesJobId: previousAttemptId(row.continues, botId, personId),
      title: row.title,
      status: row.status as EndedJobNow['status'],
      endedBy: row.endedBy,
      endedAt: row.endedAt,
      files: files.slice(0, JOBS_NOW_FILES_MAX),
      brought: row.inputs.filter((one) => one.copiedAt !== null || one.arrivedBeforeAt !== null).map((one) => fileNameOf(shownName(one.name))).filter((name): name is string => !!name),
      missed: row.inputs.filter((one) => one.copiedAt === null && one.arrivedBeforeAt === null).map((one) => fileNameOf(shownName(one.name))).filter((name): name is string => !!name),
      why: facts.get(row.id)?.why ?? null,
      wentOut: effectsOf(row),
      outward: outwardOf(row),
    };
  });
  return { live, ended };
}
