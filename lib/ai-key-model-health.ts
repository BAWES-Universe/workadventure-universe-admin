import { prisma } from '@/lib/db';
import { kindInfo } from '@/lib/ai-key-kinds';
import { cleanModelId } from '@/lib/ai-key-models';
import { keyModels, knownModels, lendModels, modelSees, refusedModels } from '@/lib/ai-key-model-list';
import { lastAnswered } from '@/lib/ai-key-answered';
import { keyVisionModels, readVisionPick } from '@/lib/bot-vision';

/** One model on a key, as the AI keys page names it. */
export interface KeyModelHealth {
  id: string;
  /** Its provider refuses it on this key. */
  notWorking: boolean;
  /** When it last answered a Brick or Universe's check, on the key as it is now; null when not known. */
  answeredAt: string | null;
  /** A Brick has it look at pictures: those looks are not reported, so no time says nothing about it. */
  pictures: boolean;
}

/**
 * Every model on one of the caller's own keys, by name. The provider's list as last read (kept a few minutes), with any
 * refused model it no longer lists. With no list to read, the ones known from the key and the Bricks on it. Null when the
 * key is not theirs.
 */
export async function modelHealthOfKey(ownerId: string, providerId: string): Promise<KeyModelHealth[] | null> {
  const key = await prisma.botsAiProvider.findFirst({ where: { providerId, ownerId }, select: { providerId: true, model: true, supportsVision: true, endpoint: true, apiKeyEncrypted: true, settings: true } });
  if (!key) return null;
  const list = await keyModels(key);
  const [onIt, seeing, lends] = await Promise.all([
    prisma.bot.findMany({ where: { aiProviderRef: providerId, deletedAt: null }, select: { aiModel: true, behaviorConfig: true, room: { select: { world: { select: { universeId: true } } } } } }),
    // Bricks on any key that picked a model of this one to look at pictures
    prisma.bot.findMany({ where: { deletedAt: null, behaviorConfig: { path: ['vision', 'keyId'], equals: providerId } }, select: { behaviorConfig: true } }),
    prisma.aiKeyLend.findMany({ where: { providerId }, select: { universeId: true, models: true } }),
  ]);
  const kind = kindInfo((key.settings as { kind?: unknown } | null)?.kind)?.kind;
  const id = (model: string) => (kind ? cleanModelId(model, kind) : model);
  const marks = refusedModels(key.settings);
  const answered = lastAnswered(key);
  const picked = seeing.flatMap((brick) => {
    const pick = readVisionPick(brick.behaviorConfig);
    return pick?.choice === 'another' ? [id(pick.model)] : [];
  });
  // A Brick whose model can't see, with nothing picked, looks with one of this key's that can (lib/bot-ai-credentials.ts)
  const chosen = onIt.flatMap((brick) => {
    const main = brick.aiModel ?? key.model;
    if (!main || readVisionPick(brick.behaviorConfig) || modelSees(key, main)) return [];
    const lend = brick.room ? lendModels(lends.find((one) => one.universeId === brick.room!.world.universeId)?.models) : null;
    const eyes = keyVisionModels(key).find((model) => model !== main && (!lend || lend.includes(model)));
    return eyes ? [id(eyes)] : [];
  });
  const pictures = new Set([...picked, ...chosen]);
  const listed = list.ok && list.listed ? list.models : [...knownModels(key, onIt.map((brick) => brick.aiModel)), ...pictures];
  return [...new Set([...listed, ...Object.keys(marks)])].map((model) => ({
    id: model,
    notWorking: Object.hasOwn(marks, model),
    answeredAt: answered[model] ?? null,
    pictures: pictures.has(model),
  }));
}
