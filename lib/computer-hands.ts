/**
 * The door for the Brick's own steps on its computer. In one seamless Brick the Brick that chats does the work itself: the
 * computer's terminal, files, browser and screen are its tools, and each use of one is a step that comes through here. No agent
 * works on the computer for such a job (`computer_jobs.hands`).
 *
 * Every step names the job, the owner epoch, the control generation and its own step id. It is admitted under the job's lock, the
 * same one a claim, a pause, a take over and an ending are decided under: an older worker's step, or one decided before the
 * computer changed hands, is refused. A step id is run once: asked again, it answers how that step stands and starts nothing.
 *
 * What is kept: who the step was for, what kind it was, why (`purpose`), how it ended and, for a file, its checksum. Commands, their
 * output and file contents are never kept here or logged; a command's output is only on the computer, and goes when the job ends.
 */
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { settleTurnHold, underTurnHold, wakeIfStopped } from '@/lib/computer';
import { awakeJob, gitLoginFor, liveJob, type Live, type NotLive } from '@/lib/computer-broker';
import { hasFinishIntent, hasPoolCutoff } from '@/lib/computer-faults';
import { lockJob, type EpochSaid } from '@/lib/computer-owner';
import { agentMayAct } from '@/lib/computer-control';
import { extendHoldIn, leaseUntil } from '@/lib/computer-lease';
import { sweepLeftoverInputs, sweepStrayInputs } from '@/lib/computer-inputs';
import { powerTiming } from '@/lib/computer-power';
import type { ComputerProvider } from '@/lib/computer-provider';
import {
  browserCommand,
  checkCommand,
  gateCommand,
  getCommand,
  killCommand,
  neverCommand,
  OUTPUT_KEPT,
  parseReport,
  PICTURE_KEPT,
  putCommands,
  type PutPart,
  runCommand,
  sessionsOf,
  STEP_ID,
  type Report,
} from '@/lib/computer-hands-script';
import { killed } from '@/lib/computer-hands-cut';

/** Sent by a bot server whose Bricks do the work on their computer themselves: on a start, and with its sweep. */
export const HANDS_HEADER = 'x-computer-hands';

/** The most one command may be: it travels inside one shell argument, encoded. */
export const COMMAND_MOST = 60_000;
/** The most one step may write (a larger file is sent in several steps, so one request stays short), and one piece of a file that is read. */
export const PUT_MOST_BYTES = 1024 * 1024;
export const GET_MOST_BYTES = 360_000;

/** How long one request waits for a command before it answers "running": well inside what the proxies between allow. */
const WAIT_MOST_SECONDS = 45;
const FOREGROUND = { usual: 120, most: 900 };
const BACKGROUND = { usual: 1_800, most: 7_200 };
const BROWSER_SECONDS = 90;
/** A step still marked as running after this, that the computer knows nothing of, never started (or what it did cannot be told). */
const LOST_AFTER_MS = 120_000;
const SHORT_MS = 30_000;

type Does = 'nothing' | 'pays' | 'sends' | 'deletes' | 'submits';
/** One action of the browser. A point (`x`, `y`) is in thousandths of the screen. */
export type BrowserAction =
  | { action: 'open'; url: string }
  | { action: 'text' }
  | { action: 'click'; selector?: string; x?: number; y?: number; double?: boolean; does?: Does; approved?: string }
  | { action: 'drag'; x: number; y: number; toX: number; toY: number; does?: Does; approved?: string }
  | { action: 'key'; key: string; does?: Does; approved?: string }
  | { action: 'type'; selector?: string; text: string }
  | { action: 'scroll'; direction?: 'up' | 'down' | 'left' | 'right'; selector?: string; x?: number; y?: number }
  | { action: 'select'; selector: string; text: string }
  | { action: 'upload'; selector: string; path: string; approved?: string }
  | { action: 'tabs' }
  | { action: 'tab'; tab: string }
  | { action: 'look'; phone?: boolean };

export type HandAction =
  /** The computer is made ready: the git login when the job may have one, and nothing left over from jobs that ended. */
  | { kind: 'setup' }
  | { kind: 'run'; command: string; background?: boolean; timeoutSeconds?: number }
  | { kind: 'check'; of: string; waitSeconds?: number }
  | { kind: 'end'; of: string }
  /** `upload`, `offset` and `sha256`: one step's part of a larger file; only the last carries the whole file's checksum. */
  | { kind: 'put'; path: string; data: string; upload?: string; offset?: number; sha256?: string }
  | { kind: 'get'; path: string; offset?: number; length?: number }
  | ({ kind: 'browser' } & BrowserAction);

export interface HandStepInput {
  epoch: number;
  generation: number;
  stepId: string;
  /** What the step is for, so use can be counted by it later. */
  purpose?: string;
  action: HandAction;
}

export type StepState = 'running' | 'done' | 'failed' | 'cut' | 'unknown';

export interface HandStep {
  state: StepState;
  /** The step had been asked for before: nothing was started now. */
  replayed?: true;
  exitCode?: number;
  timedOut?: boolean;
  stdout?: string;
  stderr?: string;
  sha256?: string;
  size?: number;
  data?: string;
  /** setup: the computer has the git login. */
  git?: boolean;
  /** get: there is no such file. */
  missing?: true;
  /** run and browser: it is proven that nothing of it ran, and nothing ever will. */
  never?: true;
}

export type HandStepResult =
  | { ok: true; step: HandStep }
  | { ok: false; reason: NotLive['reason'] | 'starting' | 'control_changed' | 'reused' | 'failed' };

type Provider = Pick<ComputerProvider, 'exec'>;
type Machine = { live: Live; provider: Provider };
type Refused = Extract<HandStepResult, { ok: false }>;

/** What is kept of how a step ended: never what it printed. */
type Outcome = { exitCode?: number; timedOut?: boolean; sha256?: string; size?: number };

type Row = { kind: string; state: string; seq: number; outcome: Prisma.JsonValue; startedAt: Date };

/** The computer, ready for a step of this job: woken if it was left stopped, and with no unproven turn of an earlier job on it. */
async function machineFor(jobId: string, epoch: EpochSaid): Promise<Machine | Refused> {
  let live = await awakeJob(jobId, { epoch });
  if (!live.ok) return live;
  if (await underTurnHold(live.job.botId)) {
    if (!(await settleTurnHold(live.job.botId, jobId))) return { ok: false, reason: 'starting' };
    if ((await wakeIfStopped(live.job.botId, { ms: powerTiming().waitMs, dead: false })) === 'pending') return { ok: false, reason: 'starting' };
    live = await liveJob(jobId, { epoch });
    if (!live.ok) return live;
  }
  return { live: live.job, provider: live.provider };
}

/** The decision that lets a step through, under the job's lock. A step id seen before is answered from its row and takes no number. */
async function admit(jobId: string, input: HandStepInput, argsHash: string): Promise<Refused | { ok: true; row: Row; fresh: boolean }> {
  return prisma.$transaction(
    async (tx) => {
      const job = await lockJob(tx, jobId);
      if (!job) return { ok: false as const, reason: 'not_found' as const };
      if (job.ownerEpoch !== input.epoch) return { ok: false as const, reason: 'superseded' as const };
      if (job.status === 'waiting' && job.control === 'person') return { ok: false as const, reason: 'person_has_it' as const };
      if (job.status !== 'running') return { ok: false as const, reason: 'not_running' as const };
      if (job.control !== 'brick') return { ok: false as const, reason: 'person_has_it' as const };
      // A take over being fenced, or a hand back not yet complete
      if (!(await agentMayAct(job.botId, tx))) return { ok: false as const, reason: 'person_has_it' as const };
      // The computer changed hands since the caller last looked: what it decided may no longer hold, so it reads the job again first
      if (job.controlGeneration !== input.generation) return { ok: false as const, reason: 'control_changed' as const };
      if ((await hasFinishIntent(tx, jobId)) || (await hasPoolCutoff(tx, jobId))) return { ok: false as const, reason: 'finish_pending' as const };
      if (job.prepState !== null || job.stretchStarted === null) return { ok: false as const, reason: 'starting' as const };
      const more = await tx.computerJob.findUniqueOrThrow({ where: { id: jobId }, select: { hands: true, handSeq: true } });
      if (!more.hands) return { ok: false as const, reason: 'not_running' as const };
      await extendHoldIn(tx, jobId, leaseUntil(new Date()));
      const before = await tx.computerHandStep.findUnique({ where: { jobId_stepId: { jobId, stepId: input.stepId } } });
      if (before) return before.argsHash === argsHash ? { ok: true as const, row: before, fresh: false } : { ok: false as const, reason: 'reused' as const };
      const seq = more.handSeq + 1;
      await tx.computerJob.update({ where: { id: jobId }, data: { handSeq: seq } });
      const row = await tx.computerHandStep.create({
        data: { jobId, stepId: input.stepId, personId: job.personId, purpose: input.purpose ?? 'work', kind: input.action.kind, argsHash, seq, ownerEpoch: input.epoch, generation: input.generation },
      });
      return { ok: true as const, row, fresh: true };
    },
    { timeout: 15_000, maxWait: 15_000 },
  );
}

/** Whether the job is still the one the step was admitted for: not stopped, paused, taken over or claimed again since. */
async function stands(jobId: string, input: HandStepInput): Promise<boolean> {
  const job = await prisma.computerJob.findUnique({ where: { id: jobId }, select: { status: true, control: true, controlGeneration: true, ownerEpoch: true } });
  return !!job && job.status === 'running' && job.control === 'brick' && job.controlGeneration === input.generation && job.ownerEpoch === input.epoch;
}

/** Writes how a step ended. One that was unknown may be settled by a later look; one that was cut, done or failed stays so. */
async function settle(jobId: string, stepId: string, state: StepState, outcome: Outcome = {}): Promise<StepState> {
  if (state === 'running') {
    await prisma.computerHandStep.updateMany({ where: { jobId, stepId, state: 'unknown' }, data: { state, endedAt: null } });
    return state;
  }
  const wrote = await prisma.computerHandStep.updateMany({ where: { jobId, stepId, state: { in: ['running', 'unknown'] } }, data: { state, outcome: outcome as Prisma.InputJsonObject, endedAt: new Date() } });
  if (wrote.count === 1) return state;
  const row = await prisma.computerHandStep.findUnique({ where: { jobId_stepId: { jobId, stepId } }, select: { state: true } });
  return (row?.state as StepState | undefined) ?? state;
}

/** What a command's report says of its step. A command that is gone without a result was cut if the job changed under it. */
async function stateOf(report: Report | null, jobId: string, input: HandStepInput): Promise<StepState> {
  if (!report) return 'unknown';
  if (report.hand === 'running' || report.hand === 'done' || report.hand === 'cut' || report.hand === 'failed') return report.hand;
  if (report.hand === 'never') return (await stands(jobId, input)) ? 'failed' : 'cut';
  return (await stands(jobId, input)) ? 'unknown' : 'cut';
}

const said = (report: Report | null): Pick<HandStep, 'exitCode' | 'timedOut' | 'stdout' | 'stderr'> => ({
  ...(report?.exitCode === undefined ? {} : { exitCode: report.exitCode }),
  ...(report?.timedOut ? { timedOut: true } : {}),
  ...(report?.stdout === undefined ? {} : { stdout: report.stdout }),
  ...(report?.stderr === undefined ? {} : { stderr: report.stderr }),
  ...(report?.hand === 'never' ? { never: true as const } : {}),
});

const kept = (report: Report | null): Outcome => ({ ...(report?.exitCode === undefined ? {} : { exitCode: report.exitCode }), ...(report?.timedOut ? { timedOut: true } : {}) });

/** One call to the computer. Null when it could not be made or answered: the command may or may not be running. */
async function call(machine: Machine, command: string, timeoutMs: number): Promise<Report | null | 'no_answer'> {
  try {
    const result = await machine.provider.exec(machine.live.ref, command, { timeoutMs });
    return parseReport(result.stdout);
  } catch (error) {
    console.error('[Computer] A step got no answer from the computer:', error instanceof Error ? error.name : 'unknown');
    return 'no_answer';
  }
}

/** How a step's command stands by a report that was read: written down only when the report says something. */
async function concluded(report: Report | null, jobId: string, input: HandStepInput, stepId: string): Promise<HandStep> {
  // An answer that says nothing settles nothing: the next look finds out
  if (!report) return { state: 'unknown' };
  const state = await settle(jobId, stepId, await stateOf(report, jobId, input), kept(report));
  return { state, ...said(report) };
}

/** Looks at the command of a step (its own, or an earlier one's for `check`) and writes down how it ended. Starts nothing. */
async function lookAt(machine: Machine, jobId: string, input: HandStepInput, stepId: string, row: Row, waitSeconds: number): Promise<HandStep> {
  let report = await call(machine, checkCommand(jobId, stepId, waitSeconds, row.kind === 'browser' ? PICTURE_KEPT : OUTPUT_KEPT), waitSeconds * 1000 + SHORT_MS);
  if (report === 'no_answer') return { state: 'unknown' };
  const open = row.state === 'running' || row.state === 'unknown';
  // Nothing has started it on the computer: it may still be on its way there. After a while it is claimed there, so it never starts, and then it is true that it never ran
  if (open && (report?.hand === 'gone' || report?.hand === 'unstarted')) {
    if (Date.now() - row.startedAt.getTime() < LOST_AFTER_MS) return { state: 'running' };
    report = await call(machine, neverCommand(jobId, stepId), SHORT_MS);
    if (report === 'no_answer') return { state: 'unknown' };
  }
  if (!open) return { state: row.state as StepState, ...((row.outcome as Outcome | null) ?? {}), ...(report?.hand === 'done' || report?.hand === 'lost' || report?.hand === 'never' ? said(report) : {}) };
  return concluded(report, jobId, input, stepId);
}

async function startCommand(machine: Machine, jobId: string, input: HandStepInput, row: Row, spec: { command: string; timeoutSeconds: number; waitSeconds: number; kept: number }): Promise<HandStep> {
  const report = await call(machine, runCommand({ jobId, stepId: input.stepId, seq: row.seq, ...spec }), spec.waitSeconds * 1000 + SHORT_MS);
  // Its row stays "running": asking again looks at the computer and finds out
  if (report === 'no_answer') return { state: 'unknown' };
  if (report?.hand === 'unstarted') return { state: 'running' };
  return concluded(report, jobId, input, input.stepId);
}

async function putFile(machine: Machine, jobId: string, input: HandStepInput, row: Row, path: string, bytes: Buffer, part?: PutPart): Promise<HandStep> {
  const commands = putCommands(jobId, input.stepId, row.seq, path, bytes, part);
  let report: Report | null = null;
  for (const command of commands) {
    const answer = await call(machine, command, SHORT_MS);
    if (answer === 'no_answer') return { state: await settle(jobId, input.stepId, 'unknown') };
    report = answer;
    if (report?.hand !== 'done') return { state: await settle(jobId, input.stepId, report?.hand === 'cut' ? 'cut' : 'failed') };
  }
  const want = part ? part.sha256 : createHash('sha256').update(bytes).digest('hex');
  // A part of a larger file: the file is not there yet
  if (want === undefined) return { state: await settle(jobId, input.stepId, 'done', { size: report?.size }), size: report?.size };
  // "Saved" only for the very bytes that were sent
  if (report?.sha256 !== want) return { state: await settle(jobId, input.stepId, 'failed') };
  const outcome = { sha256: want, size: report.size };
  return { state: await settle(jobId, input.stepId, 'done', outcome), ...outcome };
}

async function getFile(machine: Machine, jobId: string, input: HandStepInput, path: string, offset: number, length: number): Promise<HandStep> {
  const report = await call(machine, getCommand(path, offset, length), SHORT_MS * 2);
  if (report === 'no_answer' || !report) return { state: await settle(jobId, input.stepId, 'unknown') };
  if (report.hand !== 'done') return { state: await settle(jobId, input.stepId, 'failed'), ...(report.hand === 'gone' ? { missing: true as const } : {}) };
  const outcome = { ...(report.sha256 ? { sha256: report.sha256 } : {}), ...(report.size === undefined ? {} : { size: report.size }) };
  return { state: await settle(jobId, input.stepId, 'done', outcome), ...outcome, data: report.data ?? '' };
}

/** Ends one command of this job, with everything it started. */
async function endStep(machine: Machine, jobId: string, stepId: string, seq: number): Promise<boolean> {
  try {
    const gate = await machine.provider.exec(machine.live.ref, gateCommand(jobId, seq, stepId), { timeoutMs: SHORT_MS });
    if (gate.exitCode !== 0) return false;
    return await killed(machine.provider, machine.live.ref, killCommand(jobId, seq, sessionsOf(gate.stdout), stepId), SHORT_MS);
  } catch (error) {
    console.error('[Computer] A step could not be ended:', error instanceof Error ? error.name : 'unknown');
    return false;
  }
}

async function setUp(machine: Machine, jobId: string, input: HandStepInput): Promise<HandStep> {
  const { live, provider } = machine;
  try {
    // Not a step folder: the login carries a key, which must not be left in a file of a command
    const login = await gitLoginFor(jobId, live.generation, new Date(), input.epoch);
    const wrote = await provider.exec(live.ref, login.command, { timeoutMs: SHORT_MS });
    await sweepStrayInputs(live.botId, provider, live.ref);
    await sweepLeftoverInputs(live.botId, provider, live.ref, jobId);
    const git = login.on && wrote.exitCode === 0;
    return { state: await settle(jobId, input.stepId, 'done'), git };
  } catch (error) {
    console.error('[Computer] A computer could not be made ready:', error instanceof Error ? error.name : 'unknown');
    return { state: await settle(jobId, input.stepId, 'unknown') };
  }
}

const clamp = (value: number | undefined, usual: number, most: number): number => Math.min(most, Math.max(1, Math.floor(value ?? usual)));

export async function handStep(jobId: string, input: HandStepInput): Promise<HandStepResult> {
  if (!STEP_ID.test(input.stepId)) return { ok: false, reason: 'failed' };
  const { action } = input;
  if (action.kind === 'put' && action.upload !== undefined && !STEP_ID.test(action.upload)) return { ok: false, reason: 'failed' };
  if ((action.kind === 'check' || action.kind === 'end') && !STEP_ID.test(action.of)) return { ok: false, reason: 'failed' };
  // Only a job whose Brick does its own steps has a door here (asked first, so no computer is woken for another)
  const job = await prisma.computerJob.findUnique({ where: { id: jobId }, select: { hands: true } });
  if (!job) return { ok: false, reason: 'not_found' };
  if (!job.hands) return { ok: false, reason: 'not_running' };

  const machine = await machineFor(jobId, input.epoch);
  if ('ok' in machine) return machine;
  const argsHash = createHash('sha256').update(JSON.stringify(action, Object.keys(action).sort())).digest('hex');
  const admitted = await admit(jobId, input, argsHash);
  if (!admitted.ok) return admitted;
  const { row, fresh } = admitted;
  const done = (step: HandStep): HandStepResult => ({ ok: true, step: fresh ? step : { ...step, replayed: true } });

  // Reading is safe to do again, so it is simply done
  if (action.kind === 'get') return done(await getFile(machine, jobId, input, action.path, Math.max(0, Math.floor(action.offset ?? 0)), clamp(action.length, GET_MOST_BYTES, GET_MOST_BYTES)));
  if (action.kind === 'check') {
    const target = await prisma.computerHandStep.findUnique({ where: { jobId_stepId: { jobId, stepId: action.of } } });
    await settle(jobId, input.stepId, 'done');
    if (!target || (target.kind !== 'run' && target.kind !== 'browser')) return done({ state: 'unknown', missing: true });
    const wait = Math.min(WAIT_MOST_SECONDS, Math.max(0, Math.floor(action.waitSeconds ?? 30)));
    return done(await lookAt(machine, jobId, input, action.of, target, wait));
  }

  if (!fresh) {
    if (action.kind === 'run' || action.kind === 'browser') return done(await lookAt(machine, jobId, input, input.stepId, row, 0));
    const state = row.state === 'running' && Date.now() - row.startedAt.getTime() >= LOST_AFTER_MS ? await settle(jobId, input.stepId, 'unknown') : (row.state as StepState);
    return done({ state, ...((row.outcome as Outcome | null) ?? {}) });
  }

  switch (action.kind) {
    case 'setup':
      return done(await setUp(machine, jobId, input));
    case 'run': {
      const limits = action.background ? BACKGROUND : FOREGROUND;
      const timeoutSeconds = clamp(action.timeoutSeconds, limits.usual, limits.most);
      const waitSeconds = action.background ? 2 : Math.min(WAIT_MOST_SECONDS, timeoutSeconds + 2);
      return done(await startCommand(machine, jobId, input, row, { command: action.command, timeoutSeconds, waitSeconds, kept: OUTPUT_KEPT }));
    }
    case 'browser':
      return done(await startCommand(machine, jobId, input, row, { command: browserCommand(action), timeoutSeconds: BROWSER_SECONDS, waitSeconds: WAIT_MOST_SECONDS, kept: PICTURE_KEPT }));
    case 'put':
      return done(
        await putFile(machine, jobId, input, row, action.path, Buffer.from(action.data, 'base64'), action.upload === undefined ? undefined : { upload: action.upload, offset: action.offset ?? 0, sha256: action.sha256 }),
      );
    case 'end': {
      const target = await prisma.computerHandStep.findUnique({ where: { jobId_stepId: { jobId, stepId: action.of } } });
      if (!target) return done({ state: await settle(jobId, input.stepId, 'failed'), missing: true });
      if (!(await endStep(machine, jobId, action.of, row.seq))) return done({ state: await settle(jobId, input.stepId, 'unknown') });
      // Also one that was marked unknown as its command disappeared under it; one that had finished keeps its result
      await prisma.computerHandStep.updateMany({ where: { jobId, stepId: action.of, state: { in: ['running', 'unknown'] } }, data: { state: 'cut', endedAt: new Date() } });
      return done({ state: await settle(jobId, input.stepId, 'done') });
    }
  }
}
