import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { ownsBrick } from '@/lib/brick';
import { sendPush, wantsPush } from '@/lib/push';
import { getActivity, isFront, JUST_LEFT_HOLD_MS } from '@/lib/push-activity';
import { getPushSettings } from '@/lib/push-settings';
import { jobMessage, receivesState, type JobUpdate } from './message';

// The same minute Universe already gives someone returning to a chat. Count from the start, never queue entry.
// Also use it to recover a lost send (longer than Orbit's push timeout) and space retries.
// https://github.com/BAWES-Universe/workadventure-universe-admin/blob/6467cd15/lib/push-activity.ts#L9-L13
const GRACE = JUST_LEFT_HOLD_MS;
// Do not retry past Orbit's existing push lifetime or extend that lifetime by retrying.
// https://github.com/BAWES-Universe/workadventure-universe-admin/blob/6467cd15/lib/push.ts#L30-L34
const DAY_MS = 24 * 60 * 60 * 1000;
// Match Orbit's existing background job sweep.
// https://github.com/BAWES-Universe/workadventure-universe-admin/blob/6467cd15/lib/workbench/timer.ts#L3-L4
const EVERY_MS = 30_000;

interface Claim {
  source: string;
  id: string;
  sequence: number;
  changedAt: Date;
  claim: string;
  retryOnly: string[];
  acceptedBy: string[];
}

const home = { ownerId: true, roomId: true, deletedAt: true } as const;
type Delivery = { userId: string; update: JobUpdate };
type Retry = { dueAt: Date; retryOnly?: string[] };

/** Gather only fields that can decide eligibility or safely fill the card. Never select free text. */
async function latest({ source, id, sequence }: Claim, now: Date): Promise<Delivery | Retry | null> {
  if (source === 'brick_item_runs') {
    const run = await prisma.brickItemRun.findUnique({
      where: { id },
      select: {
        claimedAt: true, finishedAt: true, outcome: true, state: true, revision: true, itemReminder: true,
        item: { select: {
          ownerId: true, botId: true, kind: true, revision: true, state: true, lastRunAt: true, recordsClearedAt: true,
          bot: { select: home },
        } },
      },
    });
    if (!run || run.state !== 'done' || run.outcome !== 'waiting' || run.itemReminder || !run.finishedAt
      || run.finishedAt.getTime() - run.claimedAt.getTime() <= GRACE) return null;
    const item = run.item;
    if (item.kind !== 'goal' || item.state !== 'on' || run.revision !== item.revision
      || run.finishedAt.getTime() !== item.lastRunAt?.getTime()
      || (item.recordsClearedAt && run.claimedAt <= item.recordsClearedAt)
      || !ownsBrick(item.bot, item.ownerId)) return null;
    // A computer and the run waiting on it are the same work. Only the computer owns its notification.
    const computer = await prisma.computerJob.findUnique({
      where: { botId_runId: { botId: item.botId, runId: id } }, select: { status: true },
    });
    if (computer && ['running', 'waiting', 'queued'].includes(computer.status)) return null;
    return { userId: item.ownerId, update: { id, brickId: item.botId, sequence, state: 'needsYou', goal: true } };
  }
  if (source !== 'computer_jobs') return null;
  const job = await prisma.computerJob.findUnique({
    where: { id },
    select: {
      personId: true, botId: true, startedAt: true, endedAt: true, status: true, stepDone: true, stepTotal: true,
      originKind: true, originRef: true, handoverSeq: true, control: true, waitingFor: true, writes: true,
      bot: { select: home }, _count: { select: { inputs: true } },
    },
  });
  if (!job?.startedAt || !ownsBrick(job.bot, job.personId)) return null;
  const state = job.status === 'done' ? 'done'
    : job.status === 'waiting' ? 'needsYou'
      : job.status === 'running' && !job.handoverSeq ? 'working' : null;
  if (!state || (state !== 'done' && (job.control !== 'brick' || job.endedAt))) return null;
  const dueAt = new Date(job.startedAt.getTime() + GRACE);
  if (state === 'done') {
    if (!job.endedAt || job.endedAt <= dueAt) return null;
  } else if (now <= dueAt) return { dueAt };

  return {
    userId: job.personId,
    update: {
      id, brickId: job.botId, sequence, state,
      ...(job.originKind === 'dm' && job.originRef ? { chatRoomId: job.originRef } : {}),
      files: state === 'working' ? !job.writes && job._count.inputs > 0 : job.waitingFor === 'upload',
      ...(job.stepTotal !== null ? { steps: { done: job.stepDone, total: job.stepTotal } } : {}),
    },
  };
}

async function dispatch(row: Claim, clock: () => Date): Promise<Retry | null> {
  const now = clock();
  const expires = row.changedAt.getTime() + DAY_MS;
  if (expires <= now.getTime()) return null;
  const delivery = await latest(row, now);
  if (!delivery || 'dueAt' in delivery) return delivery;
  const { userId, update } = delivery;
  const settings = await getPushSettings(userId);
  if (!wantsPush(settings, 'longJobs', now) || isFront(await getActivity(userId), now)) return null;

  const devices = await prisma.pushDevice.findMany({
    where: { userId, enabled: true, ...(row.retryOnly.length ? { id: { in: row.retryOnly } } : {}) },
    select: { id: true, endpoint: true, label: true },
  });
  // A worker may have stopped after individual devices answered but before releasing its claim.
  const accepted = new Set(row.acceptedBy);
  const deviceIds = devices.filter(device => !accepted.has(device.id) && receivesState(update.state, device)).map(device => device.id);
  if (!deviceIds.length) return null;
  const language = await prisma.userPreference.findUnique({
    where: { userId_key: { userId, key: 'language' } }, select: { value: true },
  });
  const failed: string[] = [];
  let unavailable = false;
  const working = update.state === 'working';
  await sendPush(userId, 'longJobs', jobMessage(update, language?.value, settings.previews), {
    deviceIds,
    urgency: working ? 'normal' : 'high',
    // Working is only useful online. https://www.rfc-editor.org/rfc/rfc8030#section-5.2
    ttl: working ? 0 : Math.floor((expires - now.getTime()) / 1000),
    job: {
      retry: (id) => { if (id) failed.push(id); else unavailable = true; },
      accepted: async (id) => {
        // An older send finishing out of order must not suppress a newer sequence on this device.
        await prisma.jobNotice.updateMany({
          where: { source: row.source, id: row.id, claim: row.claim, sequence: row.sequence },
          data: { acceptedBy: { push: id } },
        });
      },
      current: async () => {
        // The job could have ended, been paused or deleted while looking up devices. Last check before Web Push.
        const [live, activity, preferences] = await Promise.all([latest(row, clock()), getActivity(userId), getPushSettings(userId)]);
        const at = clock();
        if (!live || !('update' in live) || live.userId !== userId || live.update.state !== update.state
          || isFront(activity, at) || !wantsPush(preferences, 'longJobs', at) || settings.previews !== preferences.previews) return false;
        return !!await prisma.jobNotice.findFirst({
          where: {
            source: row.source, id: row.id, sequence: row.sequence, claim: row.claim,
            leaseUntil: { gt: at }, dueAt: { not: null },
          },
          select: { id: true },
        });
      },
    },
  });
  if (!unavailable && !failed.length) return null;
  const dueAt = new Date(clock().getTime() + GRACE);
  return dueAt.getTime() < expires ? { dueAt, retryOnly: unavailable ? deviceIds : failed } : null;
}

/** Claim just one due change in one statement. No database lock is held during delivery. */
export async function sendNextJobNotice(clock: () => Date = () => new Date()): Promise<boolean> {
  const now = clock();
  const [row] = await prisma.$queryRaw<Claim[]>`
    WITH next AS (
      SELECT source, id FROM job_notices
       WHERE due_at < ${now} AND (lease_until IS NULL OR lease_until < ${now})
       ORDER BY due_at, source, id LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE job_notices AS n SET claim = ${randomUUID()}, lease_until = ${new Date(now.getTime() + GRACE)}
      FROM next WHERE (n.source, n.id) = (next.source, next.id)
    RETURNING n.source, n.id, n.sequence, n.changed_at AS "changedAt", n.claim, n.retry_only AS "retryOnly", n.accepted_by AS "acceptedBy"`;
  if (!row) return false;
  const retry = await dispatch(row, clock);
  // Clear only our version. A newer change keeps its due date even if it arrived just before this acknowledgement.
  const where = { source: row.source, id: row.id, claim: row.claim };
  const release = { claim: null, leaseUntil: null };
  const { count } = await prisma.jobNotice.updateMany({
    where: { ...where, sequence: row.sequence },
    data: { ...release, dueAt: retry?.dueAt ?? null, retryOnly: retry?.retryOnly ?? [], ...(!retry ? { acceptedBy: [] } : {}) },
  });
  if (!count) await prisma.jobNotice.updateMany({ where, data: release });
  return true;
}

const slot = Symbol.for('universe.long-job.push');
const timers = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

export function startJobNotices() {
  if (timers[slot]) return;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      while (await sendNextJobNotice()) { /* drain current changes, one claim at a time */ }
    } catch {
      console.error('[Long jobs] Could not check notifications. Will try again.');
    } finally {
      busy = false;
    }
  }, EVERY_MS);
  timer.unref?.();
  timers[slot] = timer;
}
