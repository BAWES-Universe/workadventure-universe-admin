/**
 * "Most of this month's computer time is used": Brick says it once a month, only to the person whose computer time it is (the one who
 * pays for it), with a link to Usage and no number. It rides on the message that reports a finished job, so it never arrives alone.
 * When it is said is the "computer time warning" limit (0 = never, which is where it starts).
 */
import { prisma } from '@/lib/db';
import { getBrickLimits } from '@/lib/bot-limits';
import { computerMonth } from '@/lib/computer-goal-share';
import { monthOf } from '@/lib/meter-values';

const monthKey = (now: Date) => monthOf(now).start.toISOString().slice(0, 7);

/** Whether the report of this job can still be offered: one that was settled, or whose Brick was deleted, never is again. */
async function stillOffered(jobId: string): Promise<boolean> {
  return (await prisma.computerJob.count({ where: { id: jobId, endToldAt: null, endUndeliverableAt: null, bot: { deletedAt: null } } })) > 0;
}

/** Marks the report that carries this month's warning, one per person. Never throws: a report is never held back by its warning. */
export async function markTimeWarnings(reports: { jobId: string; kind: string; timeWarning?: true }[], personByJob: Map<string, string>, now: Date = new Date()): Promise<void> {
  try {
    const ended = reports.filter((report) => report.kind === 'done' || report.kind === 'failed');
    if (ended.length === 0) return;
    const { computerWarnPercent } = await getBrickLimits();
    if (computerWarnPercent <= 0) return;
    const month = monthKey(now);
    const byPerson = new Map<string, typeof ended>();
    for (const report of ended) {
      const personId = personByJob.get(report.jobId);
      if (personId) byPerson.set(personId, [...(byPerson.get(personId) ?? []), report]);
    }
    for (const [personId, theirs] of byPerson) {
      const time = await computerMonth(personId, now);
      // Used up is its own message ("ask for more"), and "jobs pause if it runs out" would be untrue by then
      if (!time || time.leftMicros <= 0 || time.totalMicros <= 0) continue;
      if (((time.totalMicros - time.leftMicros) * 100) / time.totalMicros < computerWarnPercent) continue;
      await prisma.computerTimeWarning.createMany({ data: [{ personId, month, jobId: theirs[0].jobId }], skipDuplicates: true });
      let claimed = await prisma.computerTimeWarning.findUnique({ where: { personId_month: { personId, month } } });
      // Offered again with the same report until it is confirmed told. Only when that report can never be offered again does another take it
      if (claimed && !claimed.toldAt && !theirs.some((report) => report.jobId === claimed!.jobId) && !(await stillOffered(claimed.jobId))) {
        await prisma.computerTimeWarning.updateMany({ where: { personId, month, jobId: claimed.jobId, toldAt: null }, data: { jobId: theirs[0].jobId } });
        claimed = await prisma.computerTimeWarning.findUnique({ where: { personId_month: { personId, month } } });
      }
      const carrier = theirs.find((report) => report.jobId === claimed?.jobId);
      if (carrier && claimed && !claimed.toldAt) carrier.timeWarning = true;
    }
  } catch (error) {
    console.error('[Computer] Could not look whether to warn about computer time:', error instanceof Error ? error.message : 'unknown');
  }
}

/** The ending that carried the warning was said (it is never said again this month), or can never be (a later job says it). */
export async function settleTimeWarning(jobId: string, delivered: boolean, now: Date = new Date(), db: Pick<typeof prisma, 'computerTimeWarning'> = prisma): Promise<void> {
  if (delivered) await db.computerTimeWarning.updateMany({ where: { jobId, toldAt: null }, data: { toldAt: now } });
  else await db.computerTimeWarning.deleteMany({ where: { jobId, toldAt: null } });
}
