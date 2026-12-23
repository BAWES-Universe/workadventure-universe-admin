/**
 * Goals and checks may use the computer. Two bounds hold, both decided here and never by the bot server:
 *  - the owner said yes for THIS goal or task (`brick_items.computer`); setting a goal is never that yes;
 *  - goals and tasks get their own share of the month's computer time (the "goals computer share" limit), so what the person asks for in
 *    chat keeps room.
 */
import { prisma } from '@/lib/db';
import { getBrickLimits } from '@/lib/bot-limits';
import { getMeterSettings } from '@/lib/meter';
import { memberAllowance } from '@/lib/meter-allowance';
import { runningExtra } from '@/lib/meter-grants';
import { monthOf } from '@/lib/meter-values';

/** What one person has of this month's computer time: the usual (raised while extra usage runs) and credit given for computers. */
export async function computerMonth(personId: string, now: Date): Promise<{ totalMicros: number; leftMicros: number } | null> {
  const settings = await getMeterSettings();
  const [state, extra] = await Promise.all([memberAllowance(personId, now, settings), runningExtra(personId, now)]);
  // No allowance set up, or no personal limit: there is no share and no "most of it"
  if (!state || settings.memberAllowanceMicros === null || state.unlimited || state.leftMicros === null) return null;
  const totalMicros = state.baseMicros * (extra?.multiplier ?? 1) + state.creditTotalMicros;
  return { totalMicros, leftMicros: state.leftMicros };
}

/** What goals and tasks have taken of this person's computer month: what their jobs cost so far, and the room running ones hold. */
async function takenByGoals(personId: string, now: Date): Promise<number> {
  const { start, end } = monthOf(now);
  const rows = await prisma.$queryRaw<{ micros: bigint | null }[]>`
    SELECT (
      COALESCE((SELECT SUM(e."cost_micros") FROM "meter_events" e JOIN "computer_jobs" j ON j."id" = e."job_id"
        WHERE j."person_id" = ${personId} AND j."run_id" IS NOT NULL AND e."pool" = 'computer' AND e."payer_kind" = 'universe'
          AND e."occurred_at" >= ${start} AND e."occurred_at" < ${end}), 0)
      + COALESCE((SELECT SUM(r."amount_micros") FROM "meter_reservations" r JOIN "computer_jobs" j ON j."id" = r."job_id"
        WHERE j."person_id" = ${personId} AND j."run_id" IS NOT NULL AND r."state" = 'held' AND r."expires_at" > ${now}), 0)
    )::bigint AS micros`;
  return Number(rows[0]?.micros ?? 0);
}

/** Whether goals and tasks still have computer time this month. */
export async function goalsHaveComputerTime(personId: string, now: Date = new Date()): Promise<boolean> {
  const month = await computerMonth(personId, now);
  if (!month) return true;
  if (month.leftMicros <= 0) return false;
  const { goalsComputerShare } = await getBrickLimits();
  return (await takenByGoals(personId, now)) < Math.floor((month.totalMicros * goalsComputerShare) / 100);
}

/** May this run start a computer job: `not_agreed` without the owner's yes for its goal, `goals_time` when the share is used up. */
export async function runMayUseComputer(runId: string, personId: string, now: Date = new Date()): Promise<'ok' | 'not_agreed' | 'goals_time'> {
  const run = await prisma.brickItemRun.findUnique({ where: { id: runId }, select: { item: { select: { computer: true } } } });
  if (!run?.item.computer) return 'not_agreed';
  return (await goalsHaveComputerTime(personId, now)) ? 'ok' : 'goals_time';
}
