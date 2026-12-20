import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { checkPublicHttpsUrl, safeRequest } from '@/lib/ai-key-fetch';
import { buildAdapter, clearAdapters, runAdapter, type AdapterContext } from '@/lib/decisions/adapters';
import { isProviderAdapter, listDecisionProviders, registerProviderAdapters, verifiedProviderRoute } from '@/lib/decisions/provider';
import { DECISION_IMAGE_BYTES } from '@/lib/decisions/provider-media';
import { validateWithFallback } from '@/lib/decisions/validation';
import type { DecisionInput, Protocol, ValidationReport } from '@/lib/decisions/types';

jest.mock('@/lib/db', () => ({ prisma: { botsAiProvider: { findFirst: jest.fn(), findMany: jest.fn() } } }));
jest.mock('@/lib/encryption', () => ({ decryptApiKey: jest.fn() }));
jest.mock('@/lib/ai-key-fetch', () => ({ ...jest.requireActual('@/lib/ai-key-fetch'), checkPublicHttpsUrl: jest.fn(), safeRequest: jest.fn() }));

const read = prisma.botsAiProvider.findFirst as jest.Mock;
const list = prisma.botsAiProvider.findMany as jest.Mock;
const send = safeRequest as jest.Mock;
const resolve = checkPublicHttpsUrl as jest.Mock;
const provider = { id: 'platform', name: 'Harbor' };
const expected = { provider: 'Lighthouse', model: 'safe-current' };
const route = { ...expected, protocol: 'structured-chat', model: 'check', upstreamModel: expected.model, maxCostMicros: 7 };
const native = { ...route, protocol: 'decision', image: true };
const row = () => ({
  providerId: provider.id,
  name: provider.name,
  endpoint: 'https://gallery.example.test/v1/',
  apiKeyEncrypted: randomUUID(),
  maxTokens: 500,
  settings: { decisionRoutes: [route, native] },
});
const answer = { policy: 'pass', shelf: { id: 'games', confidence: 1 }, coverage: { text: 'full', image: 'none' } };
const chat = (value: unknown = answer) => ({
  ...expected,
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }],
  usage: { prompt_tokens: 12, completion_tokens: 9, cost: 0.0000061 },
});
const pictureAnswer = { ...expected, decision: 'pass', covered: { image: 'full' }, usage: { images: 1, costMicros: 5 } };
const response = (data: unknown) => ({ ok: true, status: 200, body: JSON.stringify(data) });
const input = (extra: Partial<DecisionInput> = {}): DecisionInput => ({
  scope: 'on-discover', slot: 'discover-check', subjectRef: 'probe', fingerprint: 'probe',
  text: 'Lantern lesson', textTruncated: false, required: ['text'], media: [], mediaTruncated: false,
  shelves: ['games'], shelfNames: [{ id: 'games', labelEn: 'Games', labelAr: 'ألعاب' }], policyVersion: 'v1', ...extra,
});
const picture = input({ slot: 'picture-check', media: [{ kind: 'image', ref: 'probe:cover' }], required: ['image'] });
const context = (protocol: Protocol = 'structured-chat'): AdapterContext => ({ provider, protocol, model: route.model });
function adapter(settings = context()) {
  const instance = buildAdapter(settings);
  if (!instance || !isProviderAdapter(instance)) throw new Error('unregistered');
  return instance;
}
async function prepared(protocol: Protocol = 'structured-chat') {
  const check = adapter(context(protocol));
  const preview = await check.prepare();
  const run = (data = input()) => runAdapter(check, data, expected, undefined, route.maxCostMicros);
  return { preview, run };
}
const report = (code: string): ValidationReport => ({ passed: true, at: new Date().toISOString(), tests: [{ name: 'route_identity', code, ok: true }] });

beforeEach(() => {
  jest.resetAllMocks();
  clearAdapters();
  registerProviderAdapters();
  read.mockResolvedValue(row());
  resolve.mockImplementation(async (url: string) => ({ url: new URL(url), addresses: [] }));
  (decryptApiKey as jest.Mock).mockImplementation(() => randomUUID());
  send.mockResolvedValue(response(chat()));
});
afterAll(() => clearAdapters());

it('offers only current server routes and does not select any credential for the menu or the quote', async () => {
  list.mockResolvedValue([row(), { ...row(), settings: { decisionRoutes: [route, route] } }, { ...row(), settings: {} }]);
  expect(await listDecisionProviders()).toEqual([{ ...provider, routes: [route, native].map(({ protocol, model, maxCostMicros }) => ({ model, protocol, maxCostMicros })) }]);
  expect(list.mock.calls[0][0].where).toEqual({ ownerId: null, enabled: true });
  expect(list.mock.calls[0][0].select).not.toHaveProperty('apiKeyEncrypted');
  const { preview } = await prepared();
  expect(preview).toEqual({ ...expected, maxCostMicros: route.maxCostMicros, fingerprint: expect.any(String) });
  expect(read.mock.calls[0][0].select).not.toHaveProperty('apiKeyEncrypted');
  expect(send).not.toHaveBeenCalled();
  expect(decryptApiKey).not.toHaveBeenCalled();
});

it('uses only the selected ownerless provider on every request, never a Brick, chat, voice, wallet or personal-key fallback', async () => {
  const { run } = await prepared();
  const platform = row();
  read.mockResolvedValueOnce(platform);
  const result = await run();
  expect(read.mock.calls.map(([args]) => args.where)).toEqual(Array(2).fill({ providerId: provider.id, ownerId: null, enabled: true }));
  expect(decryptApiKey).toHaveBeenCalledWith(platform.apiKeyEncrypted);
  expect(result).toMatchObject({ status: 'answered', ...expected, usage: { inputTokens: 12, outputTokens: 9, images: null, costMicros: 7 }, shelf: { choice: 'games' }, uncertainty: null });
  expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  expect(resolve).toHaveBeenCalledWith('https://gallery.example.test/v1/chat/completions');
  const [checked, options] = send.mock.calls[0];
  expect(checked).toBe(await resolve.mock.results[0].value);
  expect(options.body).toMatchObject({ model: route.model, response_format: { type: 'json_schema', json_schema: { strict: true, schema: { additionalProperties: false } } } });
  expect(options.body.messages[0].role).toBe('system');
  expect(options.body.max_tokens).toBe(platform.maxTokens);
  // The model is not asked for an uncertainty: nothing uses it, and no number was agreed for it
  expect(JSON.stringify(options.body)).not.toContain('uncertainty');
  expect(options.body.response_format.json_schema.schema.properties).not.toHaveProperty('uncertainty');
  expect(options.body.messages[0].content).not.toContain('Lantern lesson');
  expect(JSON.parse(options.body.messages[1].content)).toEqual({ slot: 'discover-check', policyVersion: 'v1', text: 'Lantern lesson', shelves: ['games'], shelfNames: [{ id: 'games', labelEn: 'Games', labelAr: 'ألعاب' }] });
  read.mockResolvedValueOnce(null);
  expect(await run()).toMatchObject({ status: 'failed', reasonCode: 'route_unavailable' });
  expect(send).toHaveBeenCalledTimes(1);
});

it('never sends a validation probe without a matching reservation and exact scope', async () => {
  const instance = adapter();
  await instance.prepare();
  await expect(adapter({ ...context(), model: 'wrong-model' }).prepare()).rejects.toThrow('route_unavailable');
  for (const cap of [undefined, 0, route.maxCostMicros + 1]) {
    expect(await runAdapter(instance, input(), expected, undefined, cap)).toMatchObject({ reasonCode: 'probe_not_reserved' });
  }
  const { run } = await prepared();
  expect(await run(input({ subjectRef: 'published' }))).toMatchObject({ reasonCode: 'probe_not_reserved' });
  expect(await run(input({ fingerprint: 'published' }))).toMatchObject({ reasonCode: 'probe_not_reserved' });
  read.mockResolvedValue({ ...row(), settings: { decisionRoutes: [{ ...route, maxCostMicros: null }] } });
  const noQuote = adapter();
  await noQuote.prepare();
  expect(await runAdapter(noQuote, input(), expected)).toMatchObject({ reasonCode: 'probe_not_reserved' });
  const missing = { signal: new AbortController().signal, maxCostMicros: null };
  await expect(noQuote.decide(input(), missing)).rejects.toThrow('probe_not_reserved');
  expect(send).not.toHaveBeenCalled();
});

it('cannot swap the endpoint, route or price facts between preview and payment or after promotion', async () => {
  const { run, preview } = await prepared();
  const evidence = report(preview.fingerprint);
  const livePicture = await prepared('decision');
  const pictureAdapter = adapter({ ...context('decision'), validation: report(livePicture.preview.fingerprint) });
  expect(await runAdapter(pictureAdapter, picture, expected)).toMatchObject({ reasonCode: 'invalid_image' });
  const live = (validation: ValidationReport | null, fallback = false) => runAdapter(adapter({ ...context(), validation, fallback }), input({ subjectRef: 'published', fingerprint: 'revision' }), expected);
  expect(await live(null)).toMatchObject({ reasonCode: 'route_changed' });
  expect(await live({ ...evidence, passed: false })).toMatchObject({ reasonCode: 'route_changed' });
  expect(await live(evidence, true)).toMatchObject({ reasonCode: 'route_changed' });
  expect(verifiedProviderRoute({ ...evidence, tests: [{ ...evidence.tests[0], ok: false }] }, preview.fingerprint)).toBe(false);
  expect(await live(evidence)).toMatchObject({ status: 'answered' });
  expect(await live({ ...evidence, tests: [{ ...evidence.tests[0], name: 'fallback_route_identity' }] }, true)).toMatchObject({ status: 'answered' });
  read.mockResolvedValue({ ...row(), endpoint: 'https://moved.example.test' });
  expect(await live(evidence)).toMatchObject({ reasonCode: 'route_changed' });
  expect(await run()).toMatchObject({ reasonCode: 'route_changed' });
  read.mockResolvedValue({ ...row(), settings: { decisionRoutes: [{ ...route, maxCostMicros: 8 }] } });
  expect(await run()).toMatchObject({ reasonCode: 'route_changed' });
  read.mockResolvedValue({ ...row(), settings: { decisionRoutes: [{ ...route, provider: 'Changed' }] } });
  expect(await run()).toMatchObject({ reasonCode: 'route_changed' });
  expect(send).toHaveBeenCalledTimes(2);
});

it('pins the gateway and fails on silent route substitution, preserving actual usage and upstream identity', async () => {
  read.mockResolvedValue({ ...row(), endpoint: 'https://openrouter.ai/api/v1' });
  const { run } = await prepared();
  send.mockResolvedValueOnce(response({ ...chat(), provider: 'Moon' }));
  expect(await run()).toMatchObject({ status: 'failed', provider: 'Moon', reasonCode: 'route_mismatch', usage: { costMicros: 7 } });
  expect(send.mock.calls[0][1].body.provider).toEqual({ only: [route.provider], allow_fallbacks: false, require_parameters: true });
  send.mockResolvedValueOnce(response({ ...chat(), model: 'another' }));
  expect(await run()).toMatchObject({ status: 'failed', model: 'another', reasonCode: 'route_mismatch' });
  send.mockResolvedValueOnce(response({ ...chat(), provider: 'An unexpected sentence', model: 'someone@example.test' }));
  expect(await run()).toMatchObject({ status: 'failed', provider: 'unknown', model: 'unknown' });
  send.mockResolvedValueOnce(response({ ...chat(), provider: undefined }));
  expect(await run()).toMatchObject({ status: 'failed', provider: 'unknown' });
});

it('checks image support on the actual selected model, sends the image and never fetches a supplied address', async () => {
  const text = await prepared();
  expect(await text.run(picture)).toMatchObject({ reasonCode: 'no_image_support' });
  const { run } = await prepared('decision');
  expect(await run({ ...picture, media: [] })).toMatchObject({ reasonCode: 'missing_image' });
  expect(await run({ ...picture, media: [{ kind: 'image', ref: 'https://private.example.test' }] })).toMatchObject({ reasonCode: 'invalid_image' });
  expect(await run({ ...picture, media: [{ kind: 'image', ref: 'data:image/png;base64,' + 'A'.repeat(DECISION_IMAGE_BYTES) }] })).toMatchObject({ reasonCode: 'missing_image' });
  expect(await run({ ...picture, media: [{ kind: 'image', ref: 'data:image/png;base64,AAA' }] })).toMatchObject({ reasonCode: 'invalid_image' });
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValue(response(pictureAnswer));
  const result = await run(picture);
  expect(result).toMatchObject({ status: 'answered', coverage: { image: 'full' }, usage: { images: 1, costMicros: 5 } });
  expect(send.mock.calls[0][1].body.images[0]).toMatch(/^data:image\/png;base64,/);
  expect(resolve).toHaveBeenCalledWith('https://gallery.example.test/v1/');
  send.mockResolvedValueOnce(response({ ...pictureAnswer, covered: { image: 'partial' } }));
  expect(await run(picture)).toMatchObject({ status: 'unsure', reasonCode: 'coverage_incomplete' });
  send.mockResolvedValueOnce(response({ ...pictureAnswer, covered: {} }));
  expect(await run(picture)).toMatchObject({ status: 'failed', reasonCode: 'bad_schema' });
});

it('validates both structured picture probes on the metered path with no real transport', async () => {
  read.mockResolvedValue({ ...row(), settings: { decisionRoutes: [{ ...route, image: true }] } });
  send.mockResolvedValue(response(chat({ ...answer, coverage: { text: 'full', image: 'full' } })));
  const validated = await validateWithFallback({ ...context(), slot: 'picture-check' }, null, 'v1', undefined, 2 * route.maxCostMicros, async () => true);
  expect(validated.report.passed).toBe(true);
  expect(validated.report.measuredUsage?.costMicros).toBe(14);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0][1].body.messages[1].content[1].image_url.url).toMatch(/^data:image\/png;base64,/);
});

it('rejects invalid replies and keeps measured spend without retaining provider prose', async () => {
  const { run } = await prepared();
  for (const payload of [chat({ ...answer, message: 'private' }), chat({ ...answer, policy: 'maybe' }), { ...chat(), choices: [] }]) {
    send.mockResolvedValueOnce(response(payload));
    const result = await run();
    expect(result).toMatchObject({ status: 'failed', usage: { costMicros: 7 }, reasonCode: 'bad_schema', error: { retryable: true } });
    expect(JSON.stringify(result)).not.toContain('private');
  }
  const incomplete = chat();
  incomplete.choices[0].finish_reason = 'length';
  send.mockResolvedValueOnce(response(incomplete));
  expect(await run()).toMatchObject({ reasonCode: 'bad_schema' });
  send.mockResolvedValueOnce(response({ ...chat(), usage: { cost: 0.000008 } }));
  expect(await run()).toMatchObject({ status: 'failed', reasonCode: 'charge_outside_ceiling', usage: { costMicros: 8 } });
  send.mockResolvedValueOnce(response({ ...chat(), usage: {} }));
  expect((await run()).usage.costMicros).toBeNull();
  send.mockResolvedValueOnce(response({ ...pictureAnswer, decision: 'flag', reason: 'private' }));
  const refusal = await (await prepared('decision')).run(picture);
  expect(refusal).toMatchObject({ status: 'rejected', reasonCode: 'policy_flag' });
  expect(JSON.stringify(refusal)).not.toContain('private');
});

it('refuses insecure or redirected endpoints, DNS failures, aborted requests and credential drift', async () => {
  for (const endpoint of ['http://gallery.example.test', 'https://gallery.example.test/?input=secret']) {
    read.mockResolvedValueOnce({ ...row(), endpoint });
    await expect(adapter().prepare()).rejects.toThrow();
  }
  const instance = adapter();
  await instance.prepare();
  const { run } = await prepared();
  const aborted = new AbortController();
  aborted.abort();
  const cancelled = { signal: aborted.signal, maxCostMicros: route.maxCostMicros };
  await expect(instance.decide(input(), cancelled)).rejects.toThrow('timeout');
  read.mockResolvedValueOnce({ ...row(), apiKeyEncrypted: null });
  expect(await run()).toMatchObject({ reasonCode: 'provider_unavailable' });
  resolve.mockRejectedValueOnce(new Error('unavailable private details'));
  expect(await run()).toMatchObject({ reasonCode: 'adapter_error' });
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce({ ...response(chat()), status: 307 });
  expect(await run()).toMatchObject({ status: 'failed', reasonCode: 'provider_http_307' });
  send.mockResolvedValueOnce({ ok: false, reason: 'timeout' });
  expect(await run()).toMatchObject({ status: 'failed', reasonCode: 'timeout' });
});
