/**
 * Goals and checks may use the computer. Two bounds hold, both decided here and never by the bot server:
 *  - the owner said yes for THIS goal or task (`brick_items.computer`); setting a goal is never that yes;
 *  - goals and tasks get their own share of the month's computer time (the "goals computer share" limit), so what the person asks for in
 *    chat keeps room.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getBrickLimits } from '@/lib/bot-limits';
import { getMeterSettings } from '@/lib/meter';
import { memberAllowance } from '@/lib/meter-allowance';
import { runningExtra } from '@/lib/meter-grants';
import { monthOf } from '@/lib/meter-values';
import type { GoalStop } from '@/lib/computer-values';

/** What one person has of this month's computer time: the usual (raised while extra usage runs) and credit given for computers. */
export async function computerMonth(personId: string, now: Date): Promise<{ totalMicros: number; leftMicros: number } | null> {
  const settings = await getMeterSettings();
  // One snapshot, so what is left and what it is left of are read with the same extra usage
  const [state, extra] = await prisma.$transaction(
    async (tx) => [await memberAllowance(personId, now, settings, tx), await runningExtra(personId, now, tx)] as const,
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  // No allowance set up, or no personal limit: there is no share and no "most of it"
  if (!state || settings.memberAllowanceMicros === null || state.unlimited || state.leftMicros === null) return null;
  const totalMicros = state.baseMicros * (extra?.multiplier ?? 1) + state.creditTotalMicros;
  return { totalMicros, leftMicros: state.leftMicros };
}

/** What goals and tasks have taken of this person's computer month: what their jobs cost so far, and the room running ones hold. */
async function takenByGoals(personId: string, now: Date): Promise<number> {
  const { start, end } = monthOf(now);
  // A line in the books says itself which run it was for (`detail.runId`), so it still counts once its Brick and its job are purged
  const rows = await prisma.$queryRaw<{ micros: bigint | null }[]>`
    SELECT (
      COALESCE((SELECT SUM(e."cost_micros") FROM "meter_events" e LEFT JOIN "computer_jobs" j ON j."id" = e."job_id"
        WHERE (j."run_id" IS NOT NULL OR e."detail"->>'runId' IS NOT NULL) AND e."pool" = 'computer' AND e."payer_kind" = 'universe'
          -- what was given back is charged to nobody, here as in the person's month
          AND e."person_key" = ${`person:${personId}`}
          AND e."occurred_at" >= ${start} AND e."occurred_at" < ${end}), 0)
      + COALESCE((SELECT SUM(r."amount_micros") FROM "meter_reservations" r JOIN "computer_jobs" j ON j."id" = r."job_id"
        WHERE j."person_id" = ${personId} AND j."run_id" IS NOT NULL AND r."state" = 'held' AND r."expires_at" > ${now}
          -- a job that is over and whose time is already in the books still holds its room for a moment: it is counted once
          AND NOT (j."status" IN ('done', 'stopped', 'failed') AND r."reservation_key" = j."reservation_key"
            AND EXISTS (SELECT 1 FROM "meter_events" x WHERE x."event_id" = 'computer:' || j."id" || ':time'))), 0)
      -- a paused stretch whose room is settled and whose line is not in the books yet (as the person's month counts it)
      + COALESCE((SELECT SUM(r."settled_micros") FROM "computer_job_pauses" p
          JOIN "meter_reservations" r ON r."reservation_key" = p."room_key" JOIN "computer_jobs" j ON j."id" = p."job_id"
        WHERE j."person_id" = ${personId} AND j."run_id" IS NOT NULL AND p."booked_at" IS NULL AND r."state" = 'settled'
          AND r."person_key" = ${`person:${personId}`} AND p."at" >= ${start} AND p."at" < ${end}
          AND NOT EXISTS (SELECT 1 FROM "meter_events" x WHERE x."event_id" = 'computer:' || p."job_id" || ':time:' || p."n")), 0)
    )::bigint AS micros`;
  return Number(rows[0]?.micros ?? 0);
}

/** Whether goals and tasks are still inside their share. A month that is used up is the month's own check: it queues or pauses the job. */
export async function goalsHaveComputerTime(personId: string, now: Date = new Date()): Promise<boolean> {
  const month = await computerMonth(personId, now);
  if (!month) return true;
  const { goalsComputerShare } = await getBrickLimits();
  return (await takenByGoals(personId, now)) < Math.floor((month.totalMicros * goalsComputerShare) / 100);
}

type Run = { revision: number; manual: boolean; finishedAt: Date | null };
type Item = { state: string; pausedBy: string | null; revision: number; doneAt: Date | null };

/** Whether the goal or task is still the one the run was claimed for. */
function stillWanted(run: Run, item: Item): boolean {
  if (item.revision === run.revision) return item.state === 'on' || (run.manual && item.state === 'paused' && (item.pausedBy === 'owner' || item.pausedBy === null));
  // The run's own finish can finish the item (a one-off that was sent, a watch that spoke, a goal reached): the job it left goes on
  return item.state === 'done' && item.revision === run.revision + 1 && run.finishedAt !== null && item.doneAt?.getTime() === run.finishedAt.getTime();
}

/** Whether the owner's yes for the goal or task stands and it is still the one this run was claimed for. */
export async function runStillAllowed(runId: string, db: Pick<Prisma.TransactionClient, 'brickItemRun'> = prisma): Promise<'ok' | 'not_agreed' | 'goal_stopped'> {
  const run = await db.brickItemRun.findUnique({
    where: { id: runId },
    select: { revision: true, manual: true, finishedAt: true, item: { select: { computer: true, state: true, pausedBy: true, revision: true, doneAt: true } } },
  });
  if (!run?.item.computer) return 'not_agreed';
  return stillWanted(run, run.item) ? 'ok' : 'goal_stopped';
}

/**
 * May this run have a computer job: `not_agreed` without the owner's yes for its goal, `goal_stopped` once the goal or task was paused,
 * changed or ended, `goals_time` when the share is used up.
 */
export async function runMayUseComputer(runId: string, personId: string, now: Date = new Date()): Promise<'ok' | GoalStop> {
  const allowed = await runStillAllowed(runId);
  if (allowed !== 'ok') return allowed;
  return (await goalsHaveComputerTime(personId, now)) ? 'ok' : 'goals_time';
}
