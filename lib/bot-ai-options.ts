import { prisma } from '@/lib/db';
import { canManageBots, canManageThisBot } from '@/lib/bot-permissions';
import { isTypedEndpoint, kindInfo } from '@/lib/ai-key-kinds';
import { isIfDown, readRefusedBricks } from '@/lib/ai-key-health';
import { resolveUniverseAiProvider, UNIVERSE_AI_REF } from '@/lib/universe-ai';
import { allowedModels, canCallTools, keyModels, lendModels, modelFactsOf, modelSupportsVision, servedModel } from '@/lib/ai-key-model-list';
import { getServerLimits, keyReplyLimits } from '@/lib/bot-limits';
import { brickHasNoRoomText, isBrick, ownsBrick } from '@/lib/brick';
import type { ReplyLimits } from '@/lib/bot-limit-values';
import { keyVisionModels, readVisionPick, usableVisionKey, type AnotherProblem, type VisionPick } from '@/lib/bot-vision';
import { levelsOf, readWork, runLevel, withLevelFacts, workKindsFor, type UniverseCap, type WorkKind } from '@/lib/brick-work';
import type { ThinkingLevel, ThinkingProvider } from '@/lib/thinking-levels';

/**
 * What the game's bot page offers under "Runs on" for one bot (#374). Nobody is shown the server's provider list: the
 * choices are Universe AI, and the viewer's own keys lent to this bot's universe: anyone who manages a bot may put it on
 * their own key (#709). Someone else's key is never offered; if the bot is on one, it is shown with its owner's name and the
 * provider (never the key's own name, which is the owner's), and the viewer can move the bot off it to Universe AI or a key of theirs.
 * Each key says if it is Working or Down and what its bots do then, so the picker can say that Universe AI answers until it's back.
 * Nobody, super admins included, is offered the server's providers any more: a bot runs on Universe AI, which follows the
 * Default, or on a lent key. A bot still pinned to a provider is shown as it is, and Universe AI can replace it.
 *
 * The page's Vision row (where the bot's images go) is worked out from the same facts, so each key and Universe AI say which
 * model they run and whether it sees images, and each key which models with Vision it could look at images with.
 *
 * Since #575 a bot picks its own model on a key: each of the viewer's keys lists the models the lend here allows, with what
 * the provider says about each (Tools, Vision), and the bot's own pick comes back as `currentModel`.
 *
 * Since #666 Universe AI and each key also say their longest reply and steps, so the bot page can offer only lower ones.
 * Since #673 each model also says the longest reply it can write, when its provider says, so the page can show where it stops.
 */

/** A key's (or Universe AI's) longest reply in tokens and steps in one reply: a bot on it can lower them, never raise them. */
export type BotLimitCeiling = Pick<ReplyLimits, 'reply' | 'steps'>;

const ceilingOf = (limits: ReplyLimits): BotLimitCeiling => ({ reply: limits.reply, steps: limits.steps });
export interface KeyModelOption {
  id: string;
  tools?: boolean;
  vision?: boolean;
  context?: number;
  /** The longest reply it can write, in tokens (#673). */
  output?: number;
}

/** The page's "For each kind of work": a model and a thinking level for each (lib/brick-work.ts). */
export interface BotWorkOptions {
  /** Chat's model, as it runs now. */
  chatModel: string | null;
  /** Whether a kind may run on another model than chat: on the viewer's own key, never on Universe AI. */
  pickModel: boolean;
  /** Each kind this bot has, as it runs. `same`: nothing is saved for it, so it follows chat. `model` null: chat's model. */
  kinds: { kind: WorkKind; model: string | null; level: ThinkingLevel; same: boolean }[];
  /** The levels each model offers here, by model id. */
  levels: Record<string, ThinkingLevel[]>;
}

export interface BotAiOptions {
  /** The bot's current ref ("universe-ai", a provider id, a key id, or null). */
  current: string | null;
  /** The bot's own model on its key (null: the key's check model, or not on a key). */
  currentModel: string | null;
  universeAi: { available: boolean; model: string | null; supportsVision: boolean | null; limits: BotLimitCeiling };
  /** Who made the bot (the viewer, for a bot not made yet). */
  maker: { id: string; name: string | null } | null;
  viewerIsMaker: boolean;
  /** The viewer's own keys lent to this bot's universe. */
  keys: { id: string; name: string; kind: string | null; kindLabel: string; /** The provider's logo file in `public/ai-providers/` (without `.svg`), or what is drawn instead. */ logo: string | null; plainIcon: 'plug' | 'chip' | null; group: 'own-computer' | 'hosted' | null; /** The person typed the key's address (their own computer, or their own server for a hosted kind): images never leave it unless they pick it (the Vision default). */ addressTyped: boolean; universeName: string; status: 'working' | 'down'; /** Replies in a row its provider turned down as a request it will not take; 3 or more is "refusing" (still Working, nothing moves). */ refusedReplies: number; ifDown: 'universe-ai' | 'stop'; model: string | null; /** The longest reply its check model can write, when known (#673). */ output: number | null; supportsVision: boolean | null; visionModels: string[]; /** The models the lend here allows (null when the provider's list could not be loaded, with why). */ models: KeyModelOption[] | null; modelsProblem: string | null; /** The lend here allows only some models. */ limited: boolean; limits: BotLimitCeiling }[];
  /** The key the bot is on now, when it is a personal key: whose it is and what it is called (its own name for the viewer's own key, "Sara’s DeepSeek" for anyone else's). */
  currentKey: { id: string; name: string; ownerName: string | null; mine: boolean; status: 'working' | 'down'; /** Replies in a row its provider turned down as a request it will not take; 3 or more is "refusing" (still Working, nothing moves). */ refusedReplies: number; ifDown: 'universe-ai' | 'stop'; logo: string | null; plainIcon: 'plug' | 'chip' | null; group: 'own-computer' | 'hosted' | null; addressTyped: boolean; model: string | null; /** The longest reply the bot's model can write, when known (#673). */ output: number | null; supportsVision: boolean | null; visionModels: string[]; limits: BotLimitCeiling } | null;
  /** What the owner picked for the bot's images (null = nothing picked), and, for "Another model", the key picked and whether it can be used now. */
  vision: { saved: VisionPick | null; savedKey: { name: string; problem: AnotherProblem | null } | null };
  /** Null when the viewer may not choose here: a bot not made yet, someone else's key, or a pinned provider. */
  work: BotWorkOptions | null;
  /** Always null now. The field stays so a game build that still reads it shows no pin choice. */
  providers: null;
}

export type BotAiOptionsResult = { ok: true; options: BotAiOptions } | { ok: false; status: 403 | 404; error: string };

/**
 * The replies in a row a key's model refused for THIS bot (3 or more is "refusing"): its own run, not the key's. A Brick whose own
 * replies work is never told its key is refusing, and a Brick refused once is not shown another's run. Nothing for a Down key, which
 * says Down.
 */
function refusedFor(key: { downSince: Date | null; refusedBricks?: unknown }, botId: string | undefined): number {
  return key.downSince || !botId ? 0 : readRefusedBricks(key.refusedBricks)[botId] ?? 0;
}

export async function botAiOptions(input: {
  viewer: { id: string; isSuperAdmin: boolean };
  botId?: string | null;
  roomId?: string | null;
}): Promise<BotAiOptionsResult> {
  const bot = input.botId
    ? await prisma.bot.findUnique({
        where: { id: input.botId },
        select: { id: true, roomId: true, ownerId: true, deletedAt: true, aiProviderRef: true, aiModel: true, aiWork: true, behaviorConfig: true, createdById: true, createdBy: { select: { id: true, name: true } } },
      })
    : null;
  if (input.botId && !bot) return { ok: false, status: 404, error: 'Brick not found' };
  // A Brick (game #1992) has no room, so no universe lends it keys and no room's rules say who may choose. Only its owner
  // chooses, and only from their own keys, all of them, with all of each key's models. To anyone else, a super admin
  // included, it is a bot that does not exist.
  const brickOfViewer = bot && isBrick(bot) ? bot : null;
  if (brickOfViewer && !ownsBrick(brickOfViewer, input.viewer.id)) return { ok: false, status: 404, error: brickHasNoRoomText(brickOfViewer, { userId: input.viewer.id }) };
  const roomId = bot?.roomId ?? input.roomId;
  if (!brickOfViewer && !roomId) return { ok: false, status: 404, error: 'Room not found' };

  const room = roomId
    ? await prisma.room.findUnique({
        where: { id: roomId },
        select: { world: { select: { universe: { select: { id: true, name: true } } } } },
      })
    : null;
  if (!brickOfViewer && !room) return { ok: false, status: 404, error: 'Room not found' };
  // Choosing what a bot runs on is part of managing bots there; for a bot that exists, the same bar as reading its
  // configuration, so a bot's own Manage rules also decide who learns whose key it runs on
  const allowed = brickOfViewer
    || input.viewer.isSuperAdmin
    || (bot
      ? await canManageThisBot(input.viewer.id, null, { id: bot.id, createdById: bot.createdById, roomId: roomId ?? null, ownerId: null, deletedAt: null }, { creatorPasses: false })
      : await canManageBots(input.viewer.id, roomId as string));
  if (!allowed) {
    return { ok: false, status: 403, error: 'You do not have permission to manage Bricks in this room' };
  }
  // A Brick stands in no universe: its keys are not lent anywhere, and nothing is limited by a lend
  const universe = room ? room.world.universe : null;

  const viewer = await prisma.user.findUnique({ where: { id: input.viewer.id }, select: { id: true, name: true } });
  const maker = bot ? bot.createdBy : viewer;
  const viewerIsMaker = !!maker && maker.id === input.viewer.id;

  const [universeAi, ownKeys, current, serverLimits] = await Promise.all([
    resolveUniverseAiProvider(),
    prisma.botsAiProvider.findMany({
      where: { ownerId: input.viewer.id, ...(universe ? { lends: { some: { universeId: universe.id } } } : {}) },
      orderBy: { createdAt: 'asc' },
      select: { providerId: true, name: true, type: true, endpoint: true, apiKeyEncrypted: true, settings: true, model: true, supportsVision: true, downSince: true, refusedBricks: true, ifDown: true, replyLimits: true, lends: { where: { universeId: universe?.id ?? '' }, select: { models: true } } },
    }),
    bot?.aiProviderRef && bot.aiProviderRef !== UNIVERSE_AI_REF
      ? prisma.botsAiProvider.findUnique({ where: { providerId: bot.aiProviderRef }, select: { providerId: true, name: true, ownerId: true, owner: { select: { name: true } }, endpoint: true, settings: true, model: true, supportsVision: true, downSince: true, refusedBricks: true, ifDown: true, replyLimits: true, lends: { where: { universeId: universe?.id ?? '' }, select: { models: true } } } })
      : Promise.resolve(null),
    getServerLimits(),
  ]);

  // Each key's models, asked of its provider (kept a few minutes), then kept to what the lend here allows and to the ones
  // that can call tools: every bot reply offers them, so a model the provider says calls none would never reply (#706)
  const keyLists = await Promise.all(
    ownKeys.map(async (key) => {
      const lend = lendModels(key.lends[0]?.models);
      const list = await keyModels(key).catch(() => ({ ok: false as const, message: 'Its models could not be loaded. Try again.' }));
      if (!list.ok) return { lend, models: null, problem: list.message };
      return { lend, models: allowedModels(list.models, lend).map((id) => ({ id, ...modelFactsOf(key, id) })).filter(canCallTools), problem: null };
    }),
  );
  const currentLend = current ? lendModels(current.lends[0]?.models) : null;
  const currentModel = current && bot ? servedModel(bot, current, currentLend) : null;

  const saved = readVisionPick(bot?.behaviorConfig);
  const savedKey = saved?.choice === 'another' && bot ? await savedVisionKey(saved, { id: bot.id, createdById: bot.createdById, roomId: bot.roomId, ownerId: bot.ownerId, deletedAt: bot.deletedAt }, current?.ownerId ?? null, input.viewer.id) : null;

  let work: BotWorkOptions | null = null;
  if (bot?.aiProviderRef === UNIVERSE_AI_REF && universeAi) {
    work = workOptions(bot, UNIVERSE_AI_REF, await withLevelFacts(universeAi), universeAi.model, [], serverLimits.universeAiThinking);
  } else if (bot?.aiProviderRef) {
    // The key's owner, for their key: the same rule as picking its model
    const index = ownKeys.findIndex((key) => key.providerId === bot.aiProviderRef);
    if (index >= 0) work = workOptions(bot, bot.aiProviderRef, ownKeys[index], currentModel ?? ownKeys[index].model, (keyLists[index].models ?? []).map((model) => model.id), 'own');
  }

  return {
    ok: true,
    options: {
      work,
      current: bot?.aiProviderRef ?? null,
      currentModel: bot?.aiModel ?? null,
      universeAi: { available: !!universeAi, model: universeAi?.model ?? null, supportsVision: universeAi?.supportsVision ?? null, limits: ceilingOf(serverLimits.universeAi) },
      maker: maker ? { id: maker.id, name: maker.name } : null,
      viewerIsMaker,
      keys: ownKeys.map((key, index) => {
        const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
        const { lend, models, problem } = keyLists[index];
        return { id: key.providerId, name: key.name, kind: info?.kind ?? null, kindLabel: info?.label ?? 'AI', logo: info?.logo ?? null, plainIcon: info?.logo ? null : info?.plainIcon ?? 'chip', group: info?.group ?? null, addressTyped: isTypedEndpoint(info, key.endpoint), universeName: universe?.name ?? '', status: key.downSince ? 'down' : 'working', refusedReplies: refusedFor(key, bot?.id), ifDown: isIfDown(key.ifDown) ? key.ifDown : 'universe-ai', model: key.model, output: key.model ? modelFactsOf(key, key.model).output ?? null : null, supportsVision: key.supportsVision, visionModels: keyVisionModels(key).filter((model) => !lend || lend.includes(model)), models, modelsProblem: problem, limited: !!lend, limits: ceilingOf(keyReplyLimits(key)) };
      }),
      // The model the bot is served, and the key's own Vision models, as the server reads them when it picks one for images
      currentKey:
        current && current.ownerId
          ? { id: current.providerId, name: keyNameFor(current, input.viewer.id), ownerName: current.owner?.name ?? null, mine: current.ownerId === input.viewer.id, status: current.downSince ? 'down' : 'working', refusedReplies: refusedFor(current, bot?.id), ifDown: isIfDown(current.ifDown) ? current.ifDown : 'universe-ai', ...currentIcon(current.settings), group: kindInfo((current.settings as { kind?: unknown } | null)?.kind)?.group ?? null, addressTyped: isTypedEndpoint(kindInfo((current.settings as { kind?: unknown } | null)?.kind), current.endpoint), model: currentModel ?? current.model, output: (currentModel ?? current.model) ? modelFactsOf(current, (currentModel ?? current.model) as string).output ?? null : null, supportsVision: currentModel ? modelSupportsVision(current, currentModel) : current.supportsVision, visionModels: keyVisionModels(current).filter((model) => !currentLend || currentLend.includes(model)), limits: ceilingOf(keyReplyLimits(current)) }
          : null,
      vision: { saved, savedKey },
      providers: null,
    },
  };
}

function workOptions(
  bot: { roomId: string | null; aiWork: unknown },
  ref: string,
  provider: ThinkingProvider & { model: string | null },
  chatModel: string | null,
  /** The models a kind may be given (none on Universe AI). */
  models: string[],
  cap: UniverseCap,
): BotWorkOptions {
  const choices = readWork(bot.aiWork, ref);
  const chatLevel = choices.chat?.level ?? 'own';
  const kinds = workKindsFor(bot.roomId === null).map((kind) => {
    const choice = choices[kind];
    // A saved model the key no longer offers here runs on chat's, and is shown that way
    const model = kind !== 'chat' && choice?.model && models.includes(choice.model) ? choice.model : null;
    return { kind, model, level: runLevel(ref, provider, model ?? chatModel, choice?.level ?? chatLevel, cap), same: kind !== 'chat' && !choice };
  });
  const offered = [...new Set([...models, ...(chatModel ? [chatModel] : [])])];
  return { chatModel, pickModel: ref !== UNIVERSE_AI_REF, kinds, levels: Object.fromEntries(offered.map((model) => [model, levelsOf(ref, provider, model, cap)])) };
}

/** The key picked for "Another model", by name, and why it can't be used now (null when it can). */
async function savedVisionKey(
  saved: Extract<VisionPick, { choice: 'another' }>,
  bot: { id: string; createdById: string | null; roomId: string | null; ownerId: string | null; deletedAt: Date | null },
  mainKeyOwnerId: string | null,
  viewerId: string
): Promise<{ name: string; problem: AnotherProblem | null }> {
  // A room bot has a room and no owner; a Brick its owner and no room
  const usable = await usableVisionKey(saved, bot, { mainKeyOwnerId });
  const problem = usable.ok ? null : usable.problem;
  if (!usable.key) return { name: 'A key that was removed', problem };
  // Someone else's key is named by whose it is, as the key the bot runs on is (#709)
  const owner = usable.key.ownerId && usable.key.ownerId !== viewerId
    ? await prisma.user.findUnique({ where: { id: usable.key.ownerId }, select: { name: true } })
    : null;
  return { name: keyNameFor({ ...usable.key, owner }, viewerId), problem };
}

/** What a key's card draws before its name: its provider's logo, else a plug (any server) or a chip. */
function currentIcon(settings: unknown): { logo: string | null; plainIcon: 'plug' | 'chip' | null } {
  const info = kindInfo((settings as { kind?: unknown } | null)?.kind);
  return { logo: info?.logo ?? null, plainIcon: info?.logo ? null : info?.plainIcon ?? 'chip' };
}

/** A key as the viewer sees it on the bot page: their own by its name, anyone else's by whose it is and what it runs on. */
function keyNameFor(key: { name: string; ownerId: string | null; owner: { name: string | null } | null; settings: unknown }, viewerId: string): string {
  if (key.ownerId === viewerId) return key.name;
  const label = kindInfo((key.settings as { kind?: unknown } | null)?.kind)?.label ?? 'AI';
  return `${key.owner?.name ?? 'Someone'}’s ${label}`;
}
