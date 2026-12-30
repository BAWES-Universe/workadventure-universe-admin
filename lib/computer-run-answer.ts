/**
 * What a job a goal or task's check started came to, kept for that check. The check speaks for such a job itself ("Flight prices, 6
 * minutes late because you had my computer: ..."), so the job's own "is done" message is held while the check has its run, and is not
 * sent once the check has read the answer and then finished or sent its message. A check that fails or is dropped before that leaves the
 * job to say it, with the answer.
 */
import { prisma } from '@/lib/db';
import { LIMIT_RANGES, RUN_TRIES } from '@/lib/bot-limit-values';
import { HIDDEN_LINE, hasMachineDetail, hasSecretShape, redactFileText } from '@/lib/computer-redact';
import { goalStopOf } from '@/lib/computer-values';

const ANSWER_MAX = 4000;
const OVER = ['done', 'stopped', 'failed'];
/** The longest a job's own report waits for its check: every try a run has, each as long as a run can ever be set to. */
const CHECK_HOLD_MS = RUN_TRIES * LIMIT_RANGES.bricks.longestRun.max * 60_000;

/**
 * The computer's answer as it is kept on a check's job: line by line, leaving out any line that looks like a secret or a path inside the machine.
 * The whole answer is read first as a file from the machine is (a password written as a setting, a key over several lines). Null when nothing is left.
 */
export function runAnswerText(answer: string): string | null {
  const kept = redactFileText(answer.replace(/\[\[[^\]]*\]\]/g, ' '))
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && line !== HIDDEN_LINE && !hasSecretShape(line) && !hasMachineDetail(line))
    .join('\n')
    .slice(0, ANSWER_MAX);
  return kept || null;
}

/**
 * The check's own read of its job: `{ run: { over, endedBy, answer } }`; nothing for any other job. A finished job's answer given here is
 * noted as read by the check (the ending is not told by that: see `markCheckTold`). No answer once the job's own report was told, or has
 * waited as long as it can and is on offer: that report says it. A job that made files for the chat sends its own message with the answer
 * in it, so the check is not given it; one that did not finish or gave no answer sends its own message too.
 */
export async function checkResultOf(jobId: string, readingRunId: string | null, now: Date = new Date()): Promise<{ run?: { over: boolean; endedBy: string | null; answer: string | null } }> {
  const job = await prisma.computerJob.findUnique({ where: { id: jobId }, select: { runId: true, status: true, endedBy: true, endNote: true, runAnswer: true, endClosedAt: true, endedAt: true, endToldAt: true } });
  // Only for the run that started it: what it reads here counts as told to the person
  if (!job?.runId || job.runId !== readingRunId) return {};
  // Over once everything its end does is finished, the hand-over of what it made included
  const over = OVER.includes(job.status) && job.endClosedAt !== null;
  // Given only once the job is over and finished well: until then its files are not known, and nothing notes that the check read it
  let answer = over && job.status === 'done' ? job.runAnswer : null;
  if (job.endToldAt || (job.endedAt && now.getTime() - job.endedAt.getTime() >= CHECK_HOLD_MS)) answer = null;
  else if (answer) {
    if ((await prisma.computerJobFile.count({ where: { jobId, resultId: { not: null }, deliveredAt: null } })) > 0) answer = null;
    // Told meanwhile: nothing is noted and nothing is given
    else if ((await prisma.computerJob.updateMany({ where: { id: jobId, endToldAt: null }, data: { checkReadAt: now } })).count === 0) answer = null;
  }
  return { run: { over, endedBy: goalStopOf(job) ?? job.endedBy, answer } };
}

/**
 * The check read the answer, and then finished or sent its message: the person has had it from the check, so the job's ending is told. A run
 * that finished by asking a question has told nobody until the question is confirmed out.
 */
export async function markCheckTold(now: Date): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "computer_jobs" j SET "ended_told_at" = ${now} FROM "brick_item_runs" r
    WHERE r."id" = j."run_id" AND j."check_read_at" IS NOT NULL AND j."ended_told_at" IS NULL AND (r."delivered_event_id" IS NOT NULL OR (r."state" = 'done' AND NOT EXISTS (
      SELECT 1 FROM "brick_items" i WHERE i."id" = r."item_id" AND i."ask_run_id" = r."id" AND i."ask_kind" IS NOT NULL AND i."ask_told_at" IS NULL)))`;
}

/**
 * The runs whose check still has its job to tell: claimed, even past its lease (the run is handed out again, or given up, and only then is
 * it known who says it), and never for longer than `CHECK_HOLD_MS` after the job ended.
 */
export async function runsHoldingReports(now: Date): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT r."id" FROM "computer_jobs" j JOIN "brick_item_runs" r ON r."id" = j."run_id"
    WHERE j."ended_told_at" IS NULL AND j."ended_at" > ${new Date(now.getTime() - CHECK_HOLD_MS)} AND r."state" = 'claimed'`;
  return rows.map((row) => row.id);
}
