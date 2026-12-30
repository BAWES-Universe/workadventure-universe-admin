import * as Sentry from '@sentry/nextjs';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getBrickLimits } from '@/lib/bot-limits';
import { endAllDevices } from '@/lib/brick-device/seats';
import { sharedBricksToHandOn } from '@/lib/brick-members';
import { stopComputerWork, stopJobFor } from '@/lib/computer';
import { queueCleanups, runCleanups } from '@/lib/account/cleanup';
import { accountCode } from '@/lib/account/ids';

/**
 * Asking for an account to be deleted, and taking it back (Orbit #509). From the request until the day it is erased the person
 * is signed out everywhere, and their Bricks, keys, checks, computers and pages that take money are off. "Keep my account"
 * switches back what this switched off; a linked device is disconnected instead and is linked again. Signing in alone never
 * keeps an account.
 */

export const MESSAGE_CHOICES = ['keep', 'erase'] as const;
export type MessageChoice = (typeof MESSAGE_CHOICES)[number];

const DAY_MS = 24 * 60 * 60 * 1000;

/** Why an account on the administrator list stays: an address on it runs Orbit for whoever signs in with it. */
export const ADMINISTRATOR_STAYS = 'This account is an Orbit administrator. Take its email off the administrator list first.';

/** Something other people use, which has to be handed on or deleted before the account can go. */
export interface Shared {
  id: string;
  kind: 'universe' | 'brick';
  name: string;
  /** How many other people are in it. */
  people: number;
  /** A Brick with a computer cannot be handed on yet (lib/brick-members.ts): only deleted. */
  computer?: boolean;
}

type Db = NonNullable<Parameters<typeof sharedBricksToHandOn>[1]>;

export async function sharedThings(userId: string, db: Db = prisma): Promise<Shared[]> {
  const others = { userId: { not: userId } };
  const universes = await db.universe.findMany({
    where: { ownerId: userId, OR: [{ members: { some: others } }, { worlds: { some: { members: { some: others } } } }] },
    select: { id: true, name: true, members: { where: others, select: { userId: true } }, worlds: { select: { members: { where: others, select: { userId: true } } } } },
    orderBy: { createdAt: 'asc' },
  });
  // A Brick a team shares goes with its holder's account, so it is handed on or deleted first
  const bricks = await sharedBricksToHandOn(userId, db);
  const ids = bricks.map((brick) => brick.id);
  const joined = ids.length ? await db.brickMember.groupBy({ by: ['botId'], where: { botId: { in: ids }, state: 'joined', userId: { not: userId } }, _count: { _all: true } }) : [];
  const computers = ids.length ? await db.brickComputer.findMany({ where: { botId: { in: ids } }, select: { botId: true } }) : [];
  return [
    ...universes.map((universe) => ({
      id: universe.id,
      kind: 'universe' as const,
      name: universe.name,
      people: new Set([...universe.members, ...universe.worlds.flatMap((world) => world.members)].map((member) => member.userId)).size,
    })),
    ...bricks.map((brick) => ({
      id: brick.id,
      kind: 'brick' as const,
      name: brick.name,
      people: joined.find((row) => row.botId === brick.id)?._count._all ?? 0,
      computer: computers.some((row) => row.botId === brick.id),
    })),
  ];
}

/** What a request switched off, so "Keep my account" switches back that and nothing else. */
export interface Paused {
  bricks: string[];
  aiKeys: string[];
  voiceKeys: string[];
  checks: string[];
  pages: string[];
  /** Asked again after a backup was restored (lib/account/reapply.ts): not the person's to take back. */
  reapply?: boolean;
}

export type Requested = { ok: true; dueAt: Date } | { ok: false; shared: Shared[] };

export async function requestDeletion(userId: string, messages: MessageChoice, now: Date = new Date()): Promise<Requested> {
  const { accountUndoDays } = await getBrickLimits();
  const outcome = await prisma.$transaction(async (tx): Promise<Requested & { bricks?: string[] }> => {
    await tx.$queryRaw`SELECT 1 FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
    // Asked twice: the same answer, and the day does not move
    const already = await tx.accountDeletion.findUnique({ where: { userId }, select: { dueAt: true } });
    if (already) return { ok: true, dueAt: already.dueAt };
    // Checked here, at the moment of the delete: somebody can have joined since the sheet was opened
    const shared = await sharedThings(userId, tx);
    if (shared.length > 0) return { ok: false, shared };

    const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
    const [bricks, aiKeys, voiceKeys, checks, pages] = await Promise.all([
      tx.bot.findMany({ where: { ownerId: userId, enabled: true, deletedAt: null }, select: { id: true } }),
      tx.botsAiProvider.findMany({ where: { ownerId: userId, enabled: true }, select: { providerId: true } }),
      tx.voiceProvider.findMany({ where: { ownerId: userId, enabled: true }, select: { id: true } }),
      tx.brickItem.findMany({ where: { ownerId: userId, state: 'on' }, select: { id: true } }),
      tx.appPageJob.findMany({ where: { ownerId: userId, status: 'active' }, select: { id: true } }),
    ]);
    const paused: Paused = { bricks: ids(bricks), aiKeys: aiKeys.map((row) => row.providerId), voiceKeys: ids(voiceKeys), checks: ids(checks), pages: ids(pages) };
    await tx.bot.updateMany({ where: { id: { in: paused.bricks } }, data: { enabled: false } });
    await tx.botsAiProvider.updateMany({ where: { providerId: { in: paused.aiKeys } }, data: { enabled: false } });
    await tx.voiceProvider.updateMany({ where: { id: { in: paused.voiceKeys } }, data: { enabled: false } });
    await tx.brickItem.updateMany({ where: { id: { in: paused.checks } }, data: { state: 'paused', pausedBy: 'leaving' } });
    await tx.appPageJob.updateMany({ where: { id: { in: paused.pages } }, data: { status: 'stopped', stoppedAt: now } });

    const dueAt = new Date(now.getTime() + accountUndoDays * DAY_MS);
    await tx.accountDeletion.create({ data: { userId, messages, requestedAt: now, dueAt, paused: paused as unknown as object } });
    // Linked devices are disconnected at once
    await endAllDevices(tx, userId, now);
    await askForChat(tx, userId, 'lock', now);
    // Every open page ends at once; signing in again shows "Keep my account"
    await tx.user.update({ where: { id: userId }, data: { sessionsEndedAt: now } });
    return { ok: true, dueAt, bricks: paused.bricks };
  }, { timeout: 30_000 });
  if (!outcome.ok) return outcome;
  if (outcome.bricks) await stopComputers(userId, outcome.bricks, now);
  await chatNow(userId, now);
  return { ok: true, dueAt: outcome.dueAt };
}

/** Computers stop: of their own Bricks, and jobs they started on other people's. Never fails the request. */
async function stopComputers(userId: string, brickIds: string[], now: Date): Promise<void> {
  try {
    for (const botId of brickIds) await stopComputerWork(botId, 'off', now);
    const elsewhere = await prisma.computerJob.findMany({ where: { personId: userId, status: { in: ['queued', 'running', 'waiting'] } }, select: { botId: true }, distinct: ['botId'] });
    for (const { botId } of elsewhere) await stopJobFor(botId, userId, now);
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'account', step: 'stop-computers' } });
    console.error('[Account] Could not stop the computers of a leaving account:', error instanceof Error ? error.message : 'unknown');
  }
}

/** Writes down what the chat account is to do, in place of anything still waiting for it. */
async function askForChat(tx: Prisma.TransactionClient, userId: string, action: 'lock' | 'unlock', now: Date): Promise<void> {
  const user = await tx.user.findUnique({ where: { id: userId }, select: { uuid: true, email: true, matrixChatId: true } });
  if (!user) return;
  const code = accountCode(userId);
  await tx.accountCleanup.deleteMany({ where: { code, kind: 'chat-account' } });
  await queueCleanups(tx, code, [{ kind: 'chat-account', payload: { action, subject: user.uuid, email: user.email, chatId: user.matrixChatId } }], now);
}

/** Chat should not wait for the next pass. Never fails the request: what is left is tried again. */
async function chatNow(userId: string, now: Date): Promise<void> {
  try {
    await runCleanups(now, 1, { code: accountCode(userId), kind: 'chat-account' });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'account', step: 'chat' } });
    console.error('[Account] Could not reach the chat account:', error instanceof Error ? error.message : 'unknown');
  }
}

/** "Keep my account". False when there is nothing to take back, or its days are over. */
export async function keepAccount(userId: string, now: Date = new Date()): Promise<boolean> {
  const kept = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
    const deletion = await tx.accountDeletion.findUnique({ where: { userId } });
    if (!deletion || deletion.status !== 'waiting' || deletion.dueAt <= now) return false;
    const paused = deletion.paused as unknown as Paused;
    if (paused.reapply) return false;
    await tx.bot.updateMany({ where: { id: { in: paused.bricks }, ownerId: userId, deletedAt: null }, data: { enabled: true } });
    await tx.botsAiProvider.updateMany({ where: { providerId: { in: paused.aiKeys }, ownerId: userId }, data: { enabled: true } });
    await tx.voiceProvider.updateMany({ where: { id: { in: paused.voiceKeys }, ownerId: userId }, data: { enabled: true } });
    await tx.brickItem.updateMany({ where: { id: { in: paused.checks }, ownerId: userId, state: 'paused', pausedBy: 'leaving' }, data: { state: 'on', pausedBy: null } });
    await tx.appPageJob.updateMany({ where: { id: { in: paused.pages }, ownerId: userId }, data: { status: 'active', stoppedAt: null } });
    await tx.accountDeletion.delete({ where: { userId } });
    await askForChat(tx, userId, 'unlock', now);
    return true;
  });
  if (kept) await chatNow(userId, now);
  return kept;
}
