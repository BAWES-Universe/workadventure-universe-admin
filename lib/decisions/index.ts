import { prisma } from '@/lib/db';
import { recordMeterEvent } from '@/lib/meter';
import { reserveVoiceCall, settleVoiceCall } from '@/lib/voice-spend';
import { targetOf } from './connections';
import { createVoiceAdapter } from './voice-routes';
import { createVoiceService } from './voice-service';
import { createConfigService, type TestEntry } from '@/lib/decisions/config';
import { createEngine, type DecisionEngine } from '@/lib/decisions/engine';
import { prismaDecisionStore } from '@/lib/decisions/store-prisma';
import { createDiscoverGate } from '@/lib/decisions/subject-gate';
import { registerProviderAdapters } from '@/lib/decisions/provider';

// No company or model is preselected. A model is added by a super admin and tried on each job it is used for.
registerProviderAdapters();
export const discoverGate = createDiscoverGate((committed, store) => decisionEngine.verifyHandOver(committed, store));
export const decisionEngine: DecisionEngine = createEngine({ store: prismaDecisionStore, gate: discoverGate });
const askVoice = createVoiceAdapter(targetOf, (url, options) => fetch(url, options));

/** A test is paid for by Universe: one line in the books with what it cost, and nothing about what was asked. */
const bookTest = (test: TestEntry) => recordMeterEvent({
  eventId: `decision-test:${test.revisionId}:${Date.now()}`,
  kind: 'model_call', pool: 'chat', occurredAt: new Date(),
  personKey: 'unknown', personId: null, botId: null, brick: null,
  payerKind: 'universe', payerPersonId: null,
  route: test.slot, jobId: null,
  quantity: test.calls, unit: 'call', costMicros: test.costMicros, basis: test.costMicros === null ? 'unknown' : 'estimated',
  sourceRef: test.revisionId,
  detail: { slot: test.slot, source: 'test' },
});

export const decisionConfig = createConfigService({ store: prismaDecisionStore, engine: decisionEngine, askVoice, book: bookTest });
export const decideVoice = createVoiceService({
  store: prismaDecisionStore,
  ask: askVoice,
  spend: async (call) => {
    const reserved = await reserveVoiceCall(call);
    return reserved.status === 'ok' ? (actual) => settleVoiceCall(reserved.period, call.maximumMicros, actual) : null;
  },
  log: (data) => prisma.voiceDecisionLog.create({ data, select: { id: true } }),
});
