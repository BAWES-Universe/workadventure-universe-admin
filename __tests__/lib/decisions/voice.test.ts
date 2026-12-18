import { createConfigService } from '@/lib/decisions/config';
import { createVoiceService } from '@/lib/decisions/voice-service';
import { createVoiceAdapter, type AskVoice } from '@/lib/decisions/voice-routes';
import { interpretVoice, type VoiceInput } from '@/lib/decisions/voice';
import { MemoryDecisionStore } from '../../helpers/decisions-memory-store';
import { makeWorld } from '../../helpers/decisions-world';

const calibration = { clearAt: .18, sendAt: .87, reportId: 'fake-report', deadlineMs: 500 };
const body = { providerId: 'server', protocol: 'decision' as const, model: 'pplx-decider-v1.3', policyVersion: 'synthetic', voiceCalibration: calibration };
const input: VoiceInput = { line: 'TEST_MARKER_LINE', brickName: 'TEST_MARKER_NAME', people: 2, askedQuestion: false, secondsSinceReply: null };
const probes: AskVoice = async (_, data) => data.line.startsWith('Pip,') ? .99 : .01;
const slot = 'voice-check';

function setup(askVoice: AskVoice = probes, allow = true) {
  const store = new MemoryDecisionStore();
  store.addProvider('server', 'Synthetic');
  const engine = { repinAfterChange: jest.fn() };
  // A paid call is counted before it is sent (lib/voice-spend.ts); here it is a stand-in that says yes or no
  const spend = jest.fn<Promise<boolean>, [unknown]>().mockResolvedValue(allow);
  const config = createConfigService({ store, engine, askVoice, spendVoice: spend });
  const log = jest.fn<Promise<void>, [unknown]>().mockResolvedValue(undefined);
  const decide = (ask: AskVoice, caller = new AbortController().signal, start?: number) =>
    createVoiceService({ store, ask, log, spend })(input, caller, start);
  const candidate = async (model = body.model) => {
    const saved = await config.save(slot, { ...body, model }, 'admin');
    return config.validate(slot, saved.id, 'admin');
  };
  const promote = async (model = body.model) => {
    const revision = await candidate(model);
    await config.promote(slot, 'Synthetic evidence', 'admin', revision.id);
    return revision.id;
  };
  return { config, store, engine, log, spend, decide, candidate, promote };
}

describe('a separate synchronous decision in the existing settings lifecycle', () => {
  describe('the spending stop (Opus read M1)', () => {
    it('counts each paid call before it is sent, a retry included, and never calls the provider when the stop says no', async () => {
      const { promote, decide, spend, log } = setup();
      const id = await promote();
      spend.mockClear();
      const order: string[] = [];
      spend.mockImplementation(async () => { order.push('spend'); return true; });
      const ask = jest.fn<ReturnType<AskVoice>, Parameters<AskVoice>>(async (_r, _i, _s, beforeSend) => {
        await beforeSend();
        order.push('ask');
        return order.filter((step) => step === 'ask').length === 1 ? 'transient' : .95;
      });
      expect(await decide(ask)).toMatchObject({ outcome: 'send' });
      expect(order).toEqual(['spend', 'ask', 'spend', 'ask']);
      expect(spend).toHaveBeenCalledWith({ revisionId: id, source: 'live' });
      // The stop says no: the adapter stops before its request, the caller gets the plain failure and the log says why
      spend.mockResolvedValue(false);
      log.mockClear();
      const sent = jest.fn();
      const stopped: AskVoice = async (_r, _i, _s, beforeSend) => ((await beforeSend()) ?? (sent(), .95));
      expect(await decide(stopped)).toEqual({ outcome: 'review', reason: 'unavailable', addressed: null, score: null });
      expect(sent).not.toHaveBeenCalled();
      expect(log.mock.calls).toEqual([[{ revisionId: id, latencyMs: expect.any(Number), reason: 'limit', outcome: 'review', score: null }]]);
    });

    it('stops every call when nothing says it may spend (no stop wired is a stop)', async () => {
      const { promote, store } = setup();
      await promote();
      const sent = jest.fn();
      const ask: AskVoice = async (_r, _i, _s, beforeSend) => ((await beforeSend()) ?? (sent(), .95));
      const bare = createVoiceService({ store, ask, log: jest.fn().mockResolvedValue(undefined) });
      expect(await bare(input, new AbortController().signal)).toMatchObject({ outcome: 'review', reason: 'unavailable' });
      expect(sent).not.toHaveBeenCalled();
    });

    it('does not let a setting be validated, so none can go Live, while the stop says no (the validation names it)', async () => {
      const { config, spend } = setup(async (_r, _i, _s, beforeSend) => ((await beforeSend()) ?? .5), false);
      const saved = await config.save(slot, body, 'admin');
      const validated = await config.validate(slot, saved.id, 'admin');
      expect(validated.validation?.passed).toBe(false);
      expect(validated.validation?.tests[0]).toMatchObject({ ok: false, code: 'limit' });
      expect(spend).toHaveBeenCalledWith({ revisionId: saved.id, source: 'validate' });
    });
  });

  it('does not enqueue a voice job or send content to a Candidate', async () => {
    const { engine } = makeWorld();
    expect(await engine.enqueue(slot, 'subject', 'ref')).toMatchObject({ status: 'refused' });
    const check = jest.fn(probes);
    const { candidate, decide, store, log } = setup(check);
    await candidate();
    expect(check.mock.calls.map(([, data]) => data.line)).toEqual(['Pip, can you tell me the time?', 'Tess, did you see Pip over there?']);
    const ask = jest.fn(probes);
    expect(await decide(ask)).toMatchObject({ reason: 'no_live_route', outcome: 'review' });
    expect(ask).not.toHaveBeenCalled();
    expect(store.jobs).toHaveLength(0);
    expect(JSON.stringify([store.events, log.mock.calls])).not.toContain('TEST_MARKER');
  });

  it('uses only validated Live, promotes and rolls back without touching Discover jobs', async () => {
    const { store, config, promote, decide, engine, log } = setup();
    const first = await promote();
    await promote('pplx-decider-flash-v1.3');
    await config.rollback(slot, null, 'admin');
    const ask = jest.fn<ReturnType<AskVoice>, Parameters<AskVoice>>(async () => .92);
    expect(await decide(ask)).toEqual({ outcome: 'send', reason: 'addressed', score: .92, addressed: true });
    expect(ask.mock.calls[0][0].id).toBe(first);
    expect(log.mock.calls).toEqual([[{ revisionId: first, latencyMs: expect.any(Number), reason: 'addressed', outcome: 'send', score: .92 }]]);
    expect(engine.repinAfterChange).not.toHaveBeenCalled();
    expect(store.logs).toHaveLength(0);
    expect(JSON.stringify([store.events, log.mock.calls])).not.toContain('TEST_MARKER');
  });

  it('requires a supported single route and a measured calibration', async () => {
    const { config } = setup();
    for (const change of [
      { voiceCalibration: undefined }, { voiceCalibration: { ...calibration, sendAt: .18 } },
      { voiceCalibration: { ...calibration, deadlineMs: 0 } }, { model: 'invented' },
      { protocol: 'structured-chat' as const }, { fallback: { model: body.model, protocol: body.protocol, providerId: 'server' } },
    ]) {
      await expect(config.save(slot, { ...body, ...change }, 'admin')).rejects.toMatchObject({ code: 'invalid_voice_route' });
    }
    await expect(config.save('discover-check', body, 'admin')).rejects.toMatchObject({ code: 'invalid_calibration' });
  });

  it('keeps failed probes Saved and records only fixed failure codes', async () => {
    const { candidate, store, config } = setup(async () => { throw new Error(input.line); });
    const revision = await candidate();
    expect(revision).toMatchObject({ state: 'saved', validation: { passed: false, tests: [{ code: 'unavailable' }] } });
    expect(JSON.stringify(store.events)).not.toContain('TEST_MARKER');
    await expect(config.promote(slot, 'test', 'admin')).rejects.toMatchObject({ code: 'no_candidate' });
  });

  it('discards a decision if Live changed and changed back during the request', async () => {
    const { promote, config, decide } = setup();
    await promote();
    const result = await decide(async () => {
      await promote('pplx-decider-flash-v1.3');
      await config.rollback(slot, null, 'admin');
      return 1;
    });
    expect(result).toEqual({ outcome: 'review', reason: 'route_changed', addressed: null, score: null });
  });

  it('uses one deadline across transient retry and discards a late answer even when abort is ignored', async () => {
    jest.useFakeTimers();
    try {
      const { promote, decide, log } = setup();
      await promote();
      const ask = jest.fn<ReturnType<AskVoice>, Parameters<AskVoice>>()
        .mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve('transient'), 450)))
        .mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(1), 55)));
      const pending = decide(ask);
      await jest.advanceTimersByTimeAsync(500);
      expect(await pending).toMatchObject({ reason: 'timeout', score: null });
      expect(ask).toHaveBeenCalledTimes(2);
      expect(ask.mock.calls[1][2].aborted).toBe(true);
      await jest.advanceTimersByTimeAsync(20);
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('honors transport cancellation while the initial slot read is pending', async () => {
    const { store, decide } = setup();
    const caller = new AbortController();
    jest.spyOn(store, 'getSlot').mockImplementationOnce(() => new Promise(() => {}));
    const ask = jest.fn(probes);
    const pending = decide(ask, caller.signal);
    caller.abort();
    expect(await pending).toMatchObject({ reason: 'timeout', outcome: 'review' });
    expect(ask).not.toHaveBeenCalled();
  });

  it('never calls an expired or uncalibrated route or retries an invalid answer', async () => {
    const { promote, decide, store } = setup();
    await promote();
    const ask = jest.fn<ReturnType<AskVoice>, Parameters<AskVoice>>(async () => NaN);
    expect(await decide(ask, undefined, performance.now() - 501)).toMatchObject({ reason: 'timeout' });
    const caller = new AbortController();
    caller.abort();
    expect(await decide(ask, caller.signal)).toMatchObject({ reason: 'timeout' });
    expect(await decide(ask)).toMatchObject({ reason: 'invalid_result' });
    store.revisions[0].voiceCalibration = null;
    expect(await decide(ask)).toMatchObject({ reason: 'uncalibrated' });
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('defines the two calibrated boundaries and rejects non-finite or out-of-range scores', () => {
    expect(interpretVoice(.87, calibration).outcome).toBe('send');
    expect(interpretVoice(.18, calibration).outcome).toBe('clear');
    expect(interpretVoice(.74, calibration)).toMatchObject({ outcome: 'review', reason: 'uncertain', score: .74, addressed: null });
    for (const value of [NaN, Infinity, -.01, 1.01, '.7', null]) {
      expect(interpretVoice(value, calibration)).toMatchObject({ outcome: 'review', reason: 'invalid_result', score: null });
    }
  });
});

describe('fake transport only', () => {
  const allowSend = async () => null;

  it.each([1, 2])('stops before POST if Live changes during credential lookup on attempt %i', async (attempt) => {
    const { promote, config, decide, log } = setup();
    await promote();
    let lookups = 0;
    const credential = async () => {
      if (++lookups === attempt) {
        await promote('pplx-decider-flash-v1.3');
        await config.rollback(slot, null, 'admin'); // same pointer, different generation
      }
      return { endpoint: 'https://api.perplexity.ai', key: 'fake' };
    };
    const request = jest.fn(async () => new Response(null, { status: 503 }));
    const result = await decide(createVoiceAdapter(credential, request));
    expect(result).toEqual({ outcome: 'review', reason: 'route_changed', score: null, addressed: null });
    expect(lookups).toBe(attempt);
    expect(request).toHaveBeenCalledTimes(attempt - 1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain('TEST_MARKER');
  });

  it('does not POST when the original deadline expires while credentials are read', async () => {
    jest.useFakeTimers();
    try {
      const { promote, decide } = setup();
      await promote();
      const request = jest.fn(async () => new Response(null, { status: 503 }));
      const ask = createVoiceAdapter(async () => {
        // Advance monotonic time without firing the timer callback.
        jest.spyOn(performance, 'now').mockReturnValue(calibration.deadlineMs + 1);
        return { endpoint: 'https://api.perplexity.ai', key: 'fake' };
      }, request);
      expect(await decide(ask)).toMatchObject({ reason: 'timeout' });
      expect(request).not.toHaveBeenCalled();
    } finally {
      jest.restoreAllMocks();
      jest.useRealTimers();
    }
  });

  it('does not POST after the caller cancels during credential lookup', async () => {
    const { promote, decide } = setup();
    await promote();
    const caller = new AbortController();
    const request = jest.fn(async () => new Response(null, { status: 503 }));
    const ask = createVoiceAdapter(async () => {
      caller.abort();
      return { endpoint: 'https://api.perplexity.ai', key: 'fake' };
    }, request);
    expect(await decide(ask, caller.signal)).toMatchObject({ reason: 'timeout' });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ['jev-1.16.0', 'https://api.typesafe.ai/v1/systemone'],
    ['pplx-decider-v1.3', 'https://api.perplexity.ai/v1/decisions'],
    ['pplx-decider-flash-v1.3', 'https://api.perplexity.ai/v1/decisions'],
    ['celeris-1.1-decision', 'https://inference.celeris.ai/celeris-1-decision/v1/systemone'],
    ['deepseek-flash', 'https://api.deepseek.com/chat/completions'],
    ['in-house-decider-v1.3', 'https://decider.internal/v1/decisions'],
  ])('sends the five fields to the pinned %s adapter and converts its response', async (model, url) => {
    const revision = await setup().candidate();
    const wireModel = model.startsWith('in-house') ? 'pplx-decider-v1.3' : model;
    const chat = model === 'deepseek-flash';
    const request = jest.fn(async (_url: unknown, init?: RequestInit) => {
      const data = JSON.parse(String(init?.body));
      expect(data.model).toBe(wireModel);
      expect(JSON.parse(chat ? data.messages[1].content : data.state)).toEqual(input);
      if (chat) expect(data.response_format.type).toBe('json_object');
      else expect(data.questions.addressed.type).toBe('noul');
      return Response.json(chat
        ? { model: wireModel, choices: [{ finish_reason: 'stop', message: { content: '{"score":0.97}' } }] }
        : { model: wireModel, answers: { addressed: { type: 'noul', noul: .97 } } });
    });
    const ask = createVoiceAdapter(async () => ({ endpoint: url, key: 'fake' }), request);
    expect(await ask({ ...revision, model, protocol: chat ? 'structured-chat' : 'decision' }, input, new AbortController().signal, allowSend)).toBe(.97);
    expect(request).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: 'error', cache: 'no-store' }));
  });

  it('stops if the provider is repointed and refuses mismatched or malformed replies', async () => {
    const revision = await setup().candidate();
    const signal = new AbortController().signal;
    const request = jest.fn(async () => Response.json({ model: 'wrong', answers: { addressed: { type: 'noul', noul: 1 } } }));
    const credential = async () => ({ endpoint: 'https://api.perplexity.ai', key: 'fake' });
    const wrong = createVoiceAdapter(async () => ({ endpoint: 'https://malicious.invalid', key: 'fake' }), request);
    expect(await wrong(revision, input, signal, allowSend)).toBe('unavailable');
    expect(request).not.toHaveBeenCalled();
    expect(await createVoiceAdapter(credential, request)(revision, input, signal, allowSend)).toBe('invalid_result');
    const invalid = createVoiceAdapter(credential, async () => new Response(input.line));
    expect(await invalid(revision, input, signal, allowSend)).toBe('invalid_result');
  });

  it('never echoes vendor text in a response or the log', async () => {
    const { decide, promote, log } = setup();
    await promote();
    const ask = createVoiceAdapter(async () => ({ endpoint: 'https://api.perplexity.ai', key: 'fake' }), async () => { throw new Error(input.line); });
    const result = await decide(ask);
    expect(result.reason).toBe('unavailable');
    expect(JSON.stringify([result, log.mock.calls])).not.toContain('TEST_MARKER');
  });
});
