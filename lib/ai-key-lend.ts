import { prisma } from '@/lib/db';
import { has } from '@/lib/permissions';
import { permissionsForWorld } from '@/lib/roles';
import { addNotice } from '@/lib/notices';
import { UNIVERSE_AI_REF, resolveUniverseAiProvider } from '@/lib/universe-ai';
import { lendModels, servedModel } from '@/lib/ai-key-model-list';
import { keyConfigStillCurrent } from '@/lib/ai-key-refusals';

type KeyAsChecked = Parameters<typeof keyConfigStillCurrent>[0];
import { reportFailure } from '@/lib/report-failure';

/**
 * Lending a personal AI key to a universe (#374). A person may lend a key where they have Manage bots: the universe's
 * owner, or anyone whose roles give Manage bots in one of its worlds (the same permission number the game gets).
 * Lending moves no bot. When a key stops being lent (pulled, revoked), every bot of that universe on it moves to
 * Universe AI and the universe's owner is told once.
 */

export type LendAccess = 'owner' | 'manage';

export interface LendableUniverse {
  id: string;
  name: string;
  access: LendAccess;
}

/** How this person may lend to this universe: as its owner, with Manage bots in one of its worlds, or not at all. */
export async function lendAccess(userId: string, universeId: string): Promise<LendAccess | null> {
  const universe = await prisma.universe.findUnique({
    where: { id: universeId },
    select: { ownerId: true, worlds: { select: { id: true } } },
  });
  if (!universe) return null;
  if (universe.ownerId === userId) return 'owner';
  const members = await prisma.worldMember.findMany({
    where: { userId, world: { universeId } },
    select: { worldId: true, tags: true },
  });
  const tagsOf = new Map(members.map((member) => [member.worldId, member.tags]));
  for (const world of universe.worlds) {
    const permissions = await permissionsForWorld({ userId, worldId: world.id, universeId, worldTags: tagsOf.get(world.id) ?? [] });
    if (has(permissions, 'MANAGE_BOTS')) return 'manage';
  }
  return null;
}

/**
 * `lendAccess` for many people at once: who of `userIds` has it in this universe. The universe and its worlds are read once and
 * the people's world memberships in one query (not once for each person), and the permission checks run a few at a time. The same
 * answer as asking for each of them alone.
 */
export async function lendAccessMany(userIds: readonly string[], universeId: string): Promise<Set<string>> {
  const ids = [...new Set(userIds)];
  const allowed = new Set<string>();
  if (ids.length === 0) return allowed;
  const [universe, members] = await Promise.all([
    prisma.universe.findUnique({ where: { id: universeId }, select: { ownerId: true, worlds: { select: { id: true } } } }),
    prisma.worldMember.findMany({ where: { userId: { in: ids }, world: { universeId } }, select: { userId: true, worldId: true, tags: true } }),
  ]);
  if (!universe) return allowed;
  const tagsOf = new Map(members.map((member) => [`${member.userId}:${member.worldId}`, member.tags]));
  const check = async (userId: string) => {
    if (universe.ownerId === userId) return allowed.add(userId);
    for (const world of universe.worlds) {
      const permissions = await permissionsForWorld({ userId, worldId: world.id, universeId, worldTags: tagsOf.get(`${userId}:${world.id}`) ?? [] });
      if (has(permissions, 'MANAGE_BOTS')) return allowed.add(userId);
    }
  };
  // A few at a time: no one waits for hundreds of checks in a row, and the database is not asked for hundreds at once
  const AT_ONCE = 8;
  for (let index = 0; index < ids.length; index += AT_ONCE) await Promise.all(ids.slice(index, index + AT_ONCE).map(check));
  return allowed;
}

/** The universes this person could lend a key to, by name. */
export async function lendableUniverses(userId: string): Promise<LendableUniverse[]> {
  const [owned, worldMemberships, universeMemberships] = await Promise.all([
    prisma.universe.findMany({ where: { ownerId: userId }, select: { id: true, name: true } }),
    prisma.worldMember.findMany({ where: { userId }, select: { world: { select: { universe: { select: { id: true, name: true } } } } } }),
    prisma.universeMember.findMany({ where: { userId }, select: { universe: { select: { id: true, name: true } } } }),
  ]);
  const candidates = new Map<string, string>();
  for (const universe of owned) candidates.set(universe.id, universe.name);
  for (const entry of worldMemberships) candidates.set(entry.world.universe.id, entry.world.universe.name);
  for (const entry of universeMemberships) candidates.set(entry.universe.id, entry.universe.name);

  // Each universe is asked at the same time, so the list takes as long as the slowest one, not all of them one after another
  const checked = await Promise.all([...candidates].map(async ([id, name]) => ({ id, name, access: await lendAccess(userId, id) })));
  const result: LendableUniverse[] = [];
  for (const { id, name, access } of checked) if (access) result.push({ id, name, access });
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

export interface MovedBots {
  count: number;
  /** Per universe: who owns it and which bots moved, for the notice. */
  universes: { id: string; name: string; ownerId: string; botNames: string[]; botIds: string[] }[];
}

/**
 * Moves every bot on this key (optionally only in one universe) to Universe AI, and tells each universe's owner once
 * (`models-gone`: the provider no longer has any model the lend there allows, #575; `actor` is then the provider).
 * The owner is not told about their own action, unless Universe AI has no enabled provider: then the bots can't reply
 * until a super admin switches one on, and that is never left unsaid. A notice that can't be saved is logged; the bots
 * have moved either way.
 */
export async function moveBotsOffKey(
  providerId: string,
  options: { actor: { id: string; name: string | null } } & (
    | { why: 'pulled' | 'revoked'; universeId?: string }
    /** `checked` and `lend`: the key, and what the lend there allowed, when the provider was asked. */
    | { why: 'models-gone'; universeId: string; checked: KeyAsChecked; lend: string[] | null }
  ),
): Promise<MovedBots> {
  const bots = await prisma.bot.findMany({
    where: {
      aiProviderRef: providerId,
      ...(options.universeId ? { room: { world: { universeId: options.universeId } } } : {}),
    },
    select: { id: true, name: true, room: { select: { world: { select: { universe: { select: { id: true, name: true, ownerId: true } } } } } } },
  });
  if (bots.length === 0) return { count: 0, universes: [] };

  // Only rows still on the key move, one by one in a single transaction, so a second request that ran at the same time can't be told about or counted twice
  // The key's row is taken first, the order an edit of the key takes it in, so the two never wait on each other's bots
  const results = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM "bots_ai_providers" WHERE "provider_id" = ${providerId} FOR UPDATE`;
      if (options.why === 'models-gone') {
        // A model that is gone moves nothing once its owner chose "Stop replying": read with the key's row held, so a choice made just now counts
        if ((await tx.botsAiProvider.findUnique({ where: { providerId }, select: { ifDown: true } }))?.ifDown === 'stop') return [];
        // What the provider said was about the address, secret and kind the key had then: after an edit it says nothing
        if (!(await keyConfigStillCurrent(options.checked, tx))) return [];
        // A lend changed since allows other models (a lend is saved with this row held): a later report is decided on it
        const lend = await tx.aiKeyLend.findUnique({ where: { providerId_universeId: { providerId, universeId: options.universeId } }, select: { models: true } });
        if (JSON.stringify(lendModels(lend?.models)) !== JSON.stringify(options.lend)) return [];
      }
      const done: { count: number }[] = [];
      for (const bot of bots) done.push(await tx.bot.updateMany({ where: { id: bot.id, aiProviderRef: providerId }, data: { aiProviderRef: UNIVERSE_AI_REF, aiModel: null, aiAssignmentRev: { increment: 1 } } }));
      return done;
    },
    { timeout: 30_000 },
  );
  const movedBots = bots.filter((_, index) => (results[index]?.count ?? 0) > 0);
  if (movedBots.length === 0) return { count: 0, universes: [] };

  const byUniverse = new Map<string, MovedBots['universes'][number]>();
  for (const bot of movedBots) {
    // A Brick stands in no universe. Only its owner's key runs it (lib/ai-key-pay.ts), so its owner is the one who pulled
    // or revoked the key and needs no notice; the bot has moved either way and is counted.
    if (!bot.room) continue;
    const universe = bot.room.world.universe;
    const entry = byUniverse.get(universe.id) ?? { id: universe.id, name: universe.name, ownerId: universe.ownerId, botNames: [], botIds: [] };
    entry.botNames.push(bot.name);
    entry.botIds.push(bot.id);
    byUniverse.set(universe.id, entry);
  }
  const universes = [...byUniverse.values()];
  const who = options.actor.name || 'Someone';
  const moment = new Date().toISOString();
  // If this can't be checked the move still stands and the usual notice goes out
  const universeAiMissing = await resolveUniverseAiProvider().then(
    (provider) => !provider,
    () => false,
  );
  for (const universe of universes) {
    if (universe.ownerId === options.actor.id && !universeAiMissing) continue;
    const names = universe.botNames;
    try {
      await addNotice({
        userId: universe.ownerId,
        kind: 'ai-key-moved',
        dedupeKey: `moved:${providerId}:${universe.id}:${names.length === 1 ? universe.botIds[0] : 'many'}:${moment}`,
        title: names.length === 1 ? `${names[0]} moved to Universe AI` : `${names.length} Bricks moved to Universe AI`,
        body: `${
          options.why === 'models-gone'
            ? `${who} no longer has any of the models an AI key was allowed to use in ${universe.name}`
            : `${who} ${options.why === 'revoked' ? 'revoked their AI key' : `pulled their AI key from ${universe.name}`}`
        }. ${
          names.length === 1 ? 'The Brick now replies' : `The ${names.length} Bricks now reply`
        } on Universe AI.${
          universeAiMissing ? ' Universe AI has no provider switched on yet, so they stay quiet until a super admin enables one.' : ''
        }`,
        href: `/admin/universes/${universe.id}`,
      });
    } catch (error) {
      console.error('[AiKeys] Could not tell the universe owner:', error instanceof Error ? error.message : 'unknown');
      reportFailure('lib/ai-key-lend', '[AiKeys] Could not tell the universe owner (moving Bricks off a key)', error);
    }
  }
  return { count: movedBots.length, universes };
}

/** Most models one lend can list; a provider with more is lent with All models. */
export const MAX_LEND_MODELS = 500;

/**
 * Reads the model list a lend is being saved with (#575): undefined = not sent (keep what the lend has), null = all of the
 * key's models, or the model ids, each once. Returns a message for a 400 when it is neither.
 */
export function parseLendModels(raw: unknown): { ok: true; models: string[] | null | undefined } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, models: undefined };
  if (raw === null) return { ok: true, models: null };
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, message: 'Pick at least one model, or All models.' };
  if (raw.length > MAX_LEND_MODELS) return { ok: false, message: `Pick at most ${MAX_LEND_MODELS} models, or All models.` };
  const models: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !entry.trim() || entry.length > 255) return { ok: false, message: 'That model list can’t be read.' };
    if (!models.includes(entry.trim())) models.push(entry.trim());
  }
  return { ok: true, models };
}

/**
 * A lend now allows only these models (#575): every bot of that universe on the key whose model is no longer allowed moves to
 * the first one kept, in the provider's order. The universe's owner is told once when it is someone else's universe (the
 * same as a pull); the key's owner made those bots and did this. Only a bot still on the key with the same model moves, so a
 * save that raced this one is never undone or counted twice.
 */
export async function moveBotsToAllowedModel(
  key: { providerId: string; model: string | null; settings?: unknown },
  options: { universeId: string; allowed: string[]; firstAllowed: string; actor: { id: string; name: string | null }; before?: string[] | null },
): Promise<{ count: number }> {
  const bots = await prisma.bot.findMany({
    where: { aiProviderRef: key.providerId, room: { world: { universeId: options.universeId } } },
    select: { id: true, name: true, aiModel: true, room: { select: { world: { select: { universe: { select: { id: true, name: true, ownerId: true } } } } } } },
  });
  // The provider's list was asked first and took a while: a bot with no model of its own follows the check model it has now
  const current = await prisma.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { model: true, settings: true } });
  const checkModel = current ? current.model : key.model;
  // What each bot replies with under the lend as it was (`before`, null = all models): a bot with no model of its own on a
  // check model the lend left out already replies with one it kept, and stays where it is when that one is kept again
  const served = { model: checkModel, settings: current ? current.settings : key.settings };
  const leaving = bots.filter((bot) => {
    const model = servedModel(bot, served, options.before ?? null);
    return !model || !options.allowed.includes(model);
  });
  if (leaving.length === 0) return { count: 0 };
  const results = await prisma.$transaction(
    leaving.map((bot) =>
      prisma.bot.updateMany({ where: { id: bot.id, aiProviderRef: key.providerId, aiModel: bot.aiModel }, data: { aiModel: options.firstAllowed } }),
    ),
  );
  const moved = leaving.filter((_, index) => results[index].count > 0);
  if (moved.length === 0) return { count: 0 };
  // Every bot here was found by its room's universe, so each one has a room
  const universe = moved[0].room?.world.universe;
  if (universe && universe.ownerId !== options.actor.id) {
    const names = moved.map((bot) => bot.name);
    try {
      await addNotice({
        userId: universe.ownerId,
        kind: 'ai-key-moved',
        dedupeKey: `models:${key.providerId}:${universe.id}:${moved.length === 1 ? moved[0].id : 'many'}:${new Date().toISOString()}`,
        title: names.length === 1 ? `${names[0]} now replies with ${options.firstAllowed}` : `${names.length} Bricks now reply with ${options.firstAllowed}`,
        body: `${options.actor.name || 'Someone'} changed which models of their AI key Bricks in ${universe.name} may use. ${
          names.length === 1 ? 'The Brick was on one they took out, so it now replies' : `The ${names.length} Bricks were on ones they took out, so they now reply`
        } with ${options.firstAllowed}.`,
        href: `/admin/universes/${universe.id}`,
      });
    } catch (error) {
      console.error('[AiKeys] Could not tell the universe owner:', error instanceof Error ? error.message : 'unknown');
      reportFailure('lib/ai-key-lend', '[AiKeys] Could not tell the universe owner (moving Bricks to an allowed model)', error);
    }
  }
  return { count: moved.length };
}
