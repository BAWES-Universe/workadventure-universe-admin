import { prisma } from '@/lib/db';
import { cleanModelId } from '@/lib/ai-key-models';
import { checkKeyForBot } from '@/lib/ai-key-pay';
import { wantedModel } from '@/lib/ai-key-model-list';

/**
 * The models of the live Bricks and room bots that may run on this key now, the owner's and, on a lent key, anyone's the lend
 * lets in: what a key is asked about before it is judged.
 */
export async function botModels(key: { providerId: string; ownerId: string | null; model?: string | null; settings: unknown }, kind: string): Promise<string[]> {
  if (!key.ownerId) return [];
  const bots = await prisma.bot.findMany({
    where: { aiProviderRef: key.providerId, deletedAt: null },
    select: { id: true, createdById: true, roomId: true, ownerId: true, deletedAt: true, aiModel: true },
    orderBy: [{ aiModel: 'asc' }, { id: 'asc' }],
  });
  const models = new Set<string>();
  // Bots of one room on one model are let in or not alike once one of them is in
  const done = new Set<string>();
  for (const bot of bots) {
    const place = `${bot.roomId}|${bot.aiModel}`;
    if (done.has(place) || (bot.aiModel && models.has(cleanModelId(bot.aiModel, kind)))) continue;
    const verdict = await checkKeyForBot({ keyId: key.providerId, keyOwnerId: key.ownerId, bot });
    if (!verdict.ok) continue;
    done.add(place);
    const wanted = wantedModel(bot, { model: key.model ?? null, settings: key.settings }, verdict.lendModels);
    if (wanted) models.add(cleanModelId(wanted, kind));
  }
  return [...models];
}
