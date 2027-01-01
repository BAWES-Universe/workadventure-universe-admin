import { prisma } from '@/lib/db';
import { monthOf } from '@/lib/meter-values';
import { LIMITS_PATH, superAdmins } from '@/lib/budget/check';
import { universeAiMonthWords, type UniverseAiMonth } from '@/lib/limits-overview-view';

/** Only recorded, Universe-funded chat model and speech events. A recorded zero is a price. */
export async function universeAiMonth(now = new Date()): Promise<UniverseAiMonth> {
  const { start, end } = monthOf(now);
  const { _sum, _count } = await prisma.meterEvent.aggregate({
    where: { pool: 'chat', kind: { in: ['model_call', 'speech'] }, payerKind: 'universe', occurredAt: { gte: start, lt: end } },
    _sum: { costMicros: true },
    _count: { _all: true, costMicros: true },
  });
  const priced = _count.costMicros;
  const unpriced = _count._all - priced;
  const spentMicros = _sum.costMicros === null ? (unpriced ? null : 0) : Number(_sum.costMicros);
  if (spentMicros !== null && !Number.isSafeInteger(spentMicros)) throw new RangeError('Cannot represent the monthly total in microdollars');
  return { spentMicros, priced, unpriced };
}

const kind = 'universe_ai_month';

/** A daily Orbit home notice. The unique recipient/day pair also covers concurrent sweeps and dismissed notices. */
export async function tellUniverseAiMonth(now = new Date()): Promise<void> {
  const admins = await superAdmins();
  const dedupeKey = `universe-ai-month:${now.toISOString().slice(0, 10)}`;
  // Withdraw earlier notices and remove the figures from people who no longer administer Orbit.
  await prisma.userNotice.updateMany({
    where: { kind, dismissedAt: null, OR: [{ dedupeKey: { lt: dedupeKey } }, { userId: { notIn: admins.map(({ id }) => id) } }] },
    data: { dismissedAt: now },
  });
  if (!admins.length) return;
  const month = await universeAiMonth(now);
  if (!month.priced && !month.unpriced) return;
  const notices = admins.map(({ id, ar }) => ({
    userId: id, kind, dedupeKey, href: LIMITS_PATH,
    title: ar ? 'ذكاء Universe الاصطناعي هذا الشهر' : 'Universe AI this month',
    body: universeAiMonthWords(month, ar),
  }));
  await prisma.userNotice.createMany({ data: notices, skipDuplicates: true });
  // Refresh today's open figure in place. Never reopen a dismissed notice.
  for (const { userId, title, body } of notices) {
    await prisma.userNotice.updateMany({
      where: { userId, dedupeKey, kind, dismissedAt: null, OR: [{ title: { not: title } }, { body: { not: body } }] },
      data: { title, body },
    });
  }
}
