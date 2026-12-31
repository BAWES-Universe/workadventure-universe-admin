import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { kindInfo, type AiKeyKind } from '@/lib/ai-key-kinds';
import { takesMyKey } from '@/lib/brick-own-key';
import { activeMember } from '@/lib/brick-members';
import { isIfDown, readRefusedBricks, REFUSED_REPLIES_TO_SHOW, type DownReason } from '@/lib/ai-key-health';
import type { ModelFacts } from '@/lib/ai-key-models';
import { cleanFacts, isRefusedModel, knownModels, lendModels, listedFine, modelFactsOf, noModelWorks, refusedModels, servedModel, wantedModel } from '@/lib/ai-key-model-list';
import { readReplyLimits, type ReplyLimits } from '@/lib/bot-limit-values';

export type { AiKeyKind };

/**
 * Personal AI keys (#374). A key is a BotsAiProvider row with an `ownerId`; the rows with none are the server's own
 * providers, which these functions never touch. Kinds are what a person picks (LM Studio, DeepSeek, ...); each one
 * is stored as a provider `type` the bot server already speaks, with its kind kept in `settings.kind`.
 */

/** What the AI keys page shows for one key. Never holds the key, encrypted or not. */
export interface AiKeySummary {
  id: string;
  name: string;
  kind: AiKeyKind | null;
  kindLabel: string;
  /** The model the key is checked with (#575). Each bot picks its own; for a provider with no model list it is the only one. */
  model: string | null;
  /** How many models the provider listed when last asked; null when it doesn't list them, or hasn't been asked since #575. */
  modelCount: number | null;
  /** Its models with nothing marked against them, idle ones too. */
  modelsFine: number;
  /** What the provider said about the model when the key was added or its model changed; empty when it said nothing. */
  caps: ModelFacts;
  /** The host of an own-computer key's address, e.g. "lm.example.com"; null for a hosted key. */
  address: string | null;
  /** The last four characters of a hosted key. */
  last4: string | null;
  month: { replies: number; tokens: number };
  /** The shared Bricks of other people whose chats with the owner the owner chose to run on this key. */
  yourChats: string[];
  /** The universes it is lent to, and the bots running on it there with their replies this month. */
  lentTo: {
    universeId: string;
    universeName: string;
    /** The key's owner owns that universe. */
    ownedByYou: boolean;
    /** Which of the key's models bots there may use (#575): null for all of them. */
    models: string[] | null;
    /**
     * Each bot with the model it replies with (its own pick, else the key's check model, kept to what the lend allows), and
     * the longest reply that model can write when its provider says (#673).
     */
    bots: { id: string; name: string; replies: number; model: string | null; output: number | null }[];
  }[];
  /** "working", or "down" with when it went down (ISO) and why. */
  status: 'working' | 'down';
  downSince: string | null;
  downReason: DownReason | null;
  /** The most replies in a row the provider turned down as a request it will not take for any one Brick on this key; 3 or more is "Refusing requests" (the key is still Working). */
  refusedReplies: number;
  /** The owner's own Bricks on this key whose replies the model refused (none unless the key is refusing), with the model each replies with: the only ones its buttons act on. */
  bricks: { id: string; name: string; model: string | null }[];
  /** Models its provider refuses on this key: offered to nobody and served to no Brick until each answers again. */
  notWorking: string[];
  /** The one model every Brick set to a Not working model replies with meanwhile; null when they differ, one of them has none, or no Brick is set to one. */
  repliesWith: string | null;
  /** What its bots do while it is down. */
  ifDown: 'universe-ai' | 'stop';
  /** The reply limits of bots on this key (#666), the recommended value for any its owner never changed. */
  limits: ReplyLimits;
  createdAt: string;
}

const asDownReason = (value: string | null): DownReason => (value === 'rejected' || value === 'errors' || value === 'credit' || value === 'model' ? value : 'stopped');

/** The model facts saved on a key (`settings.caps`): only the ones that are well-formed. */
function capsOf(settings: unknown): ModelFacts {
  return cleanFacts(typeof settings === 'object' && settings !== null ? (settings as { caps?: unknown }).caps : null);
}

function hostOf(endpoint: string | null): string | null {
  if (!endpoint) return null;
  try {
    return new URL(endpoint).host;
  } catch {
    return null;
  }
}

export function startOfMonth(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** `bricks`: each Brick on the key with what it may use where it replies (`lend`, null for all of the key's models). */
function oneStandIn(key: { model: string | null; settings: unknown }, bricks: { aiModel: string | null; lend: string[] | null }[]): string | null {
  const served = bricks
    .filter(({ aiModel, lend }) => {
      const wanted = wantedModel({ aiModel }, key, lend);
      return wanted !== null && isRefusedModel(key.settings, wanted);
    })
    .map(({ aiModel, lend }) => (noModelWorks({ aiModel }, key, lend) ? null : servedModel({ aiModel }, key, lend)));
  return new Set(served).size === 1 ? served[0] : null;
}

/** The caller's own keys, oldest first, each with what it spent this month. */
export async function listAiKeys(ownerId: string): Promise<AiKeySummary[]> {
  // The keys (with each Brick's run of refused replies) and the owner's Bricks (with the model each is on) are read in ONE repeatable-read snapshot: a
  // model saved between two separate reads would show the new model with the count the save just cleared (a statement of its own is not enough)
  const [rows, ownBricks] = await prisma.$transaction(
    [
      prisma.botsAiProvider.findMany({
        where: { ownerId },
        orderBy: { createdAt: 'asc' },
        select: { providerId: true, name: true, model: true, endpoint: true, apiKeyLast4: true, settings: true, createdAt: true, downSince: true, downReason: true, refusedBricks: true, ifDown: true, replyLimits: true },
      }),
      // The owner's Bricks have no room, so the lends below never list them
      prisma.bot.findMany({
        where: { ownerId, aiProviderRef: { not: null }, deletedAt: null },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, aiProviderRef: true, aiModel: true },
      }),
    ],
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  if (rows.length === 0) return [];
  // A failed reply is not one of the replies, but the tokens its finished calls used were still spent on the key
  const usage = await prisma.botsAiUsage.groupBy({
    by: ['providerId', 'error', 'midReplyCheck'],
    where: { providerId: { in: rows.map((row) => row.providerId) }, timestamp: { gte: startOfMonth() } },
    _sum: { apiCalls: true, tokensUsed: true },
  });
  const spent = new Map<string, { apiCalls: number; tokensUsed: number }>();
  for (const entry of usage) {
    // Never null here: the filter names the keys
    if (!entry.providerId) continue;
    const sum = spent.get(entry.providerId) ?? { apiCalls: 0, tokensUsed: 0 };
    // Nor is the check of a message sent mid-reply a reply: its tokens were spent on the key all the same
    if (!entry.error && !entry.midReplyCheck) sum.apiCalls += Number(entry._sum.apiCalls ?? 0);
    sum.tokensUsed += Number(entry._sum.tokensUsed ?? 0);
    spent.set(entry.providerId, sum);
  }

  // Where each key is lent, and which bots run on it there (a bot is on a key when its ref is the key's id)
  const ids = rows.map((row) => row.providerId);
  const [chosen, lends, bots, perBot] = await Promise.all([
    prisma.brickMember.findMany({
      where: { userId: ownerId, state: 'joined', aiKeyId: { in: ids }, bot: { deletedAt: null } },
      orderBy: { botId: 'asc' },
      select: { aiKeyId: true, botId: true, bot: { select: { name: true, aiProviderRef: true } } },
    }),
    prisma.aiKeyLend.findMany({
      where: { providerId: { in: ids } },
      orderBy: { lentAt: 'asc' },
      select: { providerId: true, models: true, universe: { select: { id: true, name: true, ownerId: true } } },
    }),
    prisma.bot.findMany({
      where: { aiProviderRef: { in: ids } },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, aiProviderRef: true, aiModel: true, deletedAt: true, room: { select: { world: { select: { universeId: true } } } } },
    }),
    prisma.botsAiUsage.groupBy({
      by: ['providerId', 'botId'],
      where: { providerId: { in: ids }, error: false, midReplyCheck: false, timestamp: { gte: startOfMonth() } },
      _sum: { apiCalls: true },
    }),
  ]);
  const keyIds = new Set(ids);
  const bricks = ownBricks.filter((brick) => brick.aiProviderRef !== null && keyIds.has(brick.aiProviderRef));
  const repliesOf = new Map(perBot.map((entry) => [`${entry.providerId}:${entry.botId}`, Number(entry._sum.apiCalls ?? 0)]));
  // Only the chats the key is really answering: not a Brick since moved to a provider of its own, nor one they are out of
  const theirs: { aiKeyId: string | null; name: string }[] = [];
  for (const one of chosen) {
    if (takesMyKey(one.bot.aiProviderRef) && (await activeMember(one.botId, ownerId))) theirs.push({ aiKeyId: one.aiKeyId, name: one.bot.name });
  }
  return rows.map((row) => {
    const settings = (row.settings ?? {}) as { kind?: unknown; modelCount?: unknown };
    // Each of the owner's Bricks on this key has its own run, shown from its third refusal: one refused once is not shown with another's
    const runs = row.downSince ? {} : readRefusedBricks(row.refusedBricks);
    // ...and only while it still replies on the model it picked: on one marked Not working it is served another, so "nothing moves" would not be so
    const refused = bricks
      .filter((brick) => brick.aiProviderRef === row.providerId && (runs[brick.id] ?? 0) >= REFUSED_REPLIES_TO_SHOW && !isRefusedModel(row.settings, brick.aiModel ?? row.model ?? ''))
      .map((brick) => ({ id: brick.id, name: brick.name, model: brick.aiModel ?? row.model, count: runs[brick.id] }));
    const refusedBricks = refused.map((brick) => ({ id: brick.id, name: brick.name, model: brick.model }));
    const info = kindInfo(settings.kind);
    const sum = spent.get(row.providerId);
    // Where Bricks reply on this key: the owner's own (on all its models, and for other people on what each lend allows) and each lent universe's
    const lentHere = lends.filter((lend) => lend.providerId === row.providerId);
    const own = bricks.filter((brick) => brick.aiProviderRef === row.providerId);
    const replying = [
      ...own.flatMap((brick) => [null, ...lentHere.map((lend) => lendModels(lend.models))].map((lend) => ({ aiModel: brick.aiModel, lend }))),
      ...lentHere.flatMap((lend) =>
        bots.filter((bot) => bot.aiProviderRef === row.providerId && bot.room?.world.universeId === lend.universe.id).map((bot) => ({ aiModel: bot.aiModel, lend: lendModels(lend.models) })),
      ),
    ];
    return {
      id: row.providerId,
      name: row.name,
      kind: info?.kind ?? null,
      kindLabel: info?.label ?? 'AI',
      model: row.model,
      modelCount: typeof settings.modelCount === 'number' && settings.modelCount > 0 ? settings.modelCount : null,
      modelsFine:
        listedFine(row.settings) ??
        knownModels(row, [...own, ...bots.filter((bot) => bot.aiProviderRef === row.providerId && !bot.deletedAt)].map((brick) => brick.aiModel)).filter((model) => !isRefusedModel(row.settings, model)).length,
      caps: capsOf(row.settings),
      address: info?.group === 'own-computer' ? hostOf(row.endpoint) : null,
      last4: row.apiKeyLast4,
      month: { replies: Number(sum?.apiCalls ?? 0), tokens: Number(sum?.tokensUsed ?? 0) },
      yourChats: theirs.filter((one) => one.aiKeyId === row.providerId).map((one) => one.name),
      lentTo: lentHere
        .map((lend) => {
          const models = lendModels(lend.models);
          return {
            universeId: lend.universe.id,
            universeName: lend.universe.name,
            ownedByYou: lend.universe.ownerId === ownerId,
            models,
            bots: bots
              .filter((bot) => bot.aiProviderRef === row.providerId && bot.room?.world.universeId === lend.universe.id)
              .map((bot) => {
                // With every model it may use refused it replies on none of this key's, so none is named
                const model = noModelWorks(bot, row, models) ? null : servedModel(bot, row, models);
                return { id: bot.id, name: bot.name, replies: repliesOf.get(`${row.providerId}:${bot.id}`) ?? 0, model, output: model ? modelFactsOf(row, model).output ?? null : null };
              }),
          };
        }),
      status: row.downSince ? 'down' : 'working',
      downSince: row.downSince ? row.downSince.toISOString() : null,
      downReason: row.downSince ? asDownReason(row.downReason) : null,
      // Refusing only while a Brick of the owner's that was refused is still on this key: one moved off it (or deleted) leaves nothing to fix here
      refusedReplies: refused.length > 0 ? Math.max(...refused.map((brick) => brick.count)) : 0,
      bricks: refusedBricks,
      notWorking: Object.keys(refusedModels(row.settings)).sort(),
      repliesWith: oneStandIn(row, replying),
      ifDown: isIfDown(row.ifDown) ? row.ifDown : 'universe-ai',
      limits: readReplyLimits(row.replyLimits),
      createdAt: row.createdAt.toISOString(),
    };
  });
}
