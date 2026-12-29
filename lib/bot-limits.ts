import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import {
  FAIR_USAGE_WINDOW_HOURS,
  artifactBytes,
  artifactMediaBytes,
  limitsForBot,
  readReplyLimits,
  readServerLimits,
  replyLimitsProblem,
  type ReplyLimits,
  type ServerLimits,
} from '@/lib/bot-limit-values';

/**
 * Bot limits (#666), saved. A super admin's are one JSON value in app_settings ("bot-limits"); a key's are on the key
 * (`replyLimits`); a bot's own longest reply and steps are on the bot. Nothing saved means the recommended value
 * (lib/bot-limit-values.ts), so a new server and a new key start on those.
 */

const SETTING_KEY = 'bot-limits';
/**
 * "Steps one check may take" is also kept on its own: an Orbit from before it (during a release, or after a rollback) saves the
 * value above with only the Brick limits it knows, and would drop it.
 */
const CHECK_STEPS_KEY = 'bot-limits.check-rounds';
/** When the replies a signed-in person gets last became another number: who ran out is only said under the number saved now. */
export const REPLY_AMOUNT_SINCE_KEY = 'replyAmountSince';

/** The saved value, with the check's steps put back when an older Orbit's save left them out. */
async function withCheckSteps(db: Pick<Prisma.TransactionClient, 'appSetting'>, value: unknown): Promise<unknown> {
  const bricks = (value as { bricks?: Record<string, unknown> } | null | undefined)?.bricks;
  if (!bricks || typeof bricks !== 'object' || bricks.checkRounds !== undefined) return value;
  const kept = await db.appSetting.findUnique({ where: { key: CHECK_STEPS_KEY } });
  return typeof kept?.value === 'number' ? { ...(value as object), bricks: { ...bricks, checkRounds: kept.value } } : value;
}

/**
 * The super admin's limits as saved, the recommended value for anything never changed. A read that fails is logged and
 * gives the recommended values, so a reply or a save never fails over its limits alone.
 */
export async function getServerLimits(db: Pick<Prisma.TransactionClient, 'appSetting'> & { $executeRaw?: Prisma.TransactionClient['$executeRaw'] } = prisma): Promise<ServerLimits> {
  // In a caller's transaction a failed statement leaves the whole transaction aborted, and every statement after it fails too. The read is made inside a
  // savepoint, rolled back to when it fails, so the caller's work goes on with the recommended values (on the caller's own connection: never through the pool)
  const savepoint = db !== prisma && typeof db.$executeRaw === 'function' ? db.$executeRaw.bind(db) : null;
  if (savepoint) await savepoint`SAVEPOINT bot_limits_read`;
  try {
    const row = await db.appSetting.findUnique({ where: { key: SETTING_KEY } });
    const value = await withCheckSteps(db, row?.value);
    if (savepoint) await savepoint`RELEASE SAVEPOINT bot_limits_read`;
    return readServerLimits(value);
  } catch (error) {
    if (savepoint) await savepoint`ROLLBACK TO SAVEPOINT bot_limits_read`.catch(() => undefined);
    console.error('[BotLimits] Could not read the saved limits:', error instanceof Error ? error.message : 'unknown');
    return readServerLimits(null);
  }
}

/** The same limits, but a read that fails throws: for a decision that must not be made on the recommended values when the saved ones could not be read (a hand-over's window, which decides what is deleted). */
export async function getServerLimitsOrThrow(db: Pick<Prisma.TransactionClient, 'appSetting'> = prisma): Promise<ServerLimits> {
  const row = await db.appSetting.findUnique({ where: { key: SETTING_KEY } });
  return readServerLimits(await withCheckSteps(db, row?.value));
}

type ServerChange = Partial<{ [K in keyof ServerLimits]: ServerLimits[K] extends object ? Partial<ServerLimits[K]> : ServerLimits[K] }>;

/** Limits that can't be saved together, with the line that says why (shown as it is). */
export class LimitsRefused extends Error {}

/**
 * Saves a super admin's change on top of what is saved (only the values it names change) and returns all of them. A
 * change that leaves Universe AI's limits at odds with each other is turned down with LimitsRefused.
 */
export async function saveServerLimits(change: ServerChange, userId: string): Promise<ServerLimits> {
  return prisma.$transaction(async (tx) => {
    // One save at a time: each writes the whole value back, so two read together would lose one's change
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${SETTING_KEY}))`;
    const row = await tx.appSetting.findUnique({ where: { key: SETTING_KEY } });
    const now = readServerLimits(await withCheckSteps(tx, row?.value));
    // Universe AI's: only what a super admin changed is kept, as on a key, so one never set follows the recommended
    // value (an earlier file's reads keep following a page's) and is never checked as if it had been set
    const saved = row?.value && typeof row.value === 'object' && !Array.isArray(row.value) ? (row.value as Record<string, unknown>) : {};
    const savedAi = saved.universeAi && typeof saved.universeAi === 'object' && !Array.isArray(saved.universeAi) ? (saved.universeAi as Record<string, unknown>) : {};
    const universeAi = { ...savedAi, ...change.universeAi };
    const kept = {
      universeAi,
      artifacts: { ...now.artifacts, ...change.artifacts },
      guard: change.guard ?? now.guard,
      fairUsage: { ...now.fairUsage, ...change.fairUsage },
      files: { ...now.files, ...change.files },
      bricks: { ...now.bricks, ...change.bricks },
    };
    const next = readServerLimits(kept);
    const problem = replyLimitsProblem(next.universeAi, change.universeAi);
    if (problem) throw new LimitsRefused(problem);
    const value = kept as unknown as Prisma.InputJsonValue;
    await tx.appSetting.upsert({
      where: { key: SETTING_KEY },
      create: { key: SETTING_KEY, value, updatedById: userId },
      update: { value, updatedById: userId },
    });
    if (now.fairUsage.signedIn !== next.fairUsage.signedIn) {
      const at = new Date().toISOString();
      await tx.appSetting.upsert({ where: { key: REPLY_AMOUNT_SINCE_KEY }, create: { key: REPLY_AMOUNT_SINCE_KEY, value: at, updatedById: userId }, update: { value: at, updatedById: userId } });
    }
    if (change.bricks?.checkRounds !== undefined) {
      const steps = next.bricks.checkRounds;
      await tx.appSetting.upsert({ where: { key: CHECK_STEPS_KEY }, create: { key: CHECK_STEPS_KEY, value: steps, updatedById: userId }, update: { value: steps, updatedById: userId } });
    }
    return next;
  });
}

/**
 * Universe AI fair usage (#1159) for the reply checks: replies for a signed-in person, for a guest, and for all guests on
 * one bot, in each window of `windowHours`. 30, 10, 200 and 5 until a super admin changes them.
 */
export async function getUniverseAiReplyLimits(): Promise<{ signedIn: number; guest: number; guestPool: number; windowHours: number }> {
  const { fairUsage } = await getServerLimits();
  return { ...fairUsage, windowHours: FAIR_USAGE_WINDOW_HOURS };
}

/**
 * A person's own Bricks (game #1996): how many days a deleted Brick can be brought back, and how often the same kind of
 * job has to come back before a Brick suggests a Brick for it. 7 and 3 until a super admin changes them.
 * The Brick for guests (game #1997) has its own two: replies one guest gets from it, and replies all guests together get
 * from it in one universe, 10 and 200 until changed. They are apart from fair usage: a guest's replies from it never count
 * toward the replies a host's bot gives them.
 */
export async function getBrickLimits(db?: Pick<Prisma.TransactionClient, 'appSetting'>): Promise<ServerLimits['bricks']> {
  return (await getServerLimits(db)).bricks;
}

/** The most Apps one bot or Brick can use at once (5 until a super admin changes it), the same number for Apps added by hand and lent ones. */
export async function maxAppsPerBot(db?: Pick<Prisma.TransactionClient, 'appSetting'>): Promise<number> {
  return (await getBrickLimits(db)).appsPerBot;
}

/** The line a person reads when a bot is full of Apps; every way of adding one says it the same. */
export class AppsFull extends Error {
  constructor(readonly max: number) {
    super(`Maximum of ${max} apps per Brick reached`);
  }
}

/** Holds the bot's row until the caller's transaction ends: everything that changes which Apps a bot has takes it first, so they go one at a time. */
export async function lockBotForApps(tx: Prisma.TransactionClient, botId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "bots" WHERE "id" = ${botId} FOR UPDATE`;
}

/**
 * Makes room for one more App on a bot, inside the caller's transaction, or throws AppsFull. The bot's row is held while the
 * count is taken, so two Apps added at the same moment, by hand or lent, cannot both slip in past the limit.
 */
export async function claimAppSlot(tx: Prisma.TransactionClient, botId: string): Promise<void> {
  // The limit is read through the caller's own transaction: the global client would take a second connection while this one is held,
  // and under load callers waiting for that second connection starve the pool they are holding one of
  const max = await maxAppsPerBot(tx);
  await lockBotForApps(tx, botId);
  if ((await tx.botMcpServer.count({ where: { botId } })) >= max) throw new AppsFull(max);
}

/** A key's reply limits: what its owner changed, the recommended value for the rest. */
export const keyReplyLimits = (key: { replyLimits?: Prisma.JsonValue | null }): ReplyLimits => readReplyLimits(key.replyLimits);

/**
 * What the bot server is told with a bot's credentials: every limit for this one bot. `replyTokens` is also served as
 * the provider's `maxTokens`, so a bot server that has not learnt the other names still gets the longest reply.
 */
export interface ServedLimits {
  replyTokens: number;
  steps: number;
  continuations: number;
  messages: number;
  readChars: number;
  waitSeconds: number;
  artifactBytes: number;
  /** 0 keeps every version. */
  artifactVersions: number;
  artifactSaveSeconds: number;
  /** Songs, images and videos one version may carry (#1510); 0 lets none in. */
  artifactMediaBytes: number;
  /** Songs, images and videos one artifact can hold after a save (#696). */
  artifactMediaFiles: number;
  /** "Say when nothing was saved". */
  guard: boolean;
  /** Files in bot chats (#1508): this person's newest files named before each reply (0 = none). */
  recentFiles: number;
  /** Files and artifacts one search gives back. */
  findResults: number;
  /** Characters one opening of a file from an earlier message gives back. */
  partChars: number;
  /** Characters of searches, reads and makes one reply keeps while it works; past this the oldest shrink to a line. */
  roomChars: number;
  /** Characters of a document's text kept to find and read again (Orbit clips to it; the bot server reads this much). */
  fileTextChars: number;
  /** The most a ZIP may unpack to, all its files together. */
  zipTotalBytes: number;
  /** The most one file inside a ZIP may be, unpacked. */
  zipFileBytes: number;
}

export function servedLimits(reply: ReplyLimits, server: ServerLimits, bot: { maxReplyTokens?: number | null; maxSteps?: number | null }): ServedLimits {
  const own = limitsForBot(reply, bot);
  return {
    replyTokens: own.reply,
    steps: own.steps,
    continuations: own.continue,
    messages: own.memory,
    readChars: own.read,
    waitSeconds: own.wait,
    artifactBytes: artifactBytes(server.artifacts),
    artifactVersions: server.artifacts.versions,
    artifactSaveSeconds: server.artifacts.save,
    artifactMediaBytes: artifactMediaBytes(server.artifacts),
    artifactMediaFiles: server.artifacts.mediaFiles,
    guard: server.guard,
    recentFiles: own.recentFiles,
    findResults: own.results,
    partChars: Math.min(own.part, own.read),
    roomChars: own.room,
    fileTextChars: server.files.text,
    zipTotalBytes: server.files.zipTotalMb * 1024 * 1024,
    zipFileBytes: server.files.zipFileMb * 1024 * 1024,
  };
}

/** A bot's own longest reply and steps (#666), as its pages save them: null follows its key, a higher one is kept but never used. */
export const maxReplyTokensSchema = z.number().int('maxReplyTokens must be a whole number').min(256, 'maxReplyTokens must be at least 256').max(1_000_000).optional().nullable();
export const maxStepsSchema = z.number().int('maxSteps must be a whole number').min(1, 'maxSteps must be at least 1').max(500).optional().nullable();
