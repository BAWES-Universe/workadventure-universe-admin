import { modelSees } from '@/lib/ai-key-model-list';
import { createHash } from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

/**
 * Beside a Brick's count, `refused_bricks` names the run it belongs to (a random text, so never read as a count). A run that was
 * cleared and started again has another name, on every copy of Orbit, so what was added to the old one is not taken from it.
 */
export const runNameOf = (botId: string) => `run:${botId}`;
/** A Brick's count and the name of its run: cleared together. */
const entriesOf = (botIds: string[]) => [...botIds, ...botIds.map(runNameOf)];

/**
 * A Brick's refusals are over: a reply worked, or its owner changed its model or its key (the old run says nothing about the new
 * choice), or the Brick is deleted. Takes just that Brick out, from every key, in one statement (`db` is the transaction a delete runs in).
 */
export async function clearBrickRefusals(botId: string, db: Pick<typeof prisma, '$executeRaw'> = prisma): Promise<void> {
  await db.$executeRaw`UPDATE "bots_ai_providers" SET "refused_bricks" = "refused_bricks" - ${entriesOf([botId])}::text[] WHERE jsonb_exists("refused_bricks", ${botId})`;
}

/**
 * The same for several Bricks at once (a key's model changed and its Bricks moved with it): one statement. `onlyKey` touches that key's row
 * alone (the move's transaction already holds that row, so it takes no other lock and two edits on two keys cannot wait on each other); with
 * no scope, every key. `db` is the transaction the move runs in, so a Brick never sits on its new model with the run it had on the old one,
 * and a count the new choice records is never taken out by a clean-up that comes after the move.
 */
export async function clearBricksRefusals(botIds: string[], db: Pick<typeof prisma, '$executeRaw'> = prisma, scope: { onlyKey?: string } = {}): Promise<void> {
  if (botIds.length === 0) return;
  if (scope.onlyKey) {
    await db.$executeRaw`UPDATE "bots_ai_providers" SET "refused_bricks" = "refused_bricks" - ${entriesOf(botIds)}::text[] WHERE "provider_id" = ${scope.onlyKey} AND jsonb_exists_any("refused_bricks", ${botIds}::text[])`;
    return;
  }
  await db.$executeRaw`UPDATE "bots_ai_providers" SET "refused_bricks" = "refused_bricks" - ${entriesOf(botIds)}::text[] WHERE jsonb_exists_any("refused_bricks", ${botIds}::text[])`;
}

/**
 * The Bricks that follow a key's check model (no model of their own) have a new effective model when it is replaced: in the same step their
 * runs go and their choice's number goes up, so a refusal reported on the old model never counts for the new one. `db` is the transaction
 * that holds the key's row (it just updated it), so this takes no other lock.
 */
export async function forgetFollowersOfCheckModel(db: Pick<typeof prisma, 'bot' | '$executeRaw'>, key: { providerId: string; ownerId: string | null }): Promise<FollowingBrick[]> {
  const following = await db.bot.findMany({ where: { aiProviderRef: key.providerId, roomId: null, aiModel: null, deletedAt: null, ownerId: key.ownerId }, select: { id: true, aiAssignmentRev: true } });
  const ids = following.map((brick) => brick.id);
  if (ids.length === 0) return [];
  await db.bot.updateMany({ where: { id: { in: ids } }, data: { aiAssignmentRev: { increment: 1 } } });
  await clearBricksRefusals(ids, db, { onlyKey: key.providerId });
  // The number each Brick's choice had just before this change: a caller that decided on a Brick's choice tells whether that same choice is what moved
  return following.map((brick) => ({ id: brick.id, was: brick.aiAssignmentRev }));
}

/** A Brick that followed a key's check model when it was replaced, and the number its choice was on just before. */
export type FollowingBrick = { id: string; was: number };

/** The key's kind, as its settings name it (a string, or none). */
const kindOf = (settings: unknown): string | null => {
  const kind = settings && typeof settings === 'object' && !Array.isArray(settings) ? (settings as { kind?: unknown }).kind : undefined;
  return typeof kind === 'string' ? kind : null;
};

/** What a probe of a key was asked with: its address, its secret and its kind. Proof gathered on one of these says nothing about another. */
export function keyConfigOf(key: { endpoint: string | null; apiKeyEncrypted: string | null; settings?: unknown }): string {
  return createHash('sha256').update(JSON.stringify([key.endpoint ?? null, key.apiKeyEncrypted ?? null, kindOf(key.settings)])).digest('hex');
}

/** Served with a key's credentials and named back by the report of a reply, so one sent before an edit counts for nothing. */
export const keyVersionOf = (key: { endpoint: string | null; apiKeyEncrypted: string | null; settings?: unknown }): string => keyConfigOf(key).slice(0, 16);

/**
 * The rows that are still this key as it was read: its address, secret and kind (the ones a probe, a check or a decision about it was asked with).
 * Put in the `where` of a write that records what such a probe found, the write takes no row once the key was edited, in the same statement.
 */
export function keyConfigWhere(key: { endpoint: string | null; apiKeyEncrypted: string | null; settings?: unknown }) {
  const kind = kindOf(key.settings);
  return {
    endpoint: key.endpoint ?? null,
    apiKeyEncrypted: key.apiKeyEncrypted ?? null,
    ...(kind !== null ? { settings: { path: ['kind'], equals: kind } } : {}),
  };
}

/**
 * A key's check model is replaced by `model` (it went, or another one answered): the key's row, only while it still has the model it was read
 * with AND the address, secret and kind its models were asked with, and the Bricks that follow it, all in one transaction (see forgetFollowersOfCheckModel).
 * An address edit can keep the same check model after the owner validated it at the NEW address: a replacement found at the old one proves nothing there and must never
 * become the shared default. The number of rows the key's save changed: 0 means someone changed the model or the configuration meanwhile, and theirs stands.
 */
export async function replaceCheckModelOfKey(
  key: { providerId: string; ownerId: string | null; model?: string | null; endpoint: string | null; apiKeyEncrypted: string | null; settings?: unknown },
  model: string,
  data: Pick<Prisma.BotsAiProviderUpdateManyMutationInput, 'settings' | 'supportsVision'>,
  only: Prisma.BotsAiProviderWhereInput = {},
): Promise<number> {
  return (await replaceCheckModelFollowing(key, model, data, only)).count;
}

/** The same, and says which Bricks followed the check model to the new one in that same transaction (none when nothing was saved or the model stayed). */
export async function replaceCheckModelFollowing(
  key: { providerId: string; ownerId: string | null; model?: string | null; endpoint: string | null; apiKeyEncrypted: string | null; settings?: unknown },
  model: string,
  data: Pick<Prisma.BotsAiProviderUpdateManyMutationInput, 'settings' | 'supportsVision'>,
  only: Prisma.BotsAiProviderWhereInput = {},
): Promise<{ count: number; followers: FollowingBrick[] }> {
  return prisma.$transaction(async (tx) => {
    const where = { providerId: key.providerId, ownerId: { not: null }, model: key.model ?? null, ...keyConfigWhere(key), ...only };
    // The row is held, then the models marked on it now are carried into the settings written: one marked meanwhile is not lost
    const held = await tx.botsAiProvider.updateMany({ where, data: { refusedInARow: { increment: 0 } } });
    // No row to hold: nothing is written from the caller's older copy, even if the row comes to match a moment later
    if (held.count === 0) return { count: 0, followers: [] };
    let settings = data.settings;
    if (settings) {
      const row = await tx.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { settings: true, model: true, supportsVision: true } });
      const now = (row?.settings ?? {}) as Record<string, unknown>;
      const next = { ...(settings as Record<string, unknown>) };
      // What the row remembers of single models is newer than the copy the caller read, a mark taken off included
      for (const field of ['refusedModels', 'tripped', 'failedOn', 'askedFrom', 'standIn', 'lostSight', 'answered']) {
        if (now[field] === undefined) delete next[field];
        else next[field] = now[field];
      }
      const old = row?.model;
      if (old && old !== model && modelSees({ settings: now, model: old, supportsVision: row.supportsVision }, old) && !modelSees({ settings: next, model, supportsVision: (data.supportsVision as boolean | null | undefined) ?? null }, model)) next.lostSight = true;
      settings = next as Prisma.InputJsonValue;
    }
    const saved = await tx.botsAiProvider.updateMany({ where, data: { model, ...data, ...(settings ? { settings } : {}) } });
    // A check that leaves the model as it was changes nobody's choice
    const followers = saved.count > 0 && (key.model ?? null) !== model ? await forgetFollowersOfCheckModel(tx, key) : [];
    return { count: saved.count, followers };
  });
}

/**
 * Whether the key's address, secret and kind are still the ones `key` was read with (a probe, a check or a decision about it stood on those).
 * A key that is gone is not the same key.
 */
export async function keyConfigStillCurrent(key: { providerId: string; endpoint: string | null; apiKeyEncrypted: string | null; settings?: unknown }, db: Pick<typeof prisma, 'botsAiProvider'> = prisma): Promise<boolean> {
  const now = await db.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { endpoint: true, apiKeyEncrypted: true, settings: true } });
  return now !== null && keyConfigOf(now) === keyConfigOf(key);
}

/** Thrown inside a transaction that took the keys' rows for a Brick that has moved to another key since: the transaction rolls back and goes round with the key it is on now. */
export class KeyMoved extends Error {
  constructor(readonly now: string | null) {
    super('The Brick moved to another key while its keys were being taken');
  }
}

/**
 * Runs `attempt` with the key the Brick is on now to take before its row (`lockKeysOfRun`'s `alsoKey`, so a key with no run yet is taken too: a
 * refusal that is the Brick's first on it holds the key's row and waits for the Brick's, and a delete that holds the Brick's row and waits for the
 * key's would end one of them as a deadlock). The attempt checks the key against the Brick's row once it holds it and throws KeyMoved when it
 * moved; it goes round again with the new key, never more than three times.
 */
export async function whileKeyMoves<T>(botId: string, attempt: (lockRef: string | null) => Promise<T>): Promise<T> {
  let ref = (await prisma.bot.findUnique({ where: { id: botId }, select: { aiProviderRef: true } }))?.aiProviderRef ?? null;
  for (let round = 1; ; round += 1) {
    try {
      return await attempt(ref);
    } catch (error) {
      if (!(error instanceof KeyMoved) || round >= 3) throw error;
      ref = error.now;
    }
  }
}

/**
 * Takes the rows of the keys that hold this Brick's run (and `alsoKey`, the owner's key it runs on now, which may be about to; and `checkedKey`, the owner's key a model
 * was just checked on, which a save that moves the Brick onto it compares at commit) before the Brick's own row is taken, in key order. A key edit takes its key's row
 * and then its Bricks' rows (it moves them), so everything that holds a Brick's row and then clears its run on a key (a save of the Brick, its purge) takes the key rows
 * first, in the same order: no two of them wait on each other.
 */
export async function lockKeysOfRun(botId: string, tx: Pick<typeof prisma, '$queryRaw'>, alsoKey?: string | null, ownerId?: string, checkedKey?: string | null): Promise<void> {
  // `alsoKey` and `checkedKey` are taken only when they are the owner's own (a platform key, or one from before a hand-on, is not theirs to hold)
  await tx.$queryRaw`SELECT 1 FROM "bots_ai_providers" WHERE jsonb_exists("refused_bricks", ${botId}) OR (("provider_id" = ${alsoKey ?? ''} OR "provider_id" = ${checkedKey ?? ''}) AND "owner_id" = ${ownerId ?? ''}) ORDER BY "provider_id" FOR UPDATE`;
}
