import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { reserveVoiceCall } from '@/lib/voice-spend';
import { createVoiceAdapter } from './voice-routes';
import { createVoiceService } from './voice-service';
import { createConfigService } from '@/lib/decisions/config';
import { createEngine } from '@/lib/decisions/engine';
import { prismaDecisionStore } from '@/lib/decisions/store-prisma';
import { denyAllGate } from '@/lib/decisions/subject-gate';

/**
 * The engine and the settings service as the server runs them. The gate is the deny-all one until the Discover listing core
 * provides the real one (it answers for a version only if it is publicly On Discover), so today the engine reads nothing.
 */
export const decisionEngine = createEngine({ store: prismaDecisionStore, gate: denyAllGate });
const askVoice = createVoiceAdapter(async (providerId) => {
  const row = await prisma.botsAiProvider.findFirst({
    where: { providerId, ownerId: null, enabled: true },
    select: { endpoint: true, apiKeyEncrypted: true },
  });
  if (!row?.endpoint || !row.apiKeyEncrypted) return null;
  return { endpoint: row.endpoint, key: decryptApiKey(row.apiKeyEncrypted) };
}, (url, options) => fetch(url, options));

export const decisionConfig = createConfigService({ store: prismaDecisionStore, engine: decisionEngine, askVoice, spendVoice: async (call) => (await reserveVoiceCall(call)) === 'ok' });
export const decideVoice = createVoiceService({
  store: prismaDecisionStore,
  ask: askVoice,
  spend: async (call) => (await reserveVoiceCall(call)) === 'ok',
  log: (data) => prisma.voiceDecisionLog.create({ data, select: { id: true } }),
});
