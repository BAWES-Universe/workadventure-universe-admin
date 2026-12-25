import { prisma } from '@/lib/db';
import { cleanModelId } from '@/lib/ai-key-models';
import { checkKeyForBot, type KeyForBot } from '@/lib/ai-key-pay';
import { RECHECK_MS } from '@/lib/key-recheck';
import { canCallTools, lendModels, modelFactsOf, servedModel, wantedModel } from '@/lib/ai-key-model-list';

/** Models only a lend names, with no bot on or picking them: fallbacks, so no more than this many are asked. */
const LEND_NAMES_ASKED = 20;

/**
 * Every model the live Bricks and room bots on this key may be answered with, the owner's and, on a lent key, anyone's the
 * lend lets in: what a key is asked about before it is judged. The models they reply on now come first, then the ones they
 * picked, then the rest their lends name (a bot whose pick doesn't work is served one of those).
 */
export async function botModels(key: { providerId: string; ownerId: string | null; model?: string | null; settings: unknown }, kind: string): Promise<string[]> {
  if (!key.ownerId) return [];
  const onKey = { aiProviderRef: key.providerId, deletedAt: null };
  const bots = await prisma.bot.findMany({
    where: onKey,
    select: { id: true, createdById: true, roomId: true, ownerId: true, deletedAt: true, aiModel: true, room: { select: { world: { select: { universeId: true } } } } },
    orderBy: [{ aiModel: 'asc' }, { id: 'asc' }],
  });
  if (bots.length === 0) return [];
  const [lends, rules] = await Promise.all([
    prisma.aiKeyLend.findMany({ where: { providerId: key.providerId }, select: { universeId: true, models: true } }),
    prisma.botAccessRule.findMany({ where: { bot: onKey }, select: { botId: true }, distinct: ['botId'] }),
  ]);
  const lentTo = new Map(lends.map((lend) => [lend.universeId, lendModels(lend.models)]));
  const ruled = new Set(rules.map((rule) => rule.botId));
  const serving = { model: key.model ?? null, settings: key.settings };
  const now = new Set<string>();
  const picked = new Set<string>();
  const named = new Set<string>();
  // Bots of one room with no rules of their own are let in or not alike, so the room is looked up once
  const verdicts = new Map<string, Promise<KeyForBot>>();
  const clean = (model: string | null) => (model ? cleanModelId(model, kind) : null);
  for (const bot of bots) {
    const universeId = bot.room?.world.universeId;
    if (bot.roomId !== null && (!universeId || !lentTo.has(universeId))) continue;
    // A Brick answers its owner with every model of the key, and visitors in any universe the key is lent to with that lend's
    const uses = bot.roomId === null ? [null, ...lentTo.values()] : [lentTo.get(universeId!) ?? null];
    const adds = uses.map((lend) => ({
      served: clean(servedModel(bot, serving, lend)),
      wanted: clean(wantedModel(bot, serving, lend)),
      others: (lend ?? []).filter((model) => canCallTools(modelFactsOf({ settings: key.settings, model: key.model ?? null }, model))).map((model) => cleanModelId(model, kind)),
    }));
    const have = (model: string) => now.has(model) || picked.has(model) || named.has(model);
    const nothingNew = adds.every((add) => (!add.served || now.has(add.served)) && (!add.wanted || have(add.wanted)) && add.others.every(have));
    if (nothingNew) continue;
    const place = bot.roomId === null || ruled.has(bot.id) ? bot.id : bot.roomId;
    let verdict = verdicts.get(place);
    if (!verdict) {
      verdict = checkKeyForBot({ keyId: key.providerId, keyOwnerId: key.ownerId, bot });
      verdicts.set(place, verdict);
    }
    if (!(await verdict).ok) continue;
    for (const add of adds) {
      if (add.served) now.add(add.served);
      if (add.wanted) picked.add(add.wanted);
      for (const model of add.others) named.add(model);
    }
  }
  const rest = [...named].filter((model) => !now.has(model) && !picked.has(model)).sort();
  // More than are asked at once: each check period starts further on, so none of them is left out for good
  const from = rest.length > LEND_NAMES_ASKED ? (Math.floor(Date.now() / RECHECK_MS) * LEND_NAMES_ASKED) % rest.length : 0;
  const spare = [...rest.slice(from), ...rest.slice(0, from)].slice(0, LEND_NAMES_ASKED);
  return [...new Set([...now, ...picked, ...spare])];
}
