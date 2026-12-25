import { prisma } from '@/lib/db';
import { getMeterSettings } from '@/lib/meter';
import { resolveUniverseAiProvider } from '@/lib/universe-ai';
import { VOICE_CALLS_PER_MINUTE } from '@/lib/meter-values';
import { TERMS_CHECKED } from './companies';
import { listConnections, targetOf, type ConnectionView } from './connections';
import type { SlotView } from './config';
import { STAND_IN_CALL, type StandInWhy } from './engine';
import { decisionConfig } from './index';
import type { JobId } from './jobs';
import { ceilingOf } from './setup';
import { DECISION_SLOTS, type DecisionSlotId } from './types';

/** Everything the Automatic checks screens show. No key, content or company message is in it. */
export interface DecisionScreen {
  slots: SlotView[];
  connections: ConnectionView[];
  /** The most a test of each check can cost with each connected model, in millionths of a dollar. Null: that model cannot do that check. */
  testMicros: Record<string, Partial<Record<DecisionSlotId, number | null>>>;
  /** Checks of each slot since midnight (UTC). */
  today: Partial<Record<DecisionSlotId, number>>;
  /** Of those, the ones the model was unsure of: a stronger AI decided the page, or the speaker was asked. */
  unsureToday: Partial<Record<DecisionSlotId, number>>;
  /** What Universe did by itself about a check that got slow or wrong, in the last two days: at most one of each. */
  fixed: FixedNote[];
  /** The company behind Universe AI, which gets a community page too when the model is unsure or down. Null: there is none. */
  standIn: string | null;
  /** Voice checks in a minute: the typed number, or the standard one. */
  voicePerMinute: { value: number; typed: boolean };
  termsChecked: string;
}

export interface FixedNote {
  job: JobId;
  why: StandInWhy;
  from: string;
  /** When the model was back. Null: not yet. */
  back: string | null;
  /** Community pages only: another AI takes them over. False: there is none, and they wait. */
  moved: boolean;
}

const HOUR_MS = 60 * 60_000;
/** Told for this long, then it is old news. */
const NOTE_MS = 48 * HOUR_MS;
/** This many voice checks in a row that got no answer is a model that stopped, not a lost packet. */
const VOICE_RUN = 3;
const VOICE_ANSWERED = ['addressed', 'not_addressed', 'uncertain'];
/** Reasons that say the model did not answer. A line held back by Universe itself (a ceiling, a changed setting) says nothing about it. */
const VOICE_UNANSWERED = ['timeout', 'invalid_result', 'unavailable', 'key_refused', 'no_credit', 'provider_busy', 'provider_error', 'request_refused', 'no_answer', 'other_model', 'model_changed'];

type Note = Omit<FixedNote, 'job' | 'moved' | 'from' | 'back'> & { from: Date; back: Date | null };

/** The last time a model got its made-up test set wrong, from the runs of one job, oldest first. */
function wrongRun(events: Array<{ evidence: unknown; createdAt: Date }>): Note | null {
  let note = null as Note | null;
  for (const event of events) {
    const passed = (event.evidence as { passed?: unknown } | null)?.passed;
    if (passed === false && (!note || note.back)) note = { why: 'wrong', from: event.createdAt, back: null };
    else if (passed === true && note && !note.back) note = { ...note, back: event.createdAt };
  }
  return note;
}

async function communityNote(since: Date): Promise<Note | null> {
  const events = await prisma.decisionEvent.findMany({
    where: { slot: 'discover-check', action: { in: ['selftest', 'stood_in'] }, createdAt: { gte: since } },
    orderBy: { createdAt: 'asc' }, select: { action: true, evidence: true, createdAt: true },
  });
  // Stand-ins less than an hour apart are one trouble
  let first: (typeof events)[number] | null = null;
  let last: (typeof events)[number] | null = null;
  for (const event of events) {
    if (event.action !== 'stood_in') continue;
    if (!last || event.createdAt.getTime() - last.createdAt.getTime() > HOUR_MS) first = event;
    last = event;
  }
  const wrong = wrongRun(events.filter((event) => event.action === 'selftest'));
  if (!first || !last) return wrong;
  const why = (first.evidence as { why?: StandInWhy } | null)?.why ?? 'down';
  if (why === 'wrong') return wrong ?? { why, from: first.createdAt, back: null };
  if (wrong && wrong.from > first.createdAt) return wrong;
  // Back: the first page its own model answered afterwards
  const answered = await prisma.decisionLog.findFirst({
    where: { slot: 'discover-check', mode: 'live', errorCode: null, provider: { not: 'Universe AI' }, createdAt: { gt: last.createdAt } },
    orderBy: { createdAt: 'asc' }, select: { createdAt: true },
  });
  return { why, from: first.createdAt, back: answered?.createdAt ?? null };
}

async function voiceNote(since: Date): Promise<Note | null> {
  const [events, rows] = await Promise.all([
    prisma.decisionEvent.findMany({ where: { slot: 'voice-check', action: 'selftest', createdAt: { gte: since } }, orderBy: { createdAt: 'asc' }, select: { evidence: true, createdAt: true } }),
    prisma.voiceDecisionLog.findMany({
      where: { createdAt: { gte: since }, reason: { in: [...VOICE_ANSWERED, ...VOICE_UNANSWERED] } },
      orderBy: { createdAt: 'desc' }, take: 2000, select: { reason: true, createdAt: true },
    }),
  ]);
  let note = null as Note | null;
  let run: typeof rows = [];
  for (const row of [...rows].reverse()) {
    if (VOICE_ANSWERED.includes(row.reason)) {
      if (note && !note.back) note = { ...note, back: row.createdAt };
      run = [];
      continue;
    }
    run.push(row);
    if (run.length === VOICE_RUN && (!note || note.back)) {
      note = { why: run.every((failed) => failed.reason === 'timeout') ? 'slow' : 'down', from: run[0].createdAt, back: null };
    }
  }
  const wrong = wrongRun(events);
  return wrong && (!note || wrong.from > note.from) ? wrong : note;
}

async function fixedNotes(now: Date, standIn: string | null): Promise<FixedNote[]> {
  const since = new Date(now.getTime() - NOTE_MS);
  const [community, voice] = await Promise.all([communityNote(since), voiceNote(since)]);
  const moved = !!community && standIn !== null;
  const out = (job: JobId, note: Note | null, other: boolean): FixedNote[] =>
    note ? [{ job, why: note.why, from: note.from.toISOString(), back: note.back?.toISOString() ?? null, moved: other }] : [];
  return [...out('community', community, moved), ...out('voice', voice, false)];
}

/** The label typed for the provider, and who the words really go to: the company, or the host of the address. */
function whoIs(provider: Awaited<ReturnType<typeof resolveUniverseAiProvider>>): string | null {
  if (!provider) return null;
  if (provider.type === 'anthropic') return `${provider.name} (Anthropic)`;
  const address = provider.endpoint || (provider.type === 'openai' ? 'https://api.openai.com' : '');
  try {
    return `${provider.name} (${new URL(address).host})`;
  } catch {
    return provider.name;
  }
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

export async function decisionScreen(now: Date = new Date()): Promise<DecisionScreen> {
  const midnight = new Date(Math.floor(now.getTime() / 86_400_000) * 86_400_000);
  const standIn = whoIs(await resolveUniverseAiProvider().catch(() => null));
  const [slots, connections, meter, voiceToday, discoverToday, pictureToday, voiceUnsure, discoverUnsure, fixed] = await Promise.all([
    decisionConfig.views(),
    listConnections(),
    getMeterSettings(),
    prisma.voiceDecisionLog.count({ where: { createdAt: { gte: midnight } } }),
    prisma.decisionLog.count({ where: { slot: 'discover-check', mode: 'live', reasonCode: { not: STAND_IN_CALL }, createdAt: { gte: midnight } } }),
    prisma.decisionLog.count({ where: { slot: 'picture-check', mode: 'live', createdAt: { gte: midnight } } }),
    prisma.voiceDecisionLog.count({ where: { reason: 'uncertain', createdAt: { gte: midnight } } }),
    // A second AI that did not answer decided nothing
    prisma.decisionLog.count({ where: { slot: 'discover-check', mode: 'live', usedFallback: true, errorCode: null, createdAt: { gte: midnight } } }),
    fixedNotes(now, standIn),
  ]);
  return {
    slots,
    connections,
    testMicros: await testCeilings(connections),
    today: { 'voice-check': voiceToday, 'discover-check': discoverToday, 'picture-check': pictureToday },
    unsureToday: { 'voice-check': voiceUnsure, 'discover-check': discoverUnsure },
    fixed,
    standIn,
    voicePerMinute: { value: meter.voiceCallsPerMinute ?? VOICE_CALLS_PER_MINUTE, typed: meter.voiceCallsPerMinute !== null },
    termsChecked: TERMS_CHECKED,
  };
}
