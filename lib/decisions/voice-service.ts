import type { DecisionStore } from './store';
import type { RevisionRecord } from './types';
import { VOICE_CALIBRATION, interpretVoice, review, type VoiceCause, type VoiceInput, type VoiceResult } from './voice';
import type { AskVoice } from './voice-routes';

export function usableVoiceRevision(revision: RevisionRecord) {
  return revision.slot === 'voice-check' && !revision.fallback && VOICE_CALIBRATION.safeParse(revision.calibration).success;
}

/** Told what a sent call cost; `unsent` says the booked call never left. */
export type Settle = (actualMicros: number | null, unsent?: boolean) => Promise<void>;
/** Why a call was not booked, so that it is not sent. */
export type SpendStop = Extract<VoiceCause, 'model_stopped' | 'minute_limit' | 'books_busy'>;
/** The call's settle, or why it is held back (null: held back, with no cause to name). */
export type Reserved = Settle | SpendStop | null;

type Run = {
  ask: AskVoice;
  revision: RevisionRecord;
  input: VoiceInput;
  started: number;
  caller?: AbortSignal;
  current?: () => Promise<boolean>;
  /** Reserves and records one paid call BEFORE it is sent (lib/voice-spend.ts). */
  spend: (upperMicros: number) => Promise<Reserved>;
  /** Told why the check could not be made, for the log: the caller is not. */
  why: (cause: VoiceCause | 'limit' | null) => void;
};

/** One absolute deadline for provider lookup, attempts, decoding and pointer checks, even if a transport ignores abort. */
async function run({ ask, revision, input, started, caller, current, spend, why }: Run): Promise<VoiceResult> {
  const calibration = VOICE_CALIBRATION.safeParse(revision.calibration);
  if (!calibration.success) return review('uncalibrated');
  if (!usableVoiceRevision(revision)) return review('unavailable');
  const settings = calibration.data;
  const end = started + settings.deadlineMs;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const expired = () => controller.signal.aborted || performance.now() >= end;
  if (caller?.aborted || expired()) return review('timeout');
  const timeout = new Promise<VoiceResult>((resolve) => {
    controller.signal.addEventListener('abort', () => resolve(review('timeout')), { once: true });
  });
  caller?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, Math.ceil(end - performance.now()));

  // What the call now in flight reserved; its charge is settled when the company says it
  let settle: Settle | null = null;
  const used = (costMicros: number | null) => { void settle?.(costMicros); };

  async function beforeSend(upperMicros: number) {
    if (expired()) return 'timeout' as const;
    if (current && !(await current())) return 'route_changed' as const;
    if (expired()) return 'timeout' as const;
    // The call is reserved and written to the books before it goes out, each time one is sent (a retry is a second paid call)
    const reserved = await spend(upperMicros);
    settle = typeof reserved === 'function' ? reserved : null;
    if (!settle) {
      why(typeof reserved === 'string' ? reserved : 'limit');
      return 'limit' as const;
    }
    // Reserving took time: a model removed or replaced meanwhile is not sent the words, and nothing sent costs nothing
    if (current) {
      const same = await current().catch((error: unknown) => { throw nothingSent(error); });
      if (!same) return nothingSent('route_changed');
    }
    return expired() ? nothingSent('timeout') : null;
  }

  // The reservation was made and the call never leaves: it is settled once, at zero. An unknown outcome of a sent call
  // is left counted at its most
  function nothingSent<T>(stop: T): T {
    void settle?.(0, true);
    settle = null;
    return stop;
  }

  async function decide(): Promise<VoiceResult> {
    if (current && !(await current())) return review('route_changed');
    if (expired()) return review('timeout');
    let result = await ask(revision, input, controller.signal, beforeSend, used, why);
    // Only an explicit transient refusal may be tried once more. Never repeat a completed answer.
    if (result === 'transient' && !expired()) {
      if (current && !(await current())) return review('route_changed');
      if (expired()) return review('timeout');
      why(null);
      result = await ask(revision, input, controller.signal, beforeSend, used, why);
    }
    if (expired()) return review('timeout');
    // A ceiling that stopped the call answers like any call that could not be made: for the caller it is `unavailable`, and the log says why
    if (result === 'limit') return review('unavailable');
    if (result === 'route_changed' || result === 'timeout' || result === 'invalid_result') return review(result);
    if (typeof result !== 'number') return review('unavailable');
    if (current && !(await current())) return review('route_changed');
    return interpretVoice(result, settings);
  }

  try {
    const result = await Promise.race([decide(), timeout]);
    return expired() ? review('timeout') : result;
  } catch {
    return review(expired() ? 'timeout' : 'unavailable');
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener('abort', cancel);
  }
}

type LogRow = Pick<VoiceResult, 'outcome' | 'score'> & { reason: VoiceResult['reason'] | VoiceCause | 'limit'; revisionId: string | null; latencyMs: number };

export function createVoiceService(deps: {
  store: Pick<DecisionStore, 'getSlot' | 'getRevision' | 'lastSelfTest'>;
  ask: AskVoice;
  log: (row: LogRow) => Promise<unknown>;
  /** Reserves and records one paid call before it is sent; null stops it. Absent: no call is ever sent (nothing is assumed). */
  spend?: (call: { revisionId: string | null; source: 'live'; maximumMicros: number }) => Promise<Reserved>;
}) {
  return async (input: VoiceInput, caller: AbortSignal, started = performance.now()): Promise<VoiceResult> => {
    let revisionId: string | null = null;
    let cause: VoiceCause | 'limit' | null = null;
    async function evaluate() {
      const first = await deps.store.getSlot('voice-check');
      revisionId = first.liveRevisionId;
      if (!revisionId) return review('no_live_route');
      const revision = await deps.store.getRevision(revisionId);
      if (!revision || revision.slot !== 'voice-check' || revision.state !== 'live') return review('route_changed');
      if (!revision.validation?.passed) return review('unavailable');
      // It got its made-up test lines wrong since: the speaker is asked until it passes again, and nothing is sent to it
      if ((await deps.store.lastSelfTest('voice-check', revision.id))?.passed === false) {
        cause = 'model_stopped';
        return review('unavailable');
      }
      return run({
        revision, input, started, caller, ask: deps.ask,
        spend: async (maximumMicros) => (deps.spend ? deps.spend({ revisionId, source: 'live', maximumMicros }) : null),
        why: (named) => { cause = named; },
        current: async () => {
          const slot = await deps.store.getSlot('voice-check');
          return slot.generation === first.generation && slot.liveRevisionId === first.liveRevisionId;
        },
      });
    }
    // The client owns the outer timeout, including the initial lookups before we have a route budget.
    let onCancel!: () => void;
    const cancelled = new Promise<VoiceResult>((resolve) => {
      onCancel = () => resolve(review('timeout'));
      caller.addEventListener('abort', onCancel, { once: true });
    });
    const result = caller.aborted
      ? review('timeout')
      : await Promise.race([evaluate(), cancelled]).catch(() => review('unavailable'));
    caller.removeEventListener('abort', onCancel);
    const { outcome, score } = result;
    // A cause replaces only the two words that hide one: a first try's refusal says nothing about a second try that answered
    const reason = (result.reason === 'unavailable' || result.reason === 'invalid_result') && cause ? cause : result.reason;
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    // Do not wait on telemetry between the final Live check and the reply.
    void deps.log({ outcome, reason, score, revisionId, latencyMs }).catch(() => {});
    return result;
  };
}
