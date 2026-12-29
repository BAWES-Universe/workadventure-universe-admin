import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getMeterSettings } from '@/lib/meter';
import { monthOf } from '@/lib/meter-values';
import { addNotice } from '@/lib/notices';
import { superAdminEmails } from '@/lib/super-admin';

/**
 * One monthly total for what Universe AI costs, all people together (approved 26 Dec 2026). A super admin types it; empty means
 * no limit. The super admins are told at half, at three quarters and when it is reached. From then until the month ends the
 * watches, tasks and goals that run on Universe AI run once a day (lib/brick-items.ts); chat goes on and reminders still come,
 * so the month can still cost more than the total. A Brick on its owner's own key is never counted and never slowed.
 *
 * Counted: every model call and every heard voice note Universe paid for in the chat pool this calendar month (UTC), greetings
 * and image looks among them. A call whose price is not known has no number to add, so those are counted apart. Speech in live
 * voice calls has no price yet: where its time is reported (POST /api/meter/events) it is counted apart with them, and it adds
 * nothing to the total. Apps and computers have limits of their own.
 */

type Db = Pick<typeof prisma, '$queryRaw' | 'appSetting'>;

export interface UniverseAiMonth {
  /** The typed total in millionths of a dollar; null while none is set. */
  limitMicros: number | null;
  /** What this month's priced use adds up to. */
  spentMicros: number;
  /** Calls with no known price this month: not in `spentMicros`. */
  unpriced: number;
  /** The total is set and reached: watches and tasks run once a day until `end`. */
  full: boolean;
  start: Date;
  end: Date;
}

/** Where this month stands. With no total set nothing is added up unless `always` asks (the Limits page shows the month so far). */
export async function universeAiMonth(now: Date = new Date(), db: Db = prisma, always = false): Promise<UniverseAiMonth> {
  const { start, end } = monthOf(now);
  const limitMicros = (await getMeterSettings(db as typeof prisma)).universeAiMonthMicros;
  if (limitMicros === null && !always) return { limitMicros, spentMicros: 0, unpriced: 0, full: false, start, end };
  const [row] = await db.$queryRaw<{ spent: bigint | null; unpriced: bigint }[]>(Prisma.sql`
    SELECT COALESCE(SUM("cost_micros"), 0)::bigint AS spent, COUNT(*) FILTER (WHERE "cost_micros" IS NULL) AS unpriced
    FROM "meter_events"
    WHERE "pool" = 'chat' AND "kind" IN ('model_call', 'speech') AND "occurred_at" >= ${start} AND "occurred_at" < ${end} AND "payer_kind" = 'universe'`);
  const spentMicros = Number(row?.spent ?? 0);
  return { limitMicros, spentMicros, unpriced: Number(row?.unpriced ?? 0), full: limitMicros !== null && spentMicros >= limitMicros, start, end };
}

const STEPS = [100, 75, 50] as const;
const dollars = (micros: number) => `$${(micros / 1_000_000).toLocaleString('en', { maximumFractionDigits: 2 })}`;

/**
 * The message to the super admins at 50%, 75% and 100%: only the highest step reached, once each a month. A changed total is a
 * new one, so its steps are said again.
 */
export async function tellUniverseAiMonth(month: UniverseAiMonth): Promise<void> {
  const { limitMicros, spentMicros } = month;
  if (limitMicros === null) return;
  const step = STEPS.find((one) => spentMicros * 100 >= limitMicros * one);
  const emails = superAdminEmails();
  if (!step || emails.length === 0) return;
  const admins = await prisma.user.findMany({ where: { OR: emails.map((email) => ({ email: { equals: email, mode: 'insensitive' as const } })) }, select: { id: true } });
  const soFar = `${dollars(spentMicros)} of ${dollars(limitMicros)} this month.`;
  const body = step === 100 ? `${soFar} Watches and tasks on Universe AI now run once a day. Chat goes on, so the cost can still go past this.` : soFar;
  for (const { id } of admins) {
    await addNotice({
      userId: id,
      kind: 'universe_ai_month',
      dedupeKey: `universe-ai-month:${month.start.toISOString().slice(0, 7)}:${limitMicros}:${step}`,
      title: step === 100 ? 'Universe AI reached this month’s total' : `Universe AI is at ${step}% of this month’s total`,
      body,
      href: '/admin/ai-providers#limits',
    });
  }
}
