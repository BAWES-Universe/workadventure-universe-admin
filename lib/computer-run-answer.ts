/**
 * What a job a goal or task's check started came to, kept for that check. The check speaks for such a job itself ("Flight prices, 6
 * minutes late because you had my computer: ..."), so once it has read the ending, the job's own "is done" message is not sent too.
 */
import { prisma } from '@/lib/db';
import { hasMachineDetail, hasSecretShape } from '@/lib/computer-redact';
import { goalStopOf } from '@/lib/computer-values';

const ANSWER_MAX = 4000;
const OVER = ['done', 'stopped', 'failed'];

/** Keeps the computer's answer on a check's job, line by line, leaving out any line that looks like a secret or a path inside the machine. */
export async function keepRunAnswer(jobId: string, answer: string): Promise<void> {
  const kept = answer
    .replace(/\[\[[^\]]*\]\]/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !hasSecretShape(line) && !hasMachineDetail(line))
    .join('\n')
    .slice(0, ANSWER_MAX);
  if (!kept) return;
  await prisma.computerJob.updateMany({ where: { id: jobId, runId: { not: null }, status: { in: ['running', 'waiting'] } }, data: { runAnswer: kept } });
}

/**
 * The check's own read of its job: `{ run: { over, endedBy, answer } }`; nothing for any other job. Reading an answer marks the job's
 * ending told. A job that made files for the chat sends its own message with the answer in it, so the check is not given it; one that did
 * not finish or gave no answer sends its own message too.
 */
export async function checkResultOf(jobId: string): Promise<{ run?: { over: boolean; endedBy: string | null; answer: string | null } }> {
  const job = await prisma.computerJob.findUnique({ where: { id: jobId }, select: { runId: true, status: true, endedBy: true, endNote: true, runAnswer: true, endClosedAt: true } });
  if (!job?.runId) return {};
  // Over once everything its end does is finished, the hand-over of what it made included
  const over = OVER.includes(job.status) && job.endClosedAt !== null;
  let answer = job.runAnswer;
  if (over && job.status === 'done' && answer) {
    if ((await prisma.computerJobFile.count({ where: { jobId, resultId: { not: null }, deliveredAt: null } })) === 0) {
      await prisma.computerJob.updateMany({ where: { id: jobId, endToldAt: null }, data: { endToldAt: new Date() } });
    } else answer = null;
  }
  return { run: { over, endedBy: goalStopOf(job) ?? job.endedBy, answer } };
}
