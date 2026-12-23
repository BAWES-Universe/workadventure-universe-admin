import { createHash } from 'crypto';
import { decryptApiKey } from '@/lib/encryption';
import { allowKeyAttempt, probeChat, refusedTinyRequest, withinTime } from '@/lib/ai-key-models';
import { kindInfo } from '@/lib/ai-key-kinds';
import { prisma } from '@/lib/db';
import { KEY_FOR_BOT_TEXT, checkKeyForBot, type BotForKey } from '@/lib/ai-key-pay';
import { canCallTools, keyModels, modelFactsOf, noToolsWords } from '@/lib/ai-key-model-list';
import { UNIVERSE_AI_MISSING, UNIVERSE_AI_REF, resolveUniverseAiProvider } from '@/lib/universe-ai';

export interface BotContext {
  /** Who is saving the bot (null for the bot server's admin token). */
  actorId: string | null;
  /** Who made the bot; for a new bot, the person saving it. */
  makerId: string | null;
  /** The room the bot will stand in. Null for a Brick, which has none: then `ownerId` says whose it is. */
  roomId: string | null;
  /** A Brick's owner (game #1992). Left out for a room bot. */
  ownerId?: string | null;
  /** The bot being saved; null for a bot not made yet. */
  botId: string | null;
}

/**
 * A bot's aiProviderRef is the providerId of a BotsAiProvider row. The column has no foreign key,
 * so the write routes check it here: a bot may only point at a provider that exists.
 *
 * An empty or null ref is always allowed (the bot then has no provider). "universe-ai" is allowed while Universe AI has
 * a provider to run on (#374). A personal key is accepted only when the person saving owns it, has lent it to the bot's
 * universe and manages the bot (see lib/ai-key-pay.ts, #709): anyone who manages a bot may put it on their own key, never
 * on someone else's. `bot` says who and where. A ref equal to the bot's
 * current value is also allowed, so a bot whose provider was deleted can still be saved without
 * changing it.
 *
 * Returns an error message for the caller to send as a 400, or null when the ref is acceptable.
 */
export async function checkAiProviderRef(
  ref: string | null | undefined,
  currentRef?: string | null,
  bot?: BotContext
): Promise<string | null> {
  if (ref === undefined || ref === null || ref === '') {
    return null;
  }
  if (currentRef !== undefined && currentRef !== null && ref === currentRef) {
    return null;
  }
  if (ref === UNIVERSE_AI_REF) {
    return (await resolveUniverseAiProvider()) ? null : UNIVERSE_AI_MISSING;
  }
  const provider = await prisma.botsAiProvider.findUnique({
    where: { providerId: ref },
    select: { providerId: true, ownerId: true },
  });
  if (provider && !provider.ownerId) return null;
  // A personal key (#374, #709) is put on a bot only by its owner, in a universe it is lent to. Anyone else's key (and a
  // save with no bot to judge) gets the same "does not exist" as for a key that isn't there.
  if (provider && bot && bot.actorId && provider.ownerId === bot.actorId) {
    const verdict = await checkKeyForBot({ keyId: ref, keyOwnerId: provider.ownerId, bot: botOf(bot) });
    return verdict.ok ? null : KEY_FOR_BOT_TEXT[verdict.reason];
  }
  return `AI provider "${ref}" does not exist`;
}

/**
 * What a live check of a Brick's model stood on: the key row it read and used. The save compares this with the key row it commits against, so a key
 * edited meanwhile (its address moved in another tab, its key or kind swapped) never lets an approval for the old one stand.
 */
export interface ProbedKey {
  keyId: string;
  /** A one-way digest of the address, the sealed key and the kind: nothing secret is kept, and any change to one of them changes it. */
  version: string;
}

/** The same digest for the columns a check reads, whether they come from the row read for the check or from the row read again at the save. */
export function keyVersionOf(key: { endpoint: string | null; apiKeyEncrypted: string | null; kind: unknown }): string {
  return createHash('sha256').update(JSON.stringify([key.endpoint ?? null, key.apiKeyEncrypted ?? null, typeof key.kind === 'string' ? key.kind : null])).digest('hex');
}

const settingsKind = (settings: unknown): unknown => (settings && typeof settings === 'object' && 'kind' in settings ? (settings as { kind: unknown }).kind : undefined);

/**
 * A bot's own model on a person's key (#575), checked when a bot is saved with `aiModel`. Leaving it out, null (the key's
 * check model) and the model the bot already has on the same key are fine. Otherwise the bot must be on a person's key,
 * the person saving must own that key (the same rule as putting the bot on the key), and the model
 * must be one the key's provider lists, says can call tools, and the lend to the bot's universe allows.
 *
 * Returns an error message for the caller to send as a 400, or null when the model is acceptable. `onProbed` is told which key row a live
 * check of a Brick's model stood on (see ProbedKey), for the save to compare at commit.
 */
export async function checkBotModel(
  model: string | null | undefined,
  context: BotContext & { ref: string | null; currentRef: string | null; currentModel: string | null },
  onProbed?: (probed: ProbedKey) => void
): Promise<string | null> {
  if (model === undefined || model === null) return null;
  if (context.ref === context.currentRef && model === context.currentModel) return null;
  const key = context.ref
    ? await prisma.botsAiProvider.findUnique({
        where: { providerId: context.ref },
        select: { providerId: true, ownerId: true, endpoint: true, apiKeyEncrypted: true, settings: true, model: true },
      })
    : null;
  if (!key || !key.ownerId) return 'A model can be picked only for a Brick on your own AI key.';
  if (!context.actorId || key.ownerId !== context.actorId) return ONLY_OWNER_PICKS_MODEL;
  const verdict = await checkKeyForBot({ keyId: key.providerId, keyOwnerId: key.ownerId, bot: botOf(context) });
  if (!verdict.ok) return KEY_FOR_BOT_TEXT[verdict.reason];
  if (verdict.lendModels && !verdict.lendModels.includes(model)) return 'That model isn’t allowed in this universe. Pick one the key allows here.';
  const startedAt = Date.now();
  const kind = settingsKind(key.settings);
  const brickInfo = context.roomId === null ? kindInfo(kind) : null;
  // A Brick pick has one wait for the list, the address check and the chat probes. The list is shared with other callers, so giving up on it
  // only stops waiting: the list itself is left running
  // (a key whose kind is not known has no label and gets the shorter wait, then the same answer as below)
  let list;
  if (context.roomId === null) {
    const waited = await withinTime(keyModels(key), (brickInfo?.group === 'own-computer' ? 120_000 : 30_000) - (Date.now() - startedAt));
    if (!waited.done) return `${brickInfo?.label ?? 'This key'} didn’t answer. Try again in a moment.`;
    list = waited.value;
  } else {
    list = await keyModels(key);
  }
  if (!list.ok) return list.message;
  if (!list.models.includes(model)) return 'That model isn’t on this key’s list. Pick one it has.';
  if (!canCallTools(modelFactsOf(key, model))) return noToolsWords(model);
  // Only a changed pick for a personal Brick. Room bots still use the list and lend checks above.
  if (context.roomId !== null) return null;
  if (!allowKeyAttempt(context.actorId)) return 'Too many tries. Wait a minute and try again.';
  const info = brickInfo;
  if (!info) return 'This key’s type is not known.';
  let apiKey: string | undefined;
  try {
    apiKey = key.apiKeyEncrypted ? decryptApiKey(key.apiKeyEncrypted) : undefined;
  } catch {
    return 'The saved key can’t be read. Add it again.';
  }
  // The check stands on this row as it was read: the save refuses to commit if the key is not the same by then
  onProbed?.({ keyId: key.providerId, version: keyVersionOf({ endpoint: key.endpoint, apiKeyEncrypted: key.apiKeyEncrypted, kind }) });
  const target = { startedAt, kind: info.kind, address: key.endpoint ?? undefined, apiKey, model, ...(!list.listed ? { noList: true } : {}) };
  const chat = await probeChat({ ...target, withTool: true });
  if (chat.ok) return null;
  // A tiny request refused on the chat route, or on the Responses route a model was sent to (`badRequest`), says nothing about the key or the model
  if (!refusedTinyRequest(chat)) return chat.message;
  // As in Add key and Edit key, a plain reply distinguishes a tool refusal from rejection of the tiny probe itself.
  const plain = await probeChat(target);
  if (plain.ok) return noToolsWords(model);
  if (plain.reason !== 'request') return plain.message;
  return list.listed ? null : chat.message;
}

/** Someone else's key: its model is its owner's to pick, as the key is theirs to put a bot on. */
export const ONLY_OWNER_PICKS_MODEL = 'Only the key’s owner can pick its model.';

/** A bot saved through a room's bot editor is a room bot (a room and no owner); a Brick's owner saving it names no room. */
function botOf(context: BotContext): BotForKey {
  return { id: context.botId, createdById: context.makerId, roomId: context.roomId, ownerId: context.roomId === null ? context.ownerId ?? null : null, deletedAt: null, visitOfBotId: null };
}
