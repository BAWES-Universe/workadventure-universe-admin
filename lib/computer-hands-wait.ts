/**
 * A job the Brick does itself that waits for its person's answer (the yes before it pays, a question): that time is not use of the
 * computer and is not counted (lib/computer-values `countedTo`). Said by the bot server, which holds the question, when it starts to
 * wait and when the wait is over.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { SUPERSEDED, ownerWhere } from '@/lib/computer-owner';

/** The seconds of the wait for the person that is ending: none for a wait that was not theirs to end, or one that began before the current stretch, which was never being counted. */
const waited = (now: Date) => Prisma.sql`CASE WHEN "answer_wait_asked" AND "answer_wait_since" >= "stretch_started" AND "answer_wait_since" < ${now} THEN ROUND(EXTRACT(EPOCH FROM (${now}::timestamp(3) - "answer_wait_since")))::int ELSE 0 END`;

/**
 * A job the Brick does itself that waits for its person to step in (handover) counts nothing while nobody has the screen for it: what ran
 * before was counted as it was handed over. When the wait is left, by their taking the screen or answering in words, counting starts there.
 */
export function leaveHandoverWait(db: Prisma.TransactionClient, of: { jobId: string } | { botId: string }, now: Date) {
  const which = 'jobId' in of ? Prisma.sql`"id" = ${of.jobId}` : Prisma.sql`"bot_id" = ${of.botId}`;
  return db.$executeRaw`UPDATE "computer_jobs" SET "stretch_started" = CASE WHEN "stretch_started" IS NULL THEN NULL ELSE ${now}::timestamp(3) END, "waited_seconds" = "waited_seconds" + ${waited(now)}, "answer_wait_since" = NULL WHERE ${which} AND "status" = 'waiting' AND "control" = 'brick' AND "hands" AND "answer_wait_since" IS NOT NULL`;
}

export async function answerWait(jobId: string, epoch: number, waiting: boolean, now: Date = new Date(), /** The wait is theirs to end (a yes card): Usage says it as time waiting for them */ asked = false): Promise<{ ok: true } | typeof SUPERSEDED> {
  const mine = await prisma.computerJob.count({ where: { id: jobId, hands: true, ...ownerWhere(epoch) } });
  if (mine === 0) return SUPERSEDED;
  // Asked in, the person answered in words instead of taking the screen: the computer is the Brick's again
  if (!waiting) {
    const ended = await prisma.$transaction(async (tx) => {
      await leaveHandoverWait(tx, { jobId }, now);
      return tx.computerJob.updateMany({
        where: { id: jobId, status: 'waiting', control: 'brick', ...ownerWhere(epoch) },
        data: { status: 'running', waitingFor: null, readyWhat: null, readyWhere: null, handoverUntold: false, leaseVersion: { increment: 1 } },
      });
    });
    if (ended.count === 1) return { ok: true };
  }
  if (waiting) {
    // Said again it keeps the first moment; only a leftover from before the current stretch is written over
    await prisma.$executeRaw`UPDATE "computer_jobs" SET "answer_wait_since" = ${now}, "answer_wait_asked" = ${asked} WHERE "id" = ${jobId} AND "owner_epoch" = ${epoch} AND "status" = 'running' AND "control" = 'brick' AND ("answer_wait_since" IS NULL OR "stretch_started" IS NULL OR "answer_wait_since" < "stretch_started")`;
    // A wait already open becomes theirs when they are asked in it
    if (asked) await prisma.$executeRaw`UPDATE "computer_jobs" SET "answer_wait_asked" = true WHERE "id" = ${jobId} AND "owner_epoch" = ${epoch} AND "answer_wait_since" IS NOT NULL`;
    return { ok: true };
  }
  await endAnswerWait(prisma, jobId, epoch, now);
  return { ok: true };
}

/** The wait is over: the stretch begins later by as long as it waited, so what is counted from it from here on leaves the wait out. */
export function endAnswerWait(db: Pick<Prisma.TransactionClient, '$executeRaw'>, jobId: string, epoch: number, now: Date) {
  return db.$executeRaw`UPDATE "computer_jobs" SET "stretch_started" = CASE WHEN "answer_wait_since" >= "stretch_started" AND "answer_wait_since" < ${now} THEN "stretch_started" + (${now}::timestamp(3) - "answer_wait_since") ELSE "stretch_started" END, "waited_seconds" = "waited_seconds" + ${waited(now)}, "answer_wait_since" = NULL WHERE "id" = ${jobId} AND "owner_epoch" = ${epoch} AND "answer_wait_since" IS NOT NULL`;
}
