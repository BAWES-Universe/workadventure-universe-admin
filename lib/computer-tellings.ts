import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { heldRoom, memberAllowance } from '@/lib/meter-allowance';
import { runningExtra } from '@/lib/meter-grants';
import { getMeterSettings } from '@/lib/meter';
import { monthOf } from '@/lib/meter-values';

/**
 * What Brick tells the person about a job that their month of computer time, or a spending limit they set, paused (piece 3 of the computer job controls), kept as rows
 * (computer_job_tellings) written in the SAME transaction as the change they are about, and said once each under their own key, the way a report back is:
 *  - `paused`: "I paused “<title>”: this month's computer time is used up…" (why `allowance`) or "…it reached the spending limit you set…" (why `rule`). Once per pause.
 *  - `carried_on`: "I'm carrying on with “<title>”." Once, when it carries on by itself.
 *  - `can_carry_on`: "“<title>” can carry on now. Want me to?" Once per pause, when more time arrived but something about the job changed while it waited, so it does not carry on by itself.
 *  - `back_in_line` (GPT round 6, finding 5): "“<title>” is back in line. It carries on by itself when its turn comes." Once per pause, when more arrived and the pause is over but the job is queued behind another
 *    job or every computer is busy. `carried_on` then comes only in the write that sets the job running (never while it waits in line).
 *  - `screen_back` (8 Dec): "You closed my screen, so I took it back and carried on with “<title>”. Tap Take over any time." Once per automatic hand back (the person left the screen and it did not come back in time).
 *  - `reminder` (8 Dec): "“<title>” is still waiting for you." Once per wait, halfway through the wait a super admin set for a job nobody has answered.
 *  - `month_low`: "most of this month's computer time is used…" Once a month for each person, after a piece of their work ends (the usage screens approved 25 Dec).
 * The person's own Pause, Resume, Cancel and Stop are never told back to them (they just did it). Orbit never speaks in a chat: the bot server reads these with the reports
 * (it must say it understands the kinds) and says each one; no number and no price is ever in them.
 */

export const TELLING_KINDS = ['paused', 'carried_on', 'can_carry_on', 'back_in_line', 'screen_back', 'reminder', 'month_low'] as const;
export type TellingKind = (typeof TELLING_KINDS)[number];

/** Writes one thing to tell, in the caller's transaction (which holds the job's row lock: the sequence is read and written under it). */
export async function tellIn(tx: Prisma.TransactionClient, jobId: string, kind: TellingKind, why: 'allowance' | 'rule' | null, now: Date, extra: { /** The pause took the screen back from the person */ heldScreen?: boolean } = {}): Promise<number> {
  const last = await tx.computerJobTelling.aggregate({ where: { jobId }, _max: { seq: true } });
  const seq = (last._max.seq ?? 0) + 1;
  await tx.computerJobTelling.create({ data: { jobId, seq, kind, why, heldScreen: !!extra.heldScreen, createdAt: now } });
  return seq;
}

/**
 * The one warning before a month of computer time runs out: written once a month for each person, when work of theirs ends with nine tenths of the month used and
 * room to start still left (with no room left, the pause says it). It names no amount. True when it was written.
 */
export async function warnMonthLow(jobId: string, roomMicros: number, now: Date = new Date()): Promise<boolean> {
  const job = await prisma.computerJob.findUnique({ where: { id: jobId }, select: { personId: true } });
  if (!job) return false;
  const state = await memberAllowance(job.personId, now, await getMeterSettings());
  if (!state || state.unlimited || state.leftMicros === null) return false;
  const extra = await runningExtra(job.personId, now);
  const total = state.baseMicros * (extra?.multiplier ?? 1) + state.creditTotalMicros;
  const left = state.leftMicros - (await heldRoom(job.personId, now));
  if (total <= 0 || left > total / 10 || left < roomMicros) return false;
  return prisma.$transaction(async (tx) => {
    // Two pieces of their work ending together take turns here, so the month's warning is written once
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`month_low:${job.personId}`}))`;
    const told = await tx.computerJobTelling.count({ where: { kind: 'month_low', createdAt: { gte: monthOf(now).start }, job: { personId: job.personId } } });
    if (told > 0) return false;
    await tx.$queryRaw`SELECT id FROM computer_jobs WHERE id = ${jobId} FOR UPDATE`;
    await tellIn(tx, jobId, 'month_low', null, now);
    return true;
  });
}

/**
 * A digest of the Apps the Brick has now and what it may do with each (never the Apps, their keys or their settings themselves): a job the month or a limit paused carries on by
 * itself only while this is the same as at its pause. An App added, taken away, switched off, connected to another account or set to do more or less makes it different.
 */
export async function grantsPrintIn(db: Pick<Prisma.TransactionClient, 'botMcpServer'>, botId: string): Promise<string> {
  const rows = await db.botMcpServer.findMany({
    where: { botId, enabled: true },
    select: { id: true, connectionId: true, lookUpSetting: true, makeSetting: true, changeSetting: true, deleteSendSetting: true },
  });
  const lines = rows.map((row) => [row.id, row.connectionId ?? '', row.lookUpSetting, row.makeSetting, row.changeSetting, row.deleteSendSetting].join('|')).sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** One thing for Brick to say about a paused job, as the reports list carries it. */
export interface Telling {
  jobId: string;
  seq: number;
  kind: TellingKind;
  why: 'allowance' | 'rule' | null;
  /** The pause took the screen back from the person: Brick says the held-screen line in place of the usual one */
  heldScreen: boolean;
  createdAt: Date;
}

/**
 * The things still to tell, oldest first. One that is no longer true by now is marked stale and never offered: a `paused` or `can_carry_on` for a job that is no longer paused
 * by its month or a limit (it carried on, the person resumed or cancelled it, it ended), and anything about a job that ended (its ending is told instead), or that a newer telling
 * of the same job replaced. Nothing is said about a job of a Brick that was deleted.
 */
export async function tellingsToTell(limit: number, now: Date, kinds?: readonly TellingKind[]): Promise<Telling[]> {
  // The kinds the caller understands are chosen BEFORE the limit is applied: an older telling of a kind it does not accept would otherwise take the only place of a newer one it does, and it can never
  // be acknowledged by this caller, so it would take that place at every poll (CodeRabbit N11 on #1025). A newer telling of ANY kind still makes an older one stale (below)
  if (kinds && kinds.length === 0) return [];
  const cap = Math.max(1, Math.min(limit, 200));
  const out: Telling[] = [];
  // Rows that were looked at and left pending (a `screen_back` held back while its computer returns) take no place of the batch: the next page is read past them, so a newer telling that can be said is never
  // kept behind them (CodeRabbit on #1085). Rows made stale are gone from the query by themselves, so each page is "the unseen ones" and no offset is used
  const seen: string[] = [];
  for (let page = 0; page < 20 && out.length < cap; page++) {
    const open = await prisma.computerJobTelling.findMany({
      where: {
        toldAt: null,
        undeliverableAt: null,
        staleAt: null,
        job: { bot: { deletedAt: null } },
        // A `screen_back` whose computer is still going back is neither offered nor made stale: it is left out BEFORE the page is taken, so a crowd of them never fills every page and hides a newer telling
        NOT: { kind: 'screen_back', job: { bot: { computer: { is: { controlState: 'returning' } } } } },
        ...(kinds ? { kind: { in: [...kinds] } } : {}),
        ...(seen.length > 0 ? { id: { notIn: seen } } : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { jobId: 'asc' }, { seq: 'asc' }],
      take: cap,
      include: { job: { select: { status: true, queuedFor: true, pausedWhy: true, pausedAt: true, control: true, stretchStarted: true, bot: { select: { computer: { select: { controlState: true } } } } } } },
    });
    if (open.length === 0) break;
    for (const one of open) {
      if (out.length >= cap) break;
      seen.push(one.id);
      // A newer telling replaces this one when it is of the older kinds (each says the state of the job as it was) or of the same kind. `reminder` and `screen_back` say something of their
      // own and replace nothing else: a reminder written while a `carried_on` waited unsaid would otherwise make it stale for good, though the job is still on the machine
      const newer = await prisma.computerJobTelling.count({ where: { jobId: one.jobId, seq: { gt: one.seq }, OR: [{ kind: { notIn: ['reminder', 'screen_back', 'month_low'] } }, { kind: one.kind }] } });
      const job = one.job;
      // `screen_back` is written when the hand back begins and is true once the job is Brick's again: while the computer is still going back (`returning`) it is neither offered nor made stale (the sweep finishes a return whose leader died)
      if (one.kind === 'screen_back' && job.bot?.computer?.controlState === 'returning') continue;
      const ended = job.status === 'done' || job.status === 'stopped' || job.status === 'failed';
      const limitPaused = job.status === 'queued' && job.queuedFor === 'paused' && (job.pausedWhy === 'allowance' || job.pausedWhy === 'rule');
      // `back_in_line` is true while the job waits in line (not paused); `carried_on` while it is not paused again; the others while the month or a limit still holds it
      const inLine = job.status === 'queued' && job.queuedFor !== 'paused';
      // `carried_on` is untrue for EVERY pause, not only the month's or a limit's: a person who pauses the job again after it went back in line makes no newer telling, and "I'm carrying on" must not be said of a job they just paused (CodeRabbit on #1025)
      const pausedNow = job.status === 'queued' && job.queuedFor === 'paused';
      // ...and it is told only of a job that is running or waiting: one back in line (a person's manual restart into a busy queue, a start that did not take) is not carrying on yet (CodeRabbit on #1025, 57)
      const onTheMachine = job.status === 'running' || job.status === 'waiting';
      // `screen_back` is true while Brick has the job again (it carried on): never said while the screen is the person's again or the job is paused. `reminder` is true while the job still waits, and Brick's to wait for (the person has not answered, nobody took it over since), and only for the wait it was written in: one not yet said when that wait was answered and a new one began is stale, so two never land close together
      // `month_low` is about the month, not the job: true for as long as that month lasts, though the job has ended
      const stillTrue = one.kind === 'month_low' ? one.createdAt.getTime() >= monthOf(now).start.getTime() : !ended &&
        newer === 0 &&
        (one.kind === 'carried_on'
          ? onTheMachine && !pausedNow
          : one.kind === 'back_in_line'
          ? inLine
          : one.kind === 'screen_back'
          ? onTheMachine && !pausedNow && job.control === 'brick'
          : one.kind === 'reminder'
          ? job.status === 'waiting' && job.control === 'brick' && !!job.stretchStarted && one.createdAt.getTime() >= job.stretchStarted.getTime()
          : limitPaused && !!job.pausedAt && job.pausedAt.getTime() <= one.createdAt.getTime());
      if (!stillTrue) {
        await prisma.computerJobTelling.updateMany({ where: { id: one.id, toldAt: null, undeliverableAt: null, staleAt: null }, data: { staleAt: now } });
        continue;
      }
      out.push({ jobId: one.jobId, seq: one.seq, kind: one.kind as TellingKind, why: one.why === 'allowance' || one.why === 'rule' ? one.why : null, heldScreen: one.heldScreen, createdAt: one.createdAt });
      }
    if (open.length < cap) break;
  }
  return out;
}

/** The bot server says what became of one: said (`delivered`) or never to be said (it cannot reach the person). Either way it is not offered again. False when there is no such telling. */
export async function keepTellingTold(jobId: string, seq: number, delivered: boolean, now: Date = new Date(), kind?: TellingKind): Promise<boolean> {
  // The kind is part of the match: a number that belongs to another kind of telling of this job confirms nothing (CodeRabbit on #1025, 58)
  const mine = { jobId, seq, ...(kind ? { kind } : {}) };
  const done = await prisma.computerJobTelling.updateMany({ where: { ...mine, toldAt: null, undeliverableAt: null }, data: delivered ? { toldAt: now } : { undeliverableAt: now } });
  if (done.count > 0) return true;
  return (await prisma.computerJobTelling.count({ where: mine })) > 0;
}
