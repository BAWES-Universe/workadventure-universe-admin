import { prisma } from '@/lib/db';
import { getMeterSettings } from '@/lib/meter';
import { VOICE_CALLS_PER_MINUTE } from '@/lib/meter-values';
import { TERMS_CHECKED } from './companies';
import { listConnections, targetOf, type ConnectionView } from './connections';
import type { SlotView } from './config';
import { voiceAsk } from './voice-routes';
import { upperMicros } from './wire';
import { decisionConfig } from './index';
import { ceilingOf } from './setup';
import { prismaDecisionStore } from './store-prisma';
import { DECISION_SLOTS, type DecisionSlotId } from './types';

/** Everything the Decision models screens show. No key, content or company message is in it. */
export interface DecisionScreen {
  slots: SlotView[];
  connections: ConnectionView[];
  /** The most a test of each check can cost with each connected model, in millionths of a dollar. Null: that model cannot do that check. */
  testMicros: Record<string, Partial<Record<DecisionSlotId, number | null>>>;
  /** Checks of each slot since midnight (UTC). */
  today: Partial<Record<DecisionSlotId, number>>;
  /** The one monthly amount all jobs share (null: not typed, so no check runs) and what this month has used of it. */
  month: { limitMicros: number | null; spentMicros: number };
  /** What is left of the month's amount no longer covers one voice check with the model in use, so every checked line is held back. */
  voiceOut?: boolean;
  /** Voice checks in a minute: the typed number, or the standard one. */
  voicePerMinute: { value: number; typed: boolean };
  termsChecked: string;
}

async function testCeilings(connections: ConnectionView[]): Promise<DecisionScreen['testMicros']> {
  const out: DecisionScreen['testMicros'] = {};
  for (const connection of connections) {
    const target = await targetOf(connection.id).catch(() => null);
    if (!target) continue;
    out[connection.id] = Object.fromEntries(DECISION_SLOTS.map((slot) => [slot, ceilingOf(target, slot)]));
  }
  return out;
}

/** An ordinary spoken line: what one check is counted to cost when saying whether another still fits in the month. */
const USUAL_LINE = 'Could you have a look at the plan for tomorrow and tell me what is still missing before we all meet again?';

export async function outOfMonth(slots: SlotView[], month: DecisionScreen['month']): Promise<boolean> {
  const connectionId = slots.find((view) => view.slot === 'voice-check')?.live?.providerId;
  if (!connectionId || month.limitMicros === null) return false;
  const target = await targetOf(connectionId).catch(() => null);
  if (!target) return false;
  const next = upperMicros(target, voiceAsk({ line: USUAL_LINE, brickName: 'Brick', people: 2, askedQuestion: false, secondsSinceReply: null }));
  return month.spentMicros + next > month.limitMicros;
}

export async function decisionScreen(now: Date = new Date()): Promise<DecisionScreen> {
  const midnight = new Date(Math.floor(now.getTime() / 86_400_000) * 86_400_000);
  const [slots, connections, meter, month, voiceToday, discoverToday, pictureToday] = await Promise.all([
    decisionConfig.views(),
    listConnections(),
    getMeterSettings(),
    prismaDecisionStore.getMonth(),
    prisma.voiceDecisionLog.count({ where: { createdAt: { gte: midnight } } }),
    prisma.decisionLog.count({ where: { slot: 'discover-check', mode: 'live', createdAt: { gte: midnight } } }),
    prisma.decisionLog.count({ where: { slot: 'picture-check', mode: 'live', createdAt: { gte: midnight } } }),
  ]);
  return {
    slots,
    connections,
    testMicros: await testCeilings(connections),
    today: { 'voice-check': voiceToday, 'discover-check': discoverToday, 'picture-check': pictureToday },
    month,
    voiceOut: await outOfMonth(slots, month),
    voicePerMinute: { value: meter.voiceCallsPerMinute ?? VOICE_CALLS_PER_MINUTE, typed: meter.voiceCallsPerMinute !== null },
    termsChecked: TERMS_CHECKED,
  };
}
