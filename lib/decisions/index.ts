import { createConfigService } from '@/lib/decisions/config';
import { createEngine, type DecisionEngine } from '@/lib/decisions/engine';
import { prismaDecisionStore } from '@/lib/decisions/store-prisma';
import { createDiscoverGate } from '@/lib/decisions/subject-gate';
import { registerProviderAdapters } from '@/lib/decisions/provider';

// No provider or model is preselected. The actual route must be configured and validated per slot.
registerProviderAdapters();
export const discoverGate = createDiscoverGate((committed, store) => decisionEngine.verifyHandOver(committed, store));
export const decisionEngine: DecisionEngine = createEngine({ store: prismaDecisionStore, gate: discoverGate });
export const decisionConfig = createConfigService({ store: prismaDecisionStore, engine: decisionEngine });
