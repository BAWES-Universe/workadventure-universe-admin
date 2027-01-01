import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Prisma, type BrickWorkCard as Card } from '@prisma/client';
import * as Sentry from '@sentry/nextjs';
import { prisma } from './db';
import { FAIR_USAGE_WINDOW_HOURS } from './bot-limit-values';
import { getServerLimitsOrThrow } from './bot-limits';
import { UNIVERSE_AI_REF } from './universe-ai';
import { windowStart } from './reply-limits';
import { goalsRoom, MAX_TRIES } from './brick-items';
import { countedSince } from './usage-window';
import { askForMore, openRequestFor } from './meter-requests';
import { cancelWorkActions, sweepWorkActions } from './bot-actions';
import { privatePeers, privateStarter, workOwner } from './brick-work-access';
import { FORGET_NOTE_KEPT_MS, idsOfAccount } from './bot-memory-person';
import type { WorkCommand, WorkFile, WorkNotice, WorkRoute, WorkRun } from './brick-work-contract';

type Tx = Prisma.TransactionClient;
type Origin = Extract<WorkCommand, { op: 'ask' | 'stop' | 'list' }>;
type Step = Extract<WorkCommand, { op: 'check' | 'finish' | 'retry' | 'end' }>;
const denied = { ok: false } as const;
const accepted = { ok: true } as const;
const release = { claim: null, leaseUntil: null };
const hash = (parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// A single unique job survives restarts. The other unique key only excludes a
// competing open pair. Neither natural-language text nor an AI tool id is an id.
const keyFor = (owner: string, event: string) => hash([owner, event]);
const pairFor = (from: string, to: string) => hash([from, to].sort());

async function lock(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM brick_work_cards WHERE id = ${id} FOR UPDATE`;
  return tx.brickWorkCard.findUnique({ where: { id } });
}

async function currentOwner(tx: Tx, row: Card) {
  const owner = await tx.user.findUnique({ where: { id: row.ownerId }, select: { uuid: true, email: true, matrixChatId: true, isGuest: true } });
  return owner && !owner.isGuest && owner.matrixChatId === row.matrixUserId ? owner : null;
}

async function participants(tx: Tx, row: Card) {
  if (!await privatePeers(tx, row.ownerId, row.fromId, { id: row.toId })) return null;
  return currentOwner(tx, row);
}

// All exits run under the card lock. Revoke the run and any pending OK in the
// same transaction. Nothing supplied by a user, an App or a model is logged.
// A shared-AI place (heldUntil) is not a permission. Ending a job here leaves it held: a model call admitted earlier
// may still be running. Only the worker handing the run back (even after the job closed), its reported usage or its
// lease ending frees it.
async function close(tx: Tx, row: Card, reason: string, now: Date, status: 'ended' | 'stopped' = 'ended') {
  if (!row.pairKey) return;
  const effects = [...new Set([...row.effects, ...await cancelWorkActions(tx, row.id)])];
  await tx.brickWorkCard.update({ where: { id: row.id }, data: {
    ...release, status, reason, effects, pairKey: null, endedAt: now, files: [],
  } });
  if (status === 'ended') {
    console.warn('[BrickWork] Job ended:', reason);
    Sentry.captureMessage('Brick handoff ended', { level: 'warning', tags: { area: 'brick-work', reason } });
  }
}

// Validate the identity supplied by the serving call, without selecting a
// provider again. In particular, an authorized fallback may differ from the
// bot's configured key. A pinned server provider cannot impersonate a key.
async function boundRoute(tx: Tx, ownerId: string, botId: string, route: WorkRoute) {
  const provider = await tx.botsAiProvider.findUnique({
    where: { providerId: route.provider }, select: { ownerId: true, enabled: true },
  });
  if (!provider?.enabled) return false;
  if (route.source === 'universe-ai') return !provider.ownerId && route.account === UNIVERSE_AI_REF;
  const bot = await tx.bot.findUnique({ where: { id: botId }, select: { aiProviderRef: true } });
  if (bot?.aiProviderRef !== route.provider) return false;
  if (route.source === 'provider') return !provider.ownerId && route.account === route.provider;
  return provider.ownerId === ownerId && route.account === ownerId;
}

async function origin(tx: Tx, input: Origin) {
  const owner = await workOwner(tx, input.userId);
  if (!owner) return denied;
  const ownerId = owner.id;
  const { fromId, roomId } = input;
  const scope = { ownerId, fromId, roomId, matrixUserId: owner.matrixUserId };
  if (input.op === 'stop') {
    const row = await lock(tx, input.id);
    if (!row?.pairKey || row.ownerId !== ownerId || row.fromId !== fromId || row.roomId !== roomId ||
        row.matrixUserId !== owner.matrixUserId || !await privateStarter(tx, ownerId, fromId)) return denied;
    await close(tx, row, 'stopped', new Date(), 'stopped');
    return { ok: true, status: 'stopped' };
  }

  // Acquire existing card locks before the two Brick locks, as a worker does.
  // Serialize creation for this owner even when no matching row exists yet.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'brick-work:' + ownerId}))`;
  const jobKey = input.op === 'ask' ? keyFor(ownerId, input.eventId) : null;
  await tx.$queryRaw`SELECT id FROM brick_work_cards WHERE owner_id = ${ownerId}
    AND (job_key = ${jobKey} OR (pair_key IS NOT NULL AND (from_id = ${fromId} OR to_id = ${fromId})))
    ORDER BY id FOR UPDATE`;
  if (input.op === 'list') {
    const rows = await tx.brickWorkCard.findMany({ where: { ...scope, pairKey: { not: null } }, orderBy: { createdAt: 'asc' } });
    // Every Brick the checks below will lock, taken first and in the id order each check uses. Taken pair by pair,
    // a later job could wait for a lower id while a higher one is held, and cross another transaction.
    await tx.$queryRaw`SELECT id FROM bots WHERE owner_id = ${ownerId} AND room_id IS NULL AND deleted_at IS NULL
      AND id IN (${Prisma.join([fromId, ...rows.map(row => row.toId)])}) ORDER BY id FOR UPDATE`;
    if (!await privateStarter(tx, ownerId, fromId)) return denied;
    const cards = [];
    for (const row of rows) {
      if (!await participants(tx, row)) {
        await close(tx, row, 'access', new Date());
        continue;
      }
      const { id, toName, ask, status } = row;
      cards.push({ id, toName, ask, status });
    }
    return { ok: true, cards };
  }
  const peer = await privatePeers(tx, ownerId, fromId, { name: input.toName });
  if (!peer || !jobKey) return denied;
  const { toId, toName } = peer;
  const existing = await tx.brickWorkCard.findUnique({ where: { jobKey } });
  if (existing) {
    if (existing.status === 'deleted' || existing.ownerId !== ownerId || existing.roomId !== roomId ||
        existing.matrixUserId !== owner.matrixUserId || existing.fromId !== fromId) return denied;
    if (existing.toId !== toId || existing.ask !== input.ask) {
      await close(tx, existing, 'loop', new Date());
      return denied;
    }
    return { ok: true, id: existing.id, status: existing.status };
  }
  if (!await boundRoute(tx, ownerId, fromId, input.route)) return denied;
  const pairKey = pairFor(fromId, toId);
  const other = await tx.brickWorkCard.findUnique({ where: { pairKey } });
  if (other) {
    await close(tx, other, 'open_pair', new Date());
    // Do not let redelivery of the rejected event start a new job now that
    // the previous one has ended.
    await tx.brickWorkCard.create({ data: {
      ownerId, fromId, toId, jobKey, status: 'deleted', roomId: '', matrixUserId: '', toName: '', ask: '',
    } });
    return denied;
  }
  const row = await tx.brickWorkCard.create({ data: {
    ...scope, toId, toName, jobKey, pairKey, ask: input.ask, files: input.files, fromRoute: input.route,
  } });
  return { ok: true, id: row.id, status: row.status };
}

async function lease(tx: Tx, now: Date) {
  const { bricks } = await getServerLimitsOrThrow(tx);
  return { claim: randomUUID(), leaseUntil: new Date(now.getTime() + bricks.longestRun * 60_000) };
}

async function takeRun(tx: Tx): Promise<WorkRun | null> {
  const now = new Date();
  const [next] = await tx.$queryRaw<{id: string}[]>`
    SELECT id FROM brick_work_cards WHERE status = 'queued' OR (status = 'claimed' AND lease_until <= ${now})
    ORDER BY updated_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`;
  if (!next) return null;
  const row = await tx.brickWorkCard.findUniqueOrThrow({ where: { id: next.id } });
  const owner = await participants(tx, row);
  if (!owner) {
    await close(tx, row, 'access', now);
    return null;
  }
  // A crash after a claim but before admission is safe to retry. Once a
  // model may have started, an expired worker is a dead run, never replay it.
  if (row.attempts - row.resumedAfter >= MAX_TRIES || row.toRoute !== null) {
    await close(tx, row, 'dead_run', now);
    return null;
  }
  const { id, fromId, toId, matrixUserId, roomId, ask, effects } = row;
  const grant = await lease(tx, now);
  const attempt = row.attempts + 1;
  const tries = attempt - row.resumedAfter;
  await tx.brickWorkCard.update({ where: { id }, data: { ...grant, status: 'claimed', attempts: attempt } });
  return { id, claim: grant.claim, attempt, tries, fromId, toId, userId: owner.uuid, matrixUserId, roomId,
    ask, files: row.files as WorkFile[], effects };
}

/** What `goalsRoom` needs to know, read on the caller's connection. */
async function roomSettings(db: Tx | typeof prisma) {
  const { bricks, fairUsage } = await getServerLimitsOrThrow(db);
  return { goalsShare: bricks.goalsShare, signedIn: fairUsage.signedIn, windowHours: FAIR_USAGE_WINDOW_HOURS };
}

async function admit(tx: Tx, row: Card, route: WorkRoute, now: Date) {
  if (!await boundRoute(tx, row.ownerId, row.toId, route)) return 'access';
  if (row.toRoute !== null) {
    if (!isDeepStrictEqual(row.toRoute, route)) return 'scope';
    return route.source === 'own-key' ? null : admitRound(tx, row, now);
  }
  let letInAt = now;
  if (route.source !== 'own-key') {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'brick-runs:' + row.ownerId}))`;
    const settings = await roomSettings(tx);
    // As for a goal or task: the calls this job already made never hold its next try back from the share
    const room = await goalsRoom(row.ownerId, now, tx, settings, row.id);
    // Behind work still on its way the job waits its turn; only usage that is really used up ends it
    if (!room.ok) return room.busy ? 'wait' : 'usage';
    const since = await windowStart('ua:person:' + row.ownerId, settings.windowHours, now, tx);
    if (since > letInAt) letInAt = since;
    // A job starting shows the share has room again, so an ask for more of it is over, as a chat reply ends one for replies.
    // A job let in before proves nothing: its own calls were left out of the share just now
    if (!Object.keys(row.admitted as Prisma.JsonObject).length) {
      await tx.meterRequest.updateMany({ where: { personId: row.ownerId, what: 'tasks', answeredAt: null, createdAt: { lte: now } }, data: { answeredAt: now } });
    }
  }
  // `held` names the run the place below is kept for, so that run can hand it back after the job closed
  // `at:<try>` is when this try was let in: its calls count in that window
  const admitted = { ...(row.admitted as Prisma.JsonObject), [row.attempts]: route, [`at:${row.attempts}`]: letInAt.toISOString(), held: row.claim, reported: 0 };
  await tx.brickWorkCard.update({ where: { id: row.id }, data: { toRoute: route, admitted, heldUntil: row.leaseUntil } });
  return null;
}

/**
 * Each later model call of a job on the shared AI is checked against the person's usage as a whole and holds a place until
 * its report is counted. The job's own calls stay out of the share goals and tasks have, as when it started. A check asked
 * twice before the call is reported holds the same one place.
 */
async function admitRound(tx: Tx, row: Card, now: Date) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'brick-runs:' + row.ownerId}))`;
  const settings = await roomSettings(tx);
  const room = await goalsRoom(row.ownerId, now, tx, settings, row.id);
  // A job under way finishes: only usage that is really spent stops it, not what is still on its way
  if (!room.ok && room.whole && !room.busy) return 'usage';
  const since = await windowStart('ua:person:' + row.ownerId, settings.windowHours, now, tx);
  // The calls of this try already counted: the place is held until there is one more
  const reported = await tx.botsAiUsage.count({ where: {
    brickRunId: row.id, botId: row.toId, talkedPersonId: row.ownerId, channel: 'task', reportKey: { startsWith: `w${row.attempts}-` },
    keyOwnerId: null, error: false, greeting: false, imageRead: false, ...countedSince(since),
  } });
  const admitted = { ...(row.admitted as Prisma.JsonObject), held: row.claim, reported };
  await tx.brickWorkCard.update({ where: { id: row.id }, data: { admitted, heldUntil: row.leaseUntil } });
  return null;
}

async function step(tx: Tx, input: Step) {
  const row = await lock(tx, input.id);
  if (!row || row.toId !== input.toId) return denied;
  if (row.status !== 'claimed' || row.claim !== input.claim) {
    // Stop, or Orbit itself, closed the job under this run. The run can still say its calls are over and give back
    // its place in the shared AI. Nothing else changes: no permission, no new try, no change to a delivery lease.
    if ((input.op !== 'end' && input.op !== 'retry') || row.pairKey ||
        (row.admitted as Prisma.JsonObject).held !== input.claim) return denied;
    await tx.brickWorkCard.update({ where: { id: row.id }, data: { heldUntil: null } });
    return accepted;
  }
  const owner = await participants(tx, row);
  const now = new Date();
  if (!owner || !row.leaseUntil || row.leaseUntil <= now) {
    await close(tx, row, !owner ? 'access' : 'dead_run', now);
    return denied;
  }
  // The worker says its calls are over
  const handBack = () => tx.brickWorkCard.update({ where: { id: row.id }, data: { heldUntil: null } });
  if (input.op === 'end') {
    await handBack();
    await close(tx, row, input.reason, now);
    return accepted;
  }
  if (input.op === 'retry') {
    // Only an explicit transient failure, never an expired worker, can
    // relinquish an admitted route. Retain prior attempts for late usage.
    await handBack();
    if (row.attempts - row.resumedAfter >= MAX_TRIES) await close(tx, row, 'provider_down', now);
    else await tx.brickWorkCard.update({ where: { id: row.id }, data: { ...release, status: 'queued', toRoute: Prisma.DbNull } });
    return accepted;
  }
  if (input.op === 'check') {
    switch (input.action) {
      case 'answer': return accepted;
      case 'model':
        if (input.route) {
          // Waiting for a place in the shared AI can outlast the run, so the clock is read again before the call is allowed
          const reason = await admit(tx, row, input.route, now) ?? (row.leaseUntil <= new Date() ? 'dead_run' : null);
          if (reason === null) return accepted;
          if (reason === 'wait') {
            // Back in the queue with nothing said, and this is not one of its tries. The bot server ends a refused run quietly
            await tx.brickWorkCard.update({ where: { id: row.id }, data: { ...release, status: 'queued', resumedAfter: row.resumedAfter + 1, heldUntil: null } });
            return denied;
          }
          await close(tx, row, reason, now);
          return denied;
        }
        break;
      case 'file':
        if (row.toRoute && (row.files as WorkFile[]).some(f => f.id === input.fileId)) return accepted;
        break;
      case 'app':
        if (row.toRoute && row.effects.length === 0) return accepted;
        break;
    }
  } else if (row.toRoute && isDeepStrictEqual(input.route, row.toRoute) && input.answer.trim()) {
    await tx.brickWorkCard.update({ where: { id: row.id }, data: {
      ...release, status: 'answered', pairKey: null, endedAt: now, answer: input.answer, files: [], heldUntil: null,
    } });
    return accepted;
  }
  await close(tx, row, 'scope', now);
  return denied;
}

// Approval paths take the work lock before locking an action, just like Stop.
// Never substitute the starting Brick's permissions for the executing Brick's.
// Without a given time the clock is read once the card is locked, so no wait before this counts in the lease's favour.
export async function lockWorkForAction(tx: Tx, id: string, at?: Date) {
  const row = await lock(tx, id);
  if (!row || (row.status !== 'claimed' && row.status !== 'waiting') || !row.toRoute) return null;
  const owner = await participants(tx, row);
  const now = at ?? new Date();
  if (!owner || (row.status === 'claimed' && (!row.leaseUntil || row.leaseUntil <= now))) {
    await close(tx, row, !owner ? 'access' : 'dead_run', now);
    return null;
  }
  const { ownerId, fromId, toId, roomId, matrixUserId, status, claim, effects } = row;
  return { ownerId, fromId, toId, roomId, matrixUserId, status, claim, effects, userId: owner.uuid };
}

export async function waitForAction(tx: Tx, id: string, now: Date) {
  // Fail the whole transaction if the lease ended during proposal.
  await tx.brickWorkCard.update({ where: { id, status: 'claimed', leaseUntil: { gt: now } }, data: { ...release, status: 'waiting', heldUntil: null } });
}

export async function resolveWorkAction(tx: Tx, id: string, now: Date, outcome: 'done' | 'failed' | 'uncertain' | 'declined') {
  const row = await lock(tx, id);
  if (!row || row.status !== 'waiting') return;
  if (outcome !== 'done') {
    await close(tx, row, outcome, now);
    return;
  }
  // This is a continuation of the same job. Its attempt counter goes on for accounting, and its tries are counted
  // from here. The marker prevents a second App operation.
  await tx.brickWorkCard.update({ where: { id }, data: {
    status: 'queued', effects: ['done'], resumedAfter: row.attempts, toRoute: Prisma.DbNull,
  } });
}

const isOutcome = (s: string): s is WorkNotice['status'] => s === 'answered' || s === 'stopped' || s === 'ended';

// The chat the work began in is gone, so nothing more is run for it and nothing more is sent there. The records stay.
async function cleared(tx: Tx, input: Extract<WorkCommand, { op: 'cleared' }>) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM brick_work_cards
    WHERE from_id = ${input.fromId} AND room_id = ${input.roomId}
    AND (pair_key IS NOT NULL OR (delivered_at IS NULL AND status IN ('answered','stopped','ended')))
    ORDER BY id FOR UPDATE`;
  const now = new Date();
  for (const { id } of rows) {
    await close(tx, await tx.brickWorkCard.findUniqueOrThrow({ where: { id } }), 'stopped', now, 'stopped');
    await tx.brickWorkCard.update({ where: { id }, data: { ...release, deliveredAt: now } });
  }
  return accepted;
}

/** A Forget's time is written by the database and a job's by this server: a Forget this close before the ask counts too. */
const FORGET_CLOCK_MARGIN_MS = 5_000;

/**
 * The bot server writes an outcome into the starting Brick's memory. A Forget of this person, with either Brick, since the
 * job was asked means it must not. Said with every offer of the outcome, so it stands across a retry and another bot server.
 */
async function forgottenSinceAsked(tx: Tx, row: Card, owner: { uuid: string; email: string | null }) {
  // The notes of reported Forgets are swept after a while: an older job's outcome cannot be told apart, so it is not kept
  if (Date.now() - row.createdAt.getTime() >= FORGET_NOTE_KEPT_MS) return true;
  const since = new Date(row.createdAt.getTime() - FORGET_CLOCK_MARGIN_MS);
  const botId = { in: [row.fromId, row.toId] };
  // Every id either Brick may keep this account under, and the address an earlier bot server filed Forgets by
  const theirs = [...new Set([
    ...(await idsOfAccount(tx, row.fromId, row.ownerId)),
    ...(await idsOfAccount(tx, row.toId, row.ownerId)),
    ...(owner.email ? [owner.email] : []),
  ])];
  const whole = { botId, OR: [{ userUuid: { in: theirs } }, { userUuid: null }] };
  return !!(
    (await tx.botMemoryForget.findFirst({ where: { ...whole, createdAt: { gte: since } }, select: { id: true } })) ??
    (await tx.botMemoryForgetDone.findFirst({ where: { ...whole, doneAt: { gte: since } }, select: { id: true } })) ??
    (await tx.botMemoryItemForget.findFirst({ where: { botId, userUuid: { in: theirs }, createdAt: { gte: since } }, select: { id: true } }))
  );
}

async function noticeFor(tx: Tx, row: Card): Promise<WorkNotice | null> {
  const { id, claim, fromId, matrixUserId, roomId, status, answer, reason, effects, toName, ask } = row;
  if (!claim || row.deliveredAt || !isOutcome(status)) return null;
  const available = await privatePeers(tx, row.ownerId, fromId, { id: row.toId });
  if (!available && !await privateStarter(tx, row.ownerId, fromId)) return null;
  const owner = await currentOwner(tx, row);
  if (!owner) return null;
  // The name and the request word the end line; the owner's own id is what the chat's memory is kept under.
  const forgotten = await forgottenSinceAsked(tx, row, owner);
  const destination = { id, claim, fromId, matrixUserId, roomId, effects, userId: owner.uuid, toName, ask, ...(forgotten ? { forgotten: true as const } : {}) };
  if (!available && status === 'answered') return { ...destination, status: 'ended', reason: 'access', answer: null };
  return { ...destination, status, answer, reason };
}

// An outcome nobody can be told any more (the starter lost access, the owner's chat id changed, the Brick
// became shared) is closed as not delivered. Otherwise it would be leased again on every poll, forever.
async function undeliverable(tx: Tx, row: Card) {
  await tx.brickWorkCard.update({ where: { id: row.id }, data: { ...release, deliveredAt: new Date() } });
  console.warn('[BrickWork] Outcome cannot be delivered');
  Sentry.captureMessage('Brick handoff outcome undeliverable', { level: 'warning', tags: { area: 'brick-work', reason: 'undeliverable' } });
}

async function takeNotice(tx: Tx) {
  const now = new Date();
  const [next] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM brick_work_cards WHERE delivered_at IS NULL AND status IN ('answered','stopped','ended')
    AND (lease_until IS NULL OR lease_until <= ${now})
    ORDER BY updated_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`;
  if (!next) return null;
  const row = await tx.brickWorkCard.update({ where: { id: next.id }, data: await lease(tx, now) });
  const notice = await noticeFor(tx, row);
  if (!notice) await undeliverable(tx, row);
  return notice;
}

async function receipt(tx: Tx, input: Extract<WorkCommand, { op: 'deliver' | 'delivered' }>) {
  const row = await lock(tx, input.id);
  if (!row || !isOutcome(row.status) || row.deliveredAt || row.claim !== input.claim ||
      !row.leaseUntil || row.leaseUntil <= new Date()) return denied;
  if (input.op === 'deliver') {
    const notice = await noticeFor(tx, row);
    if (!notice) await undeliverable(tx, row);
    // Those checks can wait on other locks. A lease that ended meanwhile gives no permission; the notice is offered again.
    return notice && row.leaseUntil > new Date() ? { ok: true, notice } : denied;
  }
  await tx.brickWorkCard.update({ where: { id: row.id }, data: { ...release, deliveredAt: new Date(), deliveredEventId: input.eventId } });
  return accepted;
}

// The delete trigger on bots skips a card another transaction holds: waiting for it, while that transaction
// waits for the Brick row the delete holds, is a deadlock. The trigger queues the skipped card, and the poll
// removes it here. Only the queue is read, never every card, so the cost does not grow with the cards kept.
async function sweepOrphans(tx: Tx) {
  await tx.$executeRaw`DELETE FROM brick_work_cards WHERE id IN (
    SELECT c.id FROM brick_work_cards c
     WHERE c.id IN (SELECT card_id FROM brick_work_card_leftovers ORDER BY id LIMIT 100)
       AND (NOT EXISTS (SELECT 1 FROM bots b WHERE b.id = c.from_id)
         OR NOT EXISTS (SELECT 1 FROM bots b WHERE b.id = c.to_id))
     ORDER BY c.id FOR UPDATE OF c SKIP LOCKED)`;
  await tx.$executeRaw`DELETE FROM brick_work_card_leftovers l
    WHERE l.id IN (SELECT id FROM brick_work_card_leftovers ORDER BY id LIMIT 100)
      AND NOT EXISTS (SELECT 1 FROM brick_work_cards c
        WHERE c.id = l.card_id
          AND (NOT EXISTS (SELECT 1 FROM bots b WHERE b.id = c.from_id)
            OR NOT EXISTS (SELECT 1 FROM bots b WHERE b.id = c.to_id)))`;
}

export async function workCardCommand(input: WorkCommand) {
  switch (input.op) {
    case 'ask': case 'list': case 'stop': return prisma.$transaction(tx => origin(tx, input));
    case 'cleared': return prisma.$transaction(tx => cleared(tx, input));
    case 'claim': {
      await prisma.$transaction(async tx => {
        await sweepWorkActions(tx, new Date());
        await sweepOrphans(tx);
      });
      const run = await prisma.$transaction(takeRun);
      // The run above is already leased and counted, so a notice that cannot be taken must not lose it. It is offered again.
      const notice = await prisma.$transaction(takeNotice).catch((error: unknown) => {
        console.warn('[BrickWork] Outcome could not be taken');
        Sentry.captureException(error, { tags: { area: 'brick-work', reason: 'notice_failed' } });
        return null;
      });
      return { ok: true, run, notice };
    }
    case 'deliver': case 'delivered': return prisma.$transaction(tx => receipt(tx, input));
    default: return prisma.$transaction(tx => step(tx, input));
  }
}

/**
 * What is used up for this person now, as a job asked for again would find it, or null when there is room. `tasks`: only the
 * share goals and tasks may use, so they can still chat. `replies`: all of it. Work still on its way is not usage used up.
 */
async function usedUpNow(ownerId: string, now: Date) {
  const room = await goalsRoom(ownerId, now, prisma, await roomSettings(prisma));
  if (room.ok || room.busy) return null;
  const limit = room.whole ? 'replies' as const : 'tasks' as const;
  // A person with none has no time it is back, and more usage is a multiple of their number: asking cannot help
  if (room.noUsage) return { limit, canAsk: false, asked: false };
  return { limit, resumesAt: room.resumesAt.toISOString(), canAsk: true, asked: !!await openRequestFor(ownerId, limit) };
}

// Owner routes take the signed-in internal user id, never a request field.
// The read-only projection excludes file data, service proofs and chat ids.
export async function readWorkRecord(ownerId: string, id: string, now: Date = new Date()) {
  const found = await prisma.$transaction(async tx => {
    const row = await tx.brickWorkCard.findFirst({
      where: { id, ownerId, status: { not: 'deleted' } },
      select: { id: true, fromId: true, toId: true, toName: true, ask: true, answer: true, fromRoute: true, toRoute: true,
        status: true, reason: true, effects: true, createdAt: true, endedAt: true, attempts: true, admitted: true },
    });
    if (!row || !await privatePeers(tx, ownerId, row.fromId, { id: row.toId })) return null;
    return row;
  });
  if (!found) return null;
  // `admitted` also holds the running claim, so it is read here and never sent on
  const { admitted, attempts, ...row } = found;
  // The replies this job has used from the owner's allowance: the rows their usage counts, never one their own key paid for
  const replies = await prisma.botsAiUsage.count({ where: {
    brickRunId: row.id, botId: row.toId, talkedPersonId: ownerId, channel: 'task', keyOwnerId: null, error: false, greeting: false, imageRead: false,
  } });
  const ownKey = ((admitted as Prisma.JsonObject)[attempts] as WorkRoute | undefined)?.source === 'own-key';
  const usedUp = row.status === 'ended' && row.reason === 'usage' ? await usedUpNow(ownerId, now) : null;
  return { ...row, replies, ownKey, ...(usedUp ? { usedUp } : {}) };
}

/**
 * "Ask for more" on a job that stopped for want of replies: only where more would help, and for what is used up now. The
 * ask is made through the Brick whose chat the card is in. Null: no such job; false: there is nothing to ask for.
 */
export async function askMoreForWork(ownerId: string, id: string, now: Date = new Date()): Promise<boolean | null> {
  const record = await readWorkRecord(ownerId, id, now);
  if (!record) return null;
  if (!record.usedUp?.canAsk) return false;
  await askForMore(ownerId, now, record.usedUp.limit, record.fromId);
  return true;
}

// The owner's open jobs, oldest first: "Working now" (queued, claimed) and "Needs
// you" (waiting on an OK). A read only: unlike the service list it never closes a
// job, and it takes no lock. Stop and the worker check again under their own.
export async function listOpenWork(ownerId: string) {
  const rows = await prisma.brickWorkCard.findMany({
    where: { ownerId, pairKey: { not: null } },
    select: { id: true, fromId: true, toId: true, toName: true, ask: true, status: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });
  if (!rows.length) return rows;
  const limits = await getServerLimitsOrThrow(prisma);
  const open: typeof rows = [];
  for (const row of rows) {
    if (await privatePeers(prisma, ownerId, row.fromId, { id: row.toId }, limits)) open.push(row);
  }
  return open;
}

// Stop from the owner's own screen. Stopping is never refused for a Brick that was
// since shared or switched off: it only ever takes permission away. Stopping a job
// that already ended changes nothing and says how it ended.
export async function stopWork(ownerId: string, id: string) {
  return prisma.$transaction(async tx => {
    const row = await lock(tx, id);
    if (!row || row.ownerId !== ownerId || row.status === 'deleted') return null;
    if (!row.pairKey) return row.status;
    await close(tx, row, 'stopped', new Date(), 'stopped');
    return 'stopped';
  });
}

// Only a finished job's record is deleted. An open one is stopped first, so the chat that asked is told.
export async function deleteWorkRecord(ownerId: string, id: string): Promise<boolean | 'open'> {
  return prisma.$transaction(async tx => {
    const row = await lock(tx, id);
    if (!row || row.ownerId !== ownerId || row.status === 'deleted') return false;
    if (!await tx.user.findFirst({ where: { id: ownerId, isGuest: false }, select: { id: true } })) return false;
    if (row.pairKey) return 'open';
    await cancelWorkActions(tx, row.id);
    // Keep just the event digest, participant ids and admitted billing facts
    // needed to deduplicate a replay or account for an already-started call.
    await tx.brickWorkCard.update({ where: { id }, data: {
      ...release, pairKey: null, status: 'deleted', files: [], roomId: '', matrixUserId: '', ask: '', toName: '',
      answer: null, reason: null, effects: [], fromRoute: Prisma.DbNull, toRoute: Prisma.DbNull,
      deliveredAt: null, deliveredEventId: null, endedAt: new Date(),
    } });
    return true;
  });
}
