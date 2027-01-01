import { readFileSync } from 'node:fs';
import { createConfigService } from '@/lib/decisions/config';
import { createVoiceService } from '@/lib/decisions/voice-service';
import { createVoiceAdapter, type AskVoice, type VoiceTarget } from '@/lib/decisions/voice-routes';
import type { SpendStop } from '@/lib/decisions/voice-service';
import type { CompanyId } from '@/lib/decisions/companies';
import { VOICE_CAUSES, interpretVoice, type VoiceInput } from '@/lib/decisions/voice';
import { MemoryDecisionStore } from '../../helpers/decisions-memory-store';
import { PROBE_SAMPLES, makeWorld } from '../../helpers/decisions-world';

jest.mock('@/lib/db', () => ({ prisma: {} }));

const calibration = { clearAt: .18, sendAt: .87, reportId: 'fake-report', deadlineMs: 500 };
const body = { providerId: 'server', protocol: 'decision' as const, model: 'pplx-decider-v1.3', policyVersion: 'synthetic', calibration: calibration };
const input: VoiceInput = { line: 'TEST_MARKER_LINE', brickName: 'TEST_MARKER_NAME', people: 2, askedQuestion: false, secondsSinceReply: null };
const probes: AskVoice = async (_, data) => data.line.startsWith('Pip,') ? .99 : .01;
const slot = 'voice-check';
const target = (model = body.model, company: CompanyId = 'perplexity', url = 'https://api.perplexity.ai/v1/decisions'): VoiceTarget =>
  ({ company, protocol: company === 'deepseek' ? 'structured-chat' : 'decision', model, url, inPerM: company === 'own' ? 0 : 0.02, outPerM: 0, key: 'fake' });
/** The connection behind whichever setting is asking. */
const connected = async () => target();

function setup(askVoice: AskVoice = probes, allow = true) {
  const store = new MemoryDecisionStore();
  store.addProvider('server', 'Synthetic');
  const engine = { repinAfterChange: jest.fn() };
  // A paid call is counted before it is sent (lib/voice-spend.ts); here it is a stand-in that says yes or no
  const settle = jest.fn(async (_actual: number | null, _unsent?: boolean) => {});
  const spend = jest.fn<Promise<typeof settle | SpendStop | null>, [unknown]>().mockResolvedValue(allow ? settle : null);
  const config = createConfigService({ store, engine, askVoice, samples: PROBE_SAMPLES });
  const log = jest.fn<Promise<void>, [unknown]>().mockResolvedValue(undefined);
  const decide = (ask: AskVoice, caller = new AbortController().signal, start?: number) =>
    createVoiceService({ store, ask, log, spend })(input, caller, start);
  const candidate = async (model = body.model) => {
    const saved = await config.save(slot, { ...body, model }, 'admin');
    await config.validate(slot, saved.id, 'admin');
    // The test sets its own thresholds; these tests are about what is done with given ones
    await store.updateRevision(saved.id, { calibration });
    return (await store.getRevision(saved.id))!;
  };
  const promote = async (model = body.model) => {
    const revision = await candidate(model);
    await config.promote(slot, 'Synthetic evidence', 'admin', revision.id);
    return revision.id;
  };
  return { config, store, engine, log, spend, decide, candidate, promote };
}

describe('a separate synchronous decision in the existing settings lifecycle', () => {
  describe('the books and the stop (Opus read M1)', () => {
    it('counts each paid call before it is sent, a retry included, and never calls the provider when the stop says no', async () => {
      const { promote, decide, spend, log } = setup();
      const id = await promote();
      spend.mockClear();
      const order: string[] = [];
      spend.mockImplementation(async () => { order.push('spend'); return jest.fn(async (_actual: number | null) => {}); });
      const ask = jest.fn<ReturnType<AskVoice>, Parameters<AskVoice>>(async (_r, _i, _s, beforeSend) => {
        await beforeSend(5);
        order.push('ask');
        return order.filter((step) => step === 'ask').length === 1 ? 'transient' : .95;
      });
      expect(await decide(ask)).toMatchObject({ outcome: 'send' });
      expect(order).toEqual(['spend', 'ask', 'spend', 'ask']);
      expect(spend).toHaveBeenCalledWith({ revisionId: id, source: 'live', maximumMicros: 5 });
      // The stop says no: the adapter stops before its request, the caller gets the plain failure and the log says why
      spend.mockResolvedValue(null);
      log.mockClear();
      const sent = jest.fn();
      const stopped: AskVoice = async (_r, _i, _s, beforeSend) => ((await beforeSend(5)) ?? (sent(), .95));
      expect(await decide(stopped)).toEqual({ outcome: 'review', reason: 'unavailable', addressed: null, score: null });
      expect(sent).not.toHaveBeenCalled();
      expect(log.mock.calls).toEqual([[{ revisionId: id, latencyMs: expect.any(Number), reason: 'limit', outcome: 'review', score: null }]]);
    });

    it('sends nothing to a model replaced while its call was being reserved', async () => {
      const { promote, decide, spend, config } = setup();
      await promote();
      spend.mockImplementation(async () => {
        await promote('pplx-decider-flash-v1.3');
        await config.rollback(slot, null, 'admin');
        return jest.fn(async (_actual: number | null) => {});
      });
      const sent = jest.fn();
      const ask: AskVoice = async (_r, _i, _s, beforeSend) => ((await beforeSend(5)) ?? (sent(), .95));
      expect(await decide(ask)).toMatchObject({ outcome: 'review' });
      expect(sent).not.toHaveBeenCalled();
    });

    it('asks the speaker when the model\'s own test result cannot be read', async () => {
      const { promote, decide, store } = setup();
      await promote();
      jest.spyOn(store, 'lastSelfTest').mockRejectedValueOnce(new Error('database down'));
      const ask = jest.fn<ReturnType<AskVoice>, Parameters<AskVoice>>(async () => .95);
      expect(await decide(ask)).toMatchObject({ outcome: 'review', reason: 'unavailable' });
      expect(ask).not.toHaveBeenCalled();
    });

    it('costs nothing when the route cannot be read again after the call was booked', async () => {
      const { promote, decide, spend, store } = setup();
      await promote();
      const settle = jest.fn(async (_actual: number | null, _unsent?: boolean) => {});
      spend.mockImplementation(async () => {
        jest.spyOn(store, 'getSlot').mockRejectedValue(new Error('database down'));
        return settle;
      });
      const sent = jest.fn();
      const ask: AskVoice = async (_r, _i, _s, beforeSend) => ((await beforeSend(5)) ?? (sent(), .95));
      expect(await decide(ask)).toMatchObject({ outcome: 'review', reason: 'unavailable' });
      expect(sent).not.toHaveBeenCalled();
      expect(settle.mock.calls).toEqual([[0, true]]);
    });

    it('settles each sent call to what the company charged', async () => {
      const { promote, decide, spend } = setup();
      await promote();
      const settle = jest.fn(async (_actual: number | null) => {});
      spend.mockResolvedValue(settle);
      await decide(async (_r, _i, _s, beforeSend, used) => (await beforeSend(5)) ?? (used?.(3), .95));
      expect(settle).toHaveBeenCalledWith(3);
    });

    it('stops every call when nothing says it may spend (no stop wired is a stop)', async () => {
      const { promote, store } = setup();
      await promote();
      const sent = jest.fn();
      const ask: AskVoice = async (_r, _i, _s, beforeSend) => ((await beforeSend(5)) ?? (sent(), .95));
      const bare = createVoiceService({ store, ask, log: jest.fn().mockResolvedValue(undefined) });
      expect(await bare(input, new AbortController().signal)).toMatchObject({ outcome: 'review', reason: 'unavailable' });
      expect(sent).not.toHaveBeenCalled();
    });

  });

  describe('trying a model', () => {
    const scored = (yes: number, no: number, cost: number | null = 2): AskVoice => async (_r, data, _s, beforeSend, used) => {
      const stop = await beforeSend(5);
      if (stop) return stop;
      used?.(cost);
      return data.line.startsWith('Pip,') ? yes : no;
    };
    async function tried(ask: AskVoice) {
      const { config } = setup(ask);
      const saved = await config.save(slot, { ...body, calibration: undefined }, 'admin');
      return config.validate(slot, saved.id, 'admin');
    }

    it('sets how sure it must be so that no test line would have been decided wrongly, and records the score', async () => {
      const revision = await tried(scored(.9, .7));
      expect(revision.state).toBe('candidate');
      expect(revision.calibration).toMatchObject({ clearAt: .29, sendAt: .71, deadlineMs: 1000 });
      expect(revision.validation?.score).toMatchObject({ right: 1, total: 2, costMicros: 4 });
    });

    it('does not pass a model that was almost certain about a line it got wrong', async () => {
      const revision = await tried(scored(.9, .995));
      expect(revision).toMatchObject({ state: 'saved', validation: { passed: false, tests: [{ code: 'not_sure_enough' }] } });
    });

    it('stops when the company does not say what a call cost', async () => {
      const revision = await tried(scored(.9, .1, null));
      expect(revision).toMatchObject({ state: 'saved', validation: { tests: [{ code: 'unknown_charge' }] } });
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

  it('takes one model and well formed thresholds only', async () => {
    const { config } = setup();
    for (const change of [
      { calibration: { ...calibration, sendAt: .18 } }, { calibration: { ...calibration, deadlineMs: 0 } },
      { fallback: { model: body.model, protocol: body.protocol, providerId: 'server' } },
    ]) {
      await expect(config.save(slot, { ...body, ...change }, 'admin')).rejects.toMatchObject({ code: 'invalid_voice_route' });
    }
    await expect(config.save(slot, { ...body, providerId: 'someones-key' }, 'admin')).rejects.toMatchObject({ code: 'provider_not_allowed' });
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

  it.each([
    [401, 'key_refused'], [403, 'key_refused'], [402, 'no_credit'], [429, 'provider_busy'], [503, 'provider_busy'],
    [500, 'provider_error'], [400, 'request_refused'], [404, 'request_refused'],
  ])('logs why a %i could not be used, and tells the caller only that the check was unavailable', async (status, cause) => {
    const { promote, decide, log } = setup();
    await promote();
    log.mockClear();
    const request = jest.fn(async () => new Response(input.line, { status, headers: { 'retry-after': '1' } }));
    expect(await decide(createVoiceAdapter(async () => target(), request))).toEqual({ outcome: 'review', reason: 'unavailable', addressed: null, score: null });
    expect(log.mock.calls).toEqual([[expect.objectContaining({ reason: cause, outcome: 'review', score: null })]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('TEST_MARKER');
  });

  it('logs no answer, a changed model, another model\'s answer, and each thing that holds the money back', async () => {
    const { promote, decide, log, spend } = setup();
    await promote();
    const logged = async (ask: AskVoice) => {
      log.mockClear();
      const result = await decide(ask);
      return [result.reason, (log.mock.calls[0][0] as { reason: string }).reason];
    };
    const request = jest.fn(async () => { throw new Error(input.line); });
    expect(await logged(createVoiceAdapter(async () => target(), request))).toEqual(['unavailable', 'no_answer']);
    expect(await logged(createVoiceAdapter(async () => target('another-model'), request))).toEqual(['unavailable', 'model_changed']);
    expect(await logged(createVoiceAdapter(async () => null, request))).toEqual(['unavailable', 'model_changed']);
    expect(await logged(createVoiceAdapter(async () => target(), async () => Response.json({ model: 'another-model', answers: { addressed: { noul: 1 } } }))))
      .toEqual(['invalid_result', 'other_model']);
    for (const stop of ['model_stopped', 'minute_limit', 'books_busy'] as const) {
      spend.mockResolvedValue(stop);
      expect(await logged(createVoiceAdapter(async () => target(), request))).toEqual(['unavailable', stop]);
    }
  });

  it('keeps no cause from a first try when the second one answers', async () => {
    const { promote, decide, log } = setup();
    await promote();
    log.mockClear();
    let tries = 0;
    const ask = jest.fn<ReturnType<AskVoice>, Parameters<AskVoice>>(async (_r, _i, _s, beforeSend, _used, failed) => {
      await beforeSend(5);
      if (++tries === 1) { failed?.('provider_busy'); return 'transient'; }
      return .95;
    });
    expect(await decide(ask)).toMatchObject({ reason: 'addressed' });
    expect(log.mock.calls).toEqual([[expect.objectContaining({ reason: 'addressed' })]]);
  });

  it('allows in the database every word the log can be given', () => {
    const sql = readFileSync('prisma/migrations/20261218160000_voice_decision/migration.sql', 'utf8');
    const allowed = /"reason" IN \(([\s\S]*?)\)\),/.exec(sql)![1].match(/'[a-z_]+'/g)!.map((word) => word.slice(1, -1));
    expect(allowed).toEqual(expect.arrayContaining([...VOICE_CAUSES]));
    for (const cause of VOICE_CAUSES) expect(cause.length).toBeLessThanOrEqual(30);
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
    store.revisions[0].calibration = null;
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

  it('settles a booked call at zero, once, when the setting changes before it can be sent', async () => {
    const { promote, config, decide, spend } = setup();
    await promote();
    const settle = jest.fn(async (_actual: number | null, _unsent?: boolean) => {});
    spend.mockImplementation(async () => {
      await promote('pplx-decider-flash-v1.3');
      await config.rollback(slot, null, 'admin');
      return settle;
    });
    const request = jest.fn(async () => new Response(null, { status: 503 }));
    const result = await decide(createVoiceAdapter(connected, request));
    expect(result).toEqual({ outcome: 'review', reason: 'route_changed', score: null, addressed: null });
    expect(request).not.toHaveBeenCalled();
    expect(settle.mock.calls).toEqual([[0, true]]);
  });

  it.each([1, 2])('stops before POST if Live changes during credential lookup on attempt %i', async (attempt) => {
    const { promote, config, decide, log } = setup();
    await promote();
    let lookups = 0;
    const credential = async () => {
      if (++lookups === attempt) {
        await promote('pplx-decider-flash-v1.3');
        await config.rollback(slot, null, 'admin'); // same pointer, different generation
      }
      return target();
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
        return target();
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
      return target();
    }, request);
    expect(await decide(ask, caller.signal)).toMatchObject({ reason: 'timeout' });
    expect(request).not.toHaveBeenCalled();
  });

  it.each<[CompanyId, string, string]>([
    ['typesafe', 'jev-1.16.0', 'https://api.typesafe.ai/v1/systemone'],
    ['perplexity', 'pplx-decider-v1.3', 'https://api.perplexity.ai/v1/decisions'],
    ['celeris', 'celeris-1.1-decision', 'https://inference.celeris.ai/celeris-1-decision/v1/systemone'],
    ['openrouter', 'typesafe/jev-1.16', 'https://openrouter.ai/api/v1/decisions'],
    ['deepseek', 'deepseek-flash', 'https://api.deepseek.com/chat/completions'],
    ['own', 'our-decider', 'https://decider.example.test/v1/decisions'],
  ])('sends %s the five fields and nothing else, and reads its answer', async (company, model, url) => {
    const route = target(model, company, url);
    const revision = { ...(await setup().candidate(model)), protocol: route.protocol };
    const chat = company === 'deepseek';
    const request = jest.fn(async (_url: unknown, init?: RequestInit) => {
      const data = JSON.parse(String(init?.body));
      expect(data.model).toBe(model);
      expect(JSON.parse(chat ? data.messages[1].content : data.state)).toEqual(input);
      if (chat) expect(data.response_format.type).toBe('json_object');
      else expect(data.questions.addressed.type).toBe('noul');
      // OpenRouter is told to use the model's own maker alone, and only if it keeps nothing
      expect(data.provider).toEqual(company === 'openrouter' ? { zdr: true, allow_fallbacks: false, only: ['typesafe'] } : undefined);
      return Response.json(chat
        ? { model, choices: [{ finish_reason: 'stop', message: { content: '{"score":0.97}' } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }
        : { model: company === 'openrouter' ? model + '-20260917' : model, ...(company === 'openrouter' && { provider: 'TypeSafe' }), answers: { addressed: { type: 'noul', noul: .97 } }, usage: { input_tokens: 100 } });
    });
    const used = jest.fn();
    const ask = createVoiceAdapter(async () => route, request, request);
    expect(await ask(revision, input, new AbortController().signal, allowSend, used)).toBe(.97);
    expect(request).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: 'error', cache: 'no-store' }));
    expect(used).toHaveBeenCalledWith(company === 'own' ? 0 : 2);
  });

  it('stops if the connection is no longer the model that was tested, and refuses mismatched or malformed replies', async () => {
    const revision = await setup().candidate();
    const signal = new AbortController().signal;
    const request = jest.fn(async () => Response.json({ model: 'wrong', answers: { addressed: { type: 'noul', noul: 1 } } }));
    const replaced = createVoiceAdapter(async () => target('another-model'), request);
    expect(await replaced(revision, input, signal, allowSend)).toBe('unavailable');
    expect(request).not.toHaveBeenCalled();
    expect(await createVoiceAdapter(connected, request)(revision, input, signal, allowSend)).toBe('invalid_result');
    const invalid = createVoiceAdapter(connected, async () => new Response(input.line));
    expect(await invalid(revision, input, signal, allowSend)).toBe('invalid_result');
    // OpenRouter passing the words to anyone but the maker is not an answer
    const elsewhere = createVoiceAdapter(async () => target('typesafe/jev-1.16', 'openrouter'), async () => Response.json({ model: 'typesafe/jev-1.16', provider: 'Other', answers: { addressed: { noul: 1 } } }));
    expect(await elsewhere({ ...revision, model: 'typesafe/jev-1.16' }, input, signal, allowSend)).toBe('invalid_result');
  });

  it('never echoes vendor text in a response or the log', async () => {
    const { decide, promote, log } = setup();
    await promote();
    const ask = createVoiceAdapter(connected, async () => { throw new Error(input.line); });
    const result = await decide(ask);
    expect(result.reason).toBe('unavailable');
    expect(JSON.stringify([result, log.mock.calls])).not.toContain('TEST_MARKER');
  });
});
