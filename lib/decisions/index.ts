import { prisma } from '@/lib/db';
import { recordMeterEvent } from '@/lib/meter';
import { cancelVoiceCall, reserveVoiceCall, settleVoiceCall } from '@/lib/voice-spend';
import { targetOf } from './connections';
import { createVoiceAdapter } from './voice-routes';
import { createVoiceService } from './voice-service';
import { createConfigService, type TestEntry } from '@/lib/decisions/config';
import { createEngine, type DecisionEngine } from '@/lib/decisions/engine';
import { prismaDecisionStore } from '@/lib/decisions/store-prisma';
import { createDiscoverGate } from '@/lib/decisions/subject-gate';
import { registerProviderAdapters } from '@/lib/decisions/provider';
import { createSelfTest } from '@/lib/decisions/health';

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
export const selfTest = createSelfTest({ store: prismaDecisionStore, askVoice, book: bookTest });
export const decideVoice = createVoiceService({
  store: prismaDecisionStore,
  ask: askVoice,
  spend: async (call) => {
    const { revisionId, maximumMicros } = call;
    // A model that charged more than its own price allows is not asked again: the speaker is asked instead
    const connectionId = revisionId ? (await prismaDecisionStore.getRevision(revisionId))?.providerId : undefined;
    if (connectionId && (await prismaDecisionStore.isOvercharged(connectionId))) return 'model_stopped';
    const reserved = await reserveVoiceCall(call);
    if (reserved.status !== 'ok') return ({ minute: 'minute_limit', busy: 'books_busy' } as const)[reserved.status];
    return async (actual, unsent) => {
      if (unsent) return cancelVoiceCall(reserved.period, maximumMicros, reserved.eventId);
      await settleVoiceCall(reserved.period, maximumMicros, actual);
      if (connectionId && actual !== null && actual > maximumMicros) {
        await prismaDecisionStore.markOvercharged(connectionId).catch(() => console.warn('[Decisions] overcharge_not_recorded'));
        await prismaDecisionStore.addEvent({ slot: 'voice-check', revisionId, action: 'overcharged', actorId: null, evidence: { reservedMicros: maximumMicros, chargedMicros: actual } })
          .catch(() => console.warn('[Decisions] overcharge_not_recorded'));
      }
    };
  },
  log: (data) => prisma.voiceDecisionLog.create({ data, select: { id: true } }),
});
