import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { reserveVoiceCall } from '@/lib/voice-spend';
import { createVoiceAdapter } from './voice-routes';
import { createVoiceService } from './voice-service';
import { createConfigService } from '@/lib/decisions/config';
import { createEngine, type DecisionEngine } from '@/lib/decisions/engine';
import { prismaDecisionStore } from '@/lib/decisions/store-prisma';
import { createDiscoverGate } from '@/lib/decisions/subject-gate';
import { registerProviderAdapters } from '@/lib/decisions/provider';

// No provider or model is preselected. The actual route must be configured and validated per slot.
registerProviderAdapters();
export const discoverGate = createDiscoverGate((committed, store) => decisionEngine.verifyHandOver(committed, store));
export const decisionEngine: DecisionEngine = createEngine({ store: prismaDecisionStore, gate: discoverGate });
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
