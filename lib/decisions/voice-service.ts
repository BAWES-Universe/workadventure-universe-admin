import type { DecisionStore } from './store';
import type { RevisionRecord, ValidationReport } from './types';
import { VOICE_CALIBRATION, interpretVoice, review, type VoiceInput, type VoiceResult } from './voice';
import { voiceRoute, type AskVoice } from './voice-routes';

export function usableVoiceRevision(revision: RevisionRecord) {
  return revision.slot === 'voice-check' && !revision.fallback && !!voiceRoute(revision)
    && VOICE_CALIBRATION.safeParse(revision.voiceCalibration).success;
}

type Run = {
  ask: AskVoice;
  revision: RevisionRecord;
  input: VoiceInput;
  started: number;
  caller?: AbortSignal;
  current?: () => Promise<boolean>;
};

/** One absolute deadline for provider lookup, attempts, decoding and pointer checks, even if a transport ignores abort. */
async function run({ ask, revision, input, started, caller, current }: Run): Promise<VoiceResult> {
  const calibration = VOICE_CALIBRATION.safeParse(revision.voiceCalibration);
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

  async function beforeSend() {
    if (expired()) return 'timeout' as const;
    if (current && !(await current())) return 'route_changed' as const;
    return expired() ? 'timeout' as const : null;
  }

  async function decide(): Promise<VoiceResult> {
    if (current && !(await current())) return review('route_changed');
    if (expired()) return review('timeout');
    let result = await ask(revision, input, controller.signal, beforeSend);
    // Only an explicit transient refusal may be tried once more. Never repeat a completed answer.
    if (result === 'transient' && !expired()) {
      if (current && !(await current())) return review('route_changed');
      if (expired()) return review('timeout');
      result = await ask(revision, input, controller.signal, beforeSend);
    }
    if (expired()) return review('timeout');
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

type LogRow = Pick<VoiceResult, 'outcome' | 'reason' | 'score'> & { revisionId: string | null; latencyMs: number };

export function createVoiceService(deps: {
  store: Pick<DecisionStore, 'getSlot' | 'getRevision'>;
  ask: AskVoice;
  log: (row: LogRow) => Promise<unknown>;
}) {
  return async (input: VoiceInput, caller: AbortSignal, started = performance.now()): Promise<VoiceResult> => {
    let revisionId: string | null = null;
    async function evaluate() {
      const first = await deps.store.getSlot('voice-check');
      revisionId = first.liveRevisionId;
      if (!revisionId) return review('no_live_route');
      const revision = await deps.store.getRevision(revisionId);
      if (!revision || revision.slot !== 'voice-check' || revision.state !== 'live') return review('route_changed');
      if (!revision.validation?.passed) return review('unavailable');
      return run({
        revision, input, started, caller, ask: deps.ask,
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
    const { outcome, reason, score } = result;
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    // Do not wait on telemetry between the final Live check and the reply.
    void deps.log({ outcome, reason, score, revisionId, latencyMs }).catch(() => {});
    return result;
  };
}

const probes = [
  { name: 'direct', expected: 'send', line: 'Pip, can you tell me the time?' },
  { name: 'overheard', expected: 'clear', line: 'Tess, did you see Pip over there?' },
] as const;

export async function validateVoice(revision: RevisionRecord, ask: AskVoice) {
  const tests: ValidationReport['tests'] = [];
  for (const { name, line, expected } of probes) {
    const input = { line, brickName: 'Pip', people: 2, askedQuestion: false, secondsSinceReply: null };
    const result = await run({ revision, input, ask, started: performance.now() });
    tests.push({ name, ok: result.outcome === expected, code: result.reason });
    if (result.outcome !== expected) break;
  }
  const passed = tests.every((test) => test.ok);
  return { report: { tests, passed, at: new Date().toISOString() }, capabilities: passed ? { text: true } : null };
}
