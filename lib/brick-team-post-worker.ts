import { retireTeamSignIns } from '@/lib/brick-team-signins';
import { prisma } from '@/lib/db';
import { heldBrick } from '@/lib/brick-members';
import { teamPart } from '@/lib/brick-team-access';
import { canRunTeam } from '@/lib/brick-team-posts';
import { anotherYes } from '@/lib/brick-team-post-state';
import { deliverTeamPost, type TeamDelivery, type TeamDeliveryResult } from '@/lib/brick-team-delivery';

type Candidate = { id: string; botId: string; revision: number };
type Deliver = (job: TeamDelivery) => Promise<TeamDeliveryResult>;

/** Stop, edit, handover and claim all use the same lock. A second worker never owns an already claimed card. */
async function claim(candidate: Candidate, now: Date): Promise<TeamDelivery | null> {
  const { botId, id, revision } = candidate;
  return prisma.$transaction(async (tx) => {
    await heldBrick(tx, botId);
    const row = await tx.brickTeamPost.findFirst({
      where: { id, botId, revision, status: 'approved' },
      include: { app: true, planner: { select: { uuid: true } } },
    });
    if (!row || (row.scheduledAt && row.scheduledAt > now)) return null;
    const { app, planner, plannerId, approverId } = row;
    const chat = await tx.brickTeamChat.findUnique({ where: { botId }, select: { roomId: true } });
    const signerId = app.signerId;
    if (!planner || !plannerId || !signerId || !chat || row.roomId !== chat.roomId ||
        app.generation !== row.generation || app.account !== row.account || app.post === 'off' ||
        (row.automatic && app.post !== 'rightAway') || !(await teamPart(tx, botId, plannerId)) ||
        !(await canRunTeam(tx, botId, approverId)) || !(await canRunTeam(tx, botId, signerId))) {
      await tx.brickTeamPost.update({ where: { id }, data: { ...anotherYes, status: 'paused' } });
      return null;
    }
    const job = await tx.brickTeamPost.update({
      where: { id, revision, botId, status: 'approved' },
      data: { status: 'sending', claimedAt: now, revision: { increment: 1 } },
      select: { revision: true },
    });
    return {
      botId, postId: id, revision: job.revision, idempotencyKey: 'team-post-' + id + '-' + job.revision,
      appId: app.id, key: app.key, generation: app.generation, signerId, plannerId, userUuid: planner.uuid,
      text: row.text, roomId: row.roomId, imageEventId: row.imageEventId, imageUrl: null,
    };
  });
}

/**
 * Commit before the provider call so Game can verify the exact sending state for a shared picture.
 * A timeout or process loss has an unknown result. Never replay the external action on an uncertain outcome.
 */
export async function runTeamPosts(deliver: Deliver = deliverTeamPost, now = new Date()) {
  await prisma.brickTeamPost.updateMany({
    where: { status: 'sending', claimedAt: { lt: new Date(now.getTime() - 15 * 60_000) } },
    data: { status: 'failed', revision: { increment: 1 } },
  });
  const due = await prisma.brickTeamPost.findMany({
    where: {
      status: 'approved', OR: [{ scheduledAt: null }, { scheduledAt: { lte: now } }],
      app: { bot: { deletedAt: null, roomId: null } },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 30,
    select: { id: true, botId: true, revision: true },
  });
  for (const candidate of due) {
    try {
      const job = await claim(candidate, now);
      if (!job) continue;
      const status = await deliver(job).catch(() => 'failed' as const);
      await prisma.brickTeamPost.updateMany({
        where: { id: job.postId, botId: job.botId, revision: job.revision, status: 'sending' },
        data: status === 'paused'
          ? { status, ...anotherYes }
          : { status, revision: { increment: 1 }, ...(status === 'sent' && { sentAt: new Date() }) },
      });
    } catch {
      // Leave other teams runnable. Never include content, sign-in details or provider exceptions in logs.
      console.error('[Brick] Could not complete a team post');
    }
  }
}

const slot = Symbol.for('universe.brick.team.posts');
const timers = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

export function startTeamPosts() {
  if (timers[slot]) return;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void runTeamPosts().then(() => retireTeamSignIns()).catch(() => console.error('[Brick] Could not read planned team posts')).finally(() => { running = false; });
  }, 5_000);
  timer.unref?.();
  timers[slot] = timer;
}
