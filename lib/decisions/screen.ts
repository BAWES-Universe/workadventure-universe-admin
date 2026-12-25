import { prisma } from '@/lib/db';
import { getMeterSettings } from '@/lib/meter';
import { VOICE_CALLS_PER_MINUTE } from '@/lib/meter-values';
import { TERMS_CHECKED } from './companies';
import { listConnections, targetOf, type ConnectionView } from './connections';
import type { SlotView } from './config';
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
  /** Of those, the ones the model was unsure of: the page was not listed (or your second model was asked), or the speaker was asked. */
  unsureToday: Partial<Record<DecisionSlotId, number>>;
  /** What Universe did by itself about a check that got slow or wrong, in the last two days: at most one of each. */
  fixed: FixedNote[];
  /** Voice checks in a minute: the typed number, or the standard one. */
  voicePerMinute: { value: number; typed: boolean };
  termsChecked: string;
}

export interface FixedNote {
  job: JobId;
  why: 'slow' | 'down' | 'wrong';
  from: string;
  /** When the model was back. Null: not yet. */
  back: string | null;
}

const HOUR_MS = 60 * 60_000;
/** Told for this long, then it is old news. */
const NOTE_MS = 48 * HOUR_MS;
/** This many checks in a row that got no answer is a model that stopped, not a lost packet. */
const RUN = 3;
const VOICE_ANSWERED = ['addressed', 'not_addressed', 'uncertain'];
/** Reasons that say the model did not answer. A line held back by Universe itself (a ceiling, a changed setting) says nothing about it. */
const VOICE_UNANSWERED = ['timeout', 'invalid_result', 'unavailable', 'key_refused', 'no_credit', 'provider_busy', 'provider_error', 'request_refused', 'no_answer', 'other_model', 'model_changed'];

type Note = Omit<FixedNote, 'job' | 'from' | 'back'> & { from: Date; back: Date | null };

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

/** What a page check's error says when it is the model that did not answer. Universe's own holds (a budget, a gate) say nothing about it. */
const PAGE_UNANSWERED = ['timeout', 'network_error', 'adapter_error', 'bad_schema', 'route_mismatch', 'provider_unavailable'];

/** The last trouble in one job's checks, oldest first: a run that got no answer, or a test got wrong, whichever began later. */
function troubleIn(rows: Array<{ answered: boolean; timedOut: boolean; createdAt: Date }>, events: Array<{ evidence: unknown; createdAt: Date }>): Note | null {
  let note = null as Note | null;
  let run: typeof rows = [];
  for (const row of rows) {
    if (row.answered) {
      if (note && !note.back) note = { ...note, back: row.createdAt };
      run = [];
      continue;
    }
    run.push(row);
    if (run.length === RUN && (!note || note.back)) {
      note = { why: run.every((failed) => failed.timedOut) ? 'slow' : 'down', from: run[0].createdAt, back: null };
    }
  }
  const wrong = wrongRun(events);
  return wrong && (!note || wrong.from > note.from) ? wrong : note;
}

const selfTests = (slot: DecisionSlotId, since: Date) =>
  prisma.decisionEvent.findMany({ where: { slot, action: 'selftest', createdAt: { gte: since } }, orderBy: { createdAt: 'asc' }, select: { evidence: true, createdAt: true } });

async function communityNote(since: Date): Promise<Note | null> {
  const [events, rows] = await Promise.all([
    selfTests('discover-check', since),
    prisma.decisionLog.findMany({
      where: { slot: 'discover-check', mode: 'live', createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' }, take: 2000, select: { provider: true, errorCode: true, createdAt: true },
    }),
  ]);
  const said = [...rows].reverse().flatMap(({ provider, errorCode, createdAt }) => {
    const failed = !!errorCode && (PAGE_UNANSWERED.includes(errorCode) || errorCode.startsWith('provider_http_'));
    const answered = !errorCode && !!provider;
    return failed || answered ? [{ answered, timedOut: errorCode === 'timeout', createdAt }] : [];
  });
  return troubleIn(said, events);
}

async function voiceNote(since: Date): Promise<Note | null> {
  const [events, rows] = await Promise.all([
    selfTests('voice-check', since),
    prisma.voiceDecisionLog.findMany({
      where: { createdAt: { gte: since }, reason: { in: [...VOICE_ANSWERED, ...VOICE_UNANSWERED] } },
      orderBy: { createdAt: 'desc' }, take: 2000, select: { reason: true, createdAt: true },
    }),
  ]);
  return troubleIn([...rows].reverse().map((row) => ({ answered: VOICE_ANSWERED.includes(row.reason), timedOut: row.reason === 'timeout', createdAt: row.createdAt })), events);
}

async function fixedNotes(now: Date): Promise<FixedNote[]> {
  const since = new Date(now.getTime() - NOTE_MS);
  const [community, voice] = await Promise.all([communityNote(since), voiceNote(since)]);
  const out = (job: JobId, note: Note | null): FixedNote[] =>
    note ? [{ job, why: note.why, from: note.from.toISOString(), back: note.back?.toISOString() ?? null }] : [];
  return [...out('community', community), ...out('voice', voice)];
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
  const [slots, connections, meter, voiceToday, discoverToday, pictureToday, voiceUnsure, discoverUnsure, fixed] = await Promise.all([
    decisionConfig.views(),
    listConnections(),
    getMeterSettings(),
    prisma.voiceDecisionLog.count({ where: { createdAt: { gte: midnight } } }),
    prisma.decisionLog.count({ where: { slot: 'discover-check', mode: 'live', createdAt: { gte: midnight } } }),
    prisma.decisionLog.count({ where: { slot: 'picture-check', mode: 'live', createdAt: { gte: midnight } } }),
    prisma.voiceDecisionLog.count({ where: { reason: 'uncertain', createdAt: { gte: midnight } } }),
    // Not listed for being unsure, or put to a second model that answered
    prisma.decisionLog.count({ where: { slot: 'discover-check', mode: 'live', OR: [{ reasonCode: 'doubt' }, { usedFallback: true, errorCode: null }], createdAt: { gte: midnight } } }),
    fixedNotes(now),
  ]);
  return {
    slots,
    connections,
    testMicros: await testCeilings(connections),
    today: { 'voice-check': voiceToday, 'discover-check': discoverToday, 'picture-check': pictureToday },
    unsureToday: { 'voice-check': voiceUnsure, 'discover-check': discoverUnsure },
    fixed,
    voicePerMinute: { value: meter.voiceCallsPerMinute ?? VOICE_CALLS_PER_MINUTE, typed: meter.voiceCallsPerMinute !== null },
    termsChecked: TERMS_CHECKED,
  };
}
