import { createConfigService } from '@/lib/decisions/config';
import { createEngine } from '@/lib/decisions/engine';
import { prismaDecisionStore } from '@/lib/decisions/store-prisma';
import { denyAllGate } from '@/lib/decisions/subject-gate';

/**
 * The engine and the settings service as the server runs them. The gate is the deny-all one until the Discover listing core
 * provides the real one (it answers for a version only if it is publicly On Discover), so today the engine reads nothing.
 */
export const decisionEngine = createEngine({ store: prismaDecisionStore, gate: denyAllGate });
export const decisionConfig = createConfigService({ store: prismaDecisionStore, engine: decisionEngine });
