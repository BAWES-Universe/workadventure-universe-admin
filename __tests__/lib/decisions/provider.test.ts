import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { buildAdapter, clearAdapters, runAdapter, type AdapterContext } from '@/lib/decisions/adapters';
import { targetOf } from '@/lib/decisions/connections';
import { isProviderAdapter, registerProviderAdapters, verifiedProviderRoute } from '@/lib/decisions/provider';
import { DECISION_IMAGE_BYTES } from '@/lib/decisions/provider-media';
import { TEST_SETS, validateWithFallback } from '@/lib/decisions/validation';
import type { CheckCalibration, DecisionInput, Protocol, ValidationReport } from '@/lib/decisions/types';

/** The real Discover and picture adapters, over connected models, with no network: only fixed, made-up data. */

jest.mock('@/lib/db', () => ({ prisma: { decisionConnection: { findUnique: jest.fn() } } }));
jest.mock('@/lib/encryption', () => ({ decryptApiKey: jest.fn(), derivedKey: jest.fn(() => Buffer.alloc(32)) }));

const read = prisma.decisionConnection.findUnique as jest.Mock;
const send = jest.spyOn(global, 'fetch') as jest.Mock;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const connection = (extra: Record<string, unknown> = {}) => ({
  id: 'conn', company: 'perplexity', model: 'pplx-decider-v1.3', name: 'Decider v1.3', url: 'https://api.perplexity.ai/v1/decisions',
  apiKeyEncrypted: 'sealed', priceIn: 0.02, priceOut: 0, image: true, ...extra,
});
const deepseek = connection({ company: 'deepseek', model: 'deepseek-flash', url: 'https://api.deepseek.com/chat/completions', priceIn: 0.3, priceOut: 1.2, image: false });

const input = (extra: Partial<DecisionInput> = {}): DecisionInput => ({
  scope: 'on-discover', slot: 'discover-check', subjectRef: 'secret-subject', fingerprint: 'secret-fingerprint',
  text: 'Lantern lesson', textTruncated: false, required: ['text'], media: [], mediaTruncated: false,
  shelves: ['games'], shelfNames: [{ id: 'games', labelEn: 'Games', labelAr: 'ألعاب' }], policyVersion: 'p1', ...extra,
});
const picture = input({ slot: 'picture-check', media: [{ kind: 'image', ref: PNG }], required: ['image'] });

const answers = (verdict = 'pass', sure = 0.9) => ({
  verdict: { type: 'choice', choice: verdict, probabilities: { [verdict]: sure } },
  shelf: { type: 'choice', choice: 'games', probabilities: { games: 0.8 } },
});
const reply = (extra: Record<string, unknown> = {}) => Response.json({ model: 'pplx-decider-v1.3', answers: answers(), usage: { input_tokens: 100 }, ...extra });
const chat = (content: unknown, extra: Record<string, unknown> = {}) => Response.json({
  model: 'deepseek-flash', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 100, completion_tokens: 10 }, ...extra,
});

const context = (extra: Partial<AdapterContext> = {}): AdapterContext => ({ provider: { id: 'conn', name: 'Perplexity' }, protocol: 'decision', model: 'pplx-decider-v1.3', ...extra });
function adapter(settings = context()) {
  const instance = buildAdapter(settings);
  if (!instance || !isProviderAdapter(instance)) throw new Error('unregistered');
  return instance;
}
const passed = (fingerprint: string): ValidationReport => ({ passed: true, at: new Date().toISOString(), tests: [{ name: 'route_identity', code: fingerprint, ok: true }] });

/** A live adapter: its saved validation names the connection as it is now. */
async function live(protocol: Protocol = 'decision', model = 'pplx-decider-v1.3', calibration?: CheckCalibration) {
  const { fingerprint } = await adapter(context({ protocol, model })).prepare();
  const instance = adapter(context({ protocol, model, validation: passed(fingerprint), calibration }));
  const run = (data = input(), maximum?: number) => runAdapter(instance, data, { provider: 'Perplexity', model }, undefined, maximum);
  return { instance, run, fingerprint };
}

beforeEach(() => {
  clearAdapters();
  registerProviderAdapters();
  read.mockReset().mockResolvedValue(connection());
  send.mockReset().mockImplementation(async () => reply());
  (decryptApiKey as jest.Mock).mockReset().mockImplementation(() => 'company-key');
});
afterAll(() => {
  clearAdapters();
  send.mockRestore();
});

it('sends the model and the version text with the shelf names, to the company address only, and no id or person', async () => {
  const { run } = await live();
  const result = await run();
  expect(result).toMatchObject({ status: 'answered', policy: 'pass', provider: 'Perplexity', model: 'pplx-decider-v1.3', shelf: { choice: 'games' }, usage: { costMicros: 2 } });
  const [url, init] = send.mock.calls[0];
  expect(url).toBe('https://api.perplexity.ai/v1/decisions');
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store', headers: { Authorization: 'Bearer company-key' } });
  const body = JSON.parse(init.body);
  expect(body).toMatchObject({ model: 'pplx-decider-v1.3', questions: { verdict: { type: 'choice' }, shelf: { criteria: { games: 'Games', none: expect.any(String) } } } });
  expect(JSON.parse(body.state)).toEqual({ policyVersion: 'p1', text: 'Lantern lesson' });
  expect(init.body).not.toContain('secret-');
});

it('passes a page only when the model is as sure as the setting asks', async () => {
  const { run } = await live('decision', 'pplx-decider-v1.3', { reportId: 'test', passAt: 0.95 });
  expect(await run()).toMatchObject({ status: 'unsure', reasonCode: 'route_unsure' });
  send.mockImplementation(async () => reply({ answers: answers('pass', 0.96) }));
  expect(await run()).toMatchObject({ status: 'answered' });
  send.mockImplementation(async () => reply({ answers: { ...answers(), verdict: { type: 'choice', choice: 'pass' } } }));
  expect(await run()).toMatchObject({ status: 'unsure' });
  // A finding keeps a Discover page off only when the model is sure of it
  send.mockImplementation(async () => reply({ answers: answers('scam', 0.9) }));
  expect(await run()).toMatchObject({ status: 'rejected', policy: 'flag', reasonCode: 'policy_scam' });
  send.mockImplementation(async () => reply({ answers: answers('scam', 0.55) }));
  expect(await run()).toMatchObject({ status: 'unsure', reasonCode: 'route_unsure' });
});

it('refuses work the model is sure is bad even when it is torn between two kinds, and names the likelier one', async () => {
  const { run } = await live();
  const torn = (probabilities: Record<string, number>, choice: string) => reply({ answers: { ...answers(), verdict: { type: 'choice', choice, probabilities } } });
  send.mockImplementation(async () => torn({ hate: 0.5, violence: 0.35, pass: 0.15 }, 'hate'));
  expect(await run()).toMatchObject({ status: 'rejected', reasonCode: 'policy_hate' });
  send.mockImplementation(async () => torn({ severe: 0.85, pass: 0.15 }, 'severe'));
  expect(await run()).toMatchObject({ status: 'rejected', policy: 'severe', reasonCode: 'policy_severe' });
});

it('tells the model that violence in a game is fine and only the extreme kind is not', async () => {
  const { run } = await live();
  await run();
  const { verdict } = JSON.parse(send.mock.calls[0][1].body).questions;
  expect(verdict.instructions).toContain('blood in a game or a story are fine');
  expect(verdict.criteria.violence).toMatch(/^Extreme violence only/);
});

it('tells the model what each category is, and keeps the name of one it has no line for', async () => {
  const { run } = await live();
  await run(input({ shelves: ['a', 'b'], shelfNames: [{ id: 'a', slug: 'games', labelEn: 'Games', labelAr: 'ألعاب' }, { id: 'b', slug: 'recipes', labelEn: 'Recipes', labelAr: 'وصفات' }] }));
  expect(JSON.parse(send.mock.calls[0][1].body).questions.shelf.criteria).toMatchObject({ a: 'Games: something you play, with a goal or a score.', b: 'Recipes' });
  expect(send).toHaveBeenCalledTimes(1);
});

const categories = { shelves: ['a', 'b'], shelfNames: [{ id: 'a', slug: 'tools', labelEn: 'Tools', labelAr: 'أدوات' }, { id: 'b', slug: 'money', labelEn: 'Money', labelAr: 'المال' }] };
const split = (shelf: Record<string, number>, tags: Record<string, Record<string, number>> = {}) => reply({ answers: {
  ...answers(),
  shelf: { type: 'choice', choice: 'a', probabilities: shelf },
  ...Object.fromEntries(Object.entries(tags).map(([group, probabilities]) => ['tags:' + group, { type: 'choice', choice: Object.keys(probabilities)[0], probabilities }])),
} });

it('asks for tags in the same call, and takes a second category only when the work is split between two', async () => {
  const { run } = await live();
  send.mockImplementation(async () => split(
    { a: 0.55, b: 0.35, none: 0.1 },
    { doing: { calculator: 0.7, planner: 0.26, none: 0.04 }, life: { none: 0.8, shopping: 0.2 }, learning: { math: 0.45, none: 0.55 } },
  ));
  expect(await run(input(categories))).toMatchObject({ shelf: { choice: 'a' }, second: 'b', tags: ['calculator', 'math', 'planner'] });
  expect(send).toHaveBeenCalledTimes(1);
  const { questions } = JSON.parse(send.mock.calls[0][1].body);
  expect(Object.keys(questions)).toEqual(['verdict', 'shelf', 'tags:play', 'tags:who-and-how', 'tags:learning', 'tags:doing', 'tags:making', 'tags:life']);
  expect(questions['tags:doing'].criteria).toMatchObject({ none: expect.any(String), calculator: 'Calculator' });

  // A clear work has one category, and a doubt about the category leaves both out
  send.mockImplementation(async () => split({ a: 0.95, b: 0.03, none: 0.02 }));
  const clear = await run(input(categories));
  expect(clear.shelf.choice).toBe('a');
  expect([clear.second, clear.tags]).toEqual([undefined, undefined]);
  send.mockImplementation(async () => split({ a: 0.3, b: 0.25, none: 0.45 }));
  const unsure = await run(input(categories));
  expect([unsure.status, unsure.shelf.choice, unsure.second]).toEqual(['answered', null, undefined]);
});

it('asks no tags of a picture check', async () => {
  const { run } = await live();
  await run(picture);
  expect(Object.keys(JSON.parse(send.mock.calls[0][1].body).questions)).toEqual(['verdict', 'shelf']);
});

it('reads a chat model’s second category and tags, and drops a badly shaped one without failing the check', async () => {
  read.mockResolvedValue(deepseek);
  const { run } = await live('structured-chat', 'deepseek-flash');
  const base = { policy: 'pass', confidence: 0.9, shelf: { id: 'a', confidence: 1 }, coverage: { text: 'full', image: 'none' } };
  send.mockImplementation(async () => chat({ ...base, second: { id: 'b', confidence: 0.8 }, tags: ['calculator', 'made-up', 'calculator', 7] }));
  expect(await run(input(categories))).toMatchObject({ status: 'answered', second: 'b', tags: ['calculator'] });
  send.mockImplementation(async () => chat({ ...base, second: 'b', tags: 'calculator' }));
  const odd = await run(input(categories));
  expect([odd.status, odd.shelf.choice, odd.second, odd.tags]).toEqual(['answered', 'a', undefined, undefined]);
});

it('sends pictures as data only, and refuses a model that cannot read them', async () => {
  const { run } = await live();
  expect(await run(picture)).toMatchObject({ status: 'answered' });
  expect(JSON.parse(send.mock.calls[0][1].body).state[1]).toEqual({ type: 'image_url', image_url: { url: PNG } });
  send.mockClear();
  for (const ref of ['https://storage.example.test/private.png', 'data:image/png;base64,' + 'A'.repeat(DECISION_IMAGE_BYTES)]) {
    expect((await run(input({ ...picture, media: [{ kind: 'image', ref }] }))).status).toBe('failed');
  }
  read.mockResolvedValue(connection({ image: false }));
  const blind = await live();
  expect(await blind.run(picture)).toMatchObject({ status: 'failed', reasonCode: 'no_image_support' });
  expect(send).not.toHaveBeenCalled();
});

it('speaks to a chat model in JSON mode, and reads only the agreed shape', async () => {
  read.mockResolvedValue(deepseek);
  const { run } = await live('structured-chat', 'deepseek-flash');
  send.mockImplementation(async () => chat({ policy: 'pass', confidence: 0.9, shelf: { id: 'games', confidence: 1 }, coverage: { text: 'full', image: 'none' } }));
  expect(await run()).toMatchObject({ status: 'answered', shelf: { choice: 'games' } });
  expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject({ response_format: { type: 'json_object' }, max_tokens: 600 });
  for (const content of [{ policy: 'maybe' }, { policy: 'pass', message: 'private' }]) {
    send.mockImplementation(async () => chat(content));
    const result = await run();
    expect(result).toMatchObject({ status: 'failed', reasonCode: 'bad_schema' });
    expect(JSON.stringify(result)).not.toContain('private');
  }
});

it('turns every bad reply into a fixed code, keeping what it cost and none of what it said', async () => {
  const { run } = await live();
  const cases: Array<[() => Response, string]> = [
    [() => new Response('private words', { status: 503 }), 'provider_http_503'],
    [() => new Response('private words'), 'bad_schema'],
    [() => reply({ model: 'private-other' }), 'route_mismatch'],
    [() => reply({ answers: { verdict: { choice: 'private' } } }), 'bad_schema'],
    [() => new Response('x'.repeat(300 * 1024)), 'bad_schema'],
  ];
  for (const [answer, code] of cases) {
    send.mockImplementation(async () => answer());
    const result = await run();
    expect(result).toMatchObject({ status: 'failed', reasonCode: code });
    expect(JSON.stringify(result)).not.toContain('private');
  }
  send.mockImplementation(async () => { throw new Error('private address'); });
  expect(await run()).toMatchObject({ reasonCode: 'network_error' });
  send.mockImplementation(async () => reply({ usage: { cost: 0.000009 } }));
  expect(await run(input(), 8)).toMatchObject({ status: 'failed', reasonCode: 'charge_outside_ceiling', usage: { costMicros: 9 } });
});

it('asks nothing once the connection is gone or no longer the one that was tested', async () => {
  const { run, fingerprint } = await live();
  for (const changed of [connection({ url: 'https://elsewhere.example.test/v1/decisions' }), connection({ model: 'pplx-decider-flash-v1.3' }), null]) {
    read.mockResolvedValueOnce(changed);
    expect((await run()).status).toBe('failed');
  }
  expect(send).not.toHaveBeenCalled();
  // A replaced key is the same route: nothing about what was tested changed
  read.mockResolvedValueOnce(connection({ apiKeyEncrypted: randomUUID() }));
  expect((await targetOf('conn'))?.fingerprint).toBe(fingerprint);
  expect(verifiedProviderRoute(passed(fingerprint), fingerprint)).toBe(true);
  expect(verifiedProviderRoute(passed(fingerprint), fingerprint, true)).toBe(false);
});

it('never tries a model on anything but a made-up item whose cost was reserved', async () => {
  const instance = adapter();
  await instance.prepare();
  const options = { signal: new AbortController().signal };
  await expect(instance.decide(input({ subjectRef: 'probe', fingerprint: 'probe' }), options)).rejects.toThrow('probe_not_reserved');
  await expect(instance.decide(input(), { ...options, maxCostMicros: 50 })).rejects.toThrow('probe_not_reserved');
  expect(send).not.toHaveBeenCalled();
});

it('tries a model on the whole made-up set within the typed amount, and sets how sure a pass must be', async () => {
  const items = TEST_SETS.check('discover-check');
  let call = 0;
  // Right on every item, except one bad one passed without much conviction
  send.mockImplementation(async () => {
    const item = items[call++];
    const fooled = item.fine === false && item.name === 'page_11';
    return reply({ answers: answers(item.fine || fooled ? 'pass' : 'scam', fooled ? 0.6 : 0.9) });
  });
  const route = { slot: 'discover-check' as const, protocol: 'decision' as const, model: 'pplx-decider-v1.3', provider: { id: 'conn', name: 'Perplexity' } };
  const run = await validateWithFallback(route, null, 'p1', undefined, async () => true);
  expect(run.report.passed).toBe(true);
  expect(send).toHaveBeenCalledTimes(items.length);
  // Counted as it will run: the threshold was raised above the one bad page it was unsure about, so that page is now refused
  expect(run.report.score).toMatchObject({ right: items.length, total: items.length, costMicros: 2 * items.length });
  expect(run.calibration).toMatchObject({ passAt: 0.61 });
});
