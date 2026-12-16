import { checkBotModel } from '@/lib/ai-provider-ref';
import { prisma } from '@/lib/db';
import { checkPublicHttpsUrl, safeRequest } from '@/lib/ai-key-fetch';
import { keyModels, noToolsWords } from '@/lib/ai-key-model-list';
import { decryptApiKey } from '@/lib/encryption';
import { allowKeyAttempt } from '@/lib/ai-key-models';

jest.mock('@/lib/db', () => ({ prisma: { botsAiProvider: { findUnique: jest.fn() } } }));
jest.mock('@/lib/encryption', () => ({ decryptApiKey: jest.fn() }));
jest.mock('@/lib/ai-key-model-list', () => ({ ...jest.requireActual('@/lib/ai-key-model-list'), keyModels: jest.fn() }));
jest.mock('@/lib/ai-key-models', () => ({ ...jest.requireActual('@/lib/ai-key-models'), allowKeyAttempt: jest.fn() }));
jest.mock('@/lib/ai-key-fetch', () => ({ ...jest.requireActual('@/lib/ai-key-fetch'), checkPublicHttpsUrl: jest.fn(), safeRequest: jest.fn() }));

const context = { actorId: 'maker', makerId: 'maker', ownerId: 'maker', roomId: null, botId: 'brick', ref: 'key', currentRef: 'key', currentModel: 'old' };
const key = { providerId: 'key', ownerId: 'maker', endpoint: 'https://api.openai.com/v1', apiKeyEncrypted: 'sealed', settings: { kind: 'openai' }, model: 'old' };
const find = prisma.botsAiProvider.findUnique as jest.Mock;
const post = safeRequest as jest.Mock;
const reply = (status: number, message = '') => ({ ok: true, status, body: JSON.stringify({ error: { message } }) });
const pick = () => checkBotModel('sample', context);
const redirect = 'Function tools with reasoning_effort are not supported for sample in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to \'none\'.';

beforeEach(() => {
  jest.resetAllMocks();
  find.mockResolvedValue(key);
  (keyModels as jest.Mock).mockResolvedValue({ ok: true, listed: true, models: ['sample'], facts: {} });
  (allowKeyAttempt as jest.Mock).mockReturnValue(true);
  (decryptApiKey as jest.Mock).mockReturnValue('fixture');
  (checkPublicHttpsUrl as jest.Mock).mockImplementation(async (address: string) => ({ url: new URL(address), addresses: ['checked'] }));
  post.mockResolvedValue(reply(200));
});

it('checks the newly picked model with a harmless tool and the saved key', async () => {
  expect(await pick()).toBeNull();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0][0].url.pathname).toBe('/v1/chat/completions');
  expect(post.mock.calls[0][1]).toMatchObject({
    headers: { Authorization: 'Bearer fixture' },
    body: { model: 'sample', tools: [{ type: 'function', function: { name: 'noop' } }] },
  });
});

it('follows the specific redirect with the same tool and checked address, without storing the probe', async () => {
  post.mockResolvedValueOnce(reply(400, redirect));
  expect(await pick()).toBeNull();
  expect(post).toHaveBeenCalledTimes(2);
  const [address, options] = post.mock.calls[1];
  expect(address.url.href).toBe('https://api.openai.com/v1/responses');
  expect(address.addresses).toBe(post.mock.calls[0][0].addresses);
  expect(options.body).toEqual({
    model: 'sample', input: post.mock.calls[0][1].body.messages, store: false, stream: false,
    max_output_tokens: post.mock.calls[0][1].body.max_completion_tokens,
    tools: [{ type: 'function', ...post.mock.calls[0][1].body.tools[0].function, strict: false }],
  });
});

it.each([[400, 'does not support tools'], [404, 'No endpoints found that support tool use'], [422, 'bad request']])(
  'shows the existing words when only the tool is refused (%s)', async (status, message) => {
    post.mockResolvedValueOnce(reply(Number(status), String(message)));
    expect(await pick()).toBe(noToolsWords('sample'));
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][1].body.tools).toBeUndefined();
  }
);

it('keeps a listed model that refuses both tiny requests, but requires a reply for a typed model', async () => {
  post.mockResolvedValue(reply(400, 'max_tokens too small'));
  expect(await pick()).toBeNull();
  expect(post).toHaveBeenCalledTimes(2);
  (keyModels as jest.Mock).mockResolvedValue({ ok: true, listed: false, models: ['sample'], facts: {} });
  find.mockResolvedValue({ ...key, settings: { kind: 'ollama' }, endpoint: 'https://server.example', apiKeyEncrypted: null });
  expect(await pick()).toContain('failed (400)');
  expect(post.mock.calls[2][0].url.href).toBe('https://server.example/v1/chat/completions');
  expect(post.mock.calls[2][1].headers.Authorization).toBeUndefined();
});

it.each([401, 402, 404, 429, 503])('does not interpret a provider failure as no tools (%s)', async status => {
  post.mockResolvedValue(reply(status));
  const error = await pick();
  expect(error).toBeTruthy();
  expect(error).not.toBe(noToolsWords('sample'));
  expect(post).toHaveBeenCalledTimes(1);
});

it('keeps the second failure when a plain check or a Responses check is refused', async () => {
  post.mockResolvedValueOnce(reply(400)).mockResolvedValueOnce(reply(429));
  expect(await pick()).toContain('busy');
  post.mockResolvedValueOnce(reply(400, redirect)).mockResolvedValueOnce(reply(401));
  expect(await pick()).toContain('didn’t accept');
  expect(post).toHaveBeenCalledTimes(4);
});

it('never calls out on unchanged, cleared, unauthorized, unlisted or known tool-less choices', async () => {
  for (const model of [undefined, null, 'old']) expect(await checkBotModel(model, context)).toBeNull();
  expect(await checkBotModel('sample', { ...context, actorId: 'other' })).toBeTruthy();
  expect(await checkBotModel('sample', { ...context, ownerId: 'other' })).toBeTruthy();
  expect(await checkBotModel('missing', context)).toBeTruthy();
  find.mockResolvedValue({ ...key, settings: { ...key.settings, modelFacts: { sample: { tools: false } } } });
  expect(await pick()).toBe(noToolsWords('sample'));
  expect(decryptApiKey).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it('keeps key checks within their existing gate and handles unreadable keys', async () => {
  (allowKeyAttempt as jest.Mock).mockReturnValueOnce(false);
  expect(await pick()).toContain('Too many tries');
  (decryptApiKey as jest.Mock).mockImplementation(() => { throw new Error('fixture'); });
  expect(await pick()).toContain('can’t be read');
  expect(post).not.toHaveBeenCalled();
});

it('does not downgrade or report a tool-less model when Responses itself refuses the probe', async () => {
  post.mockResolvedValueOnce(reply(400, redirect)).mockResolvedValueOnce(reply(400, 'invalid request'));
  expect(await pick()).toContain('failed (400)');
  expect(post).toHaveBeenCalledTimes(2);
});

it('does not try Responses at a typed server or on a plain probe', async () => {
  find.mockResolvedValue({ ...key, settings: { kind: 'ollama' }, endpoint: 'https://server.example', apiKeyEncrypted: null });
  post.mockResolvedValue(reply(400, redirect));
  await pick();
  expect(post.mock.calls.map(([address]) => address.url.href)).toEqual([
    'https://server.example/v1/chat/completions', 'https://server.example/v1/chat/completions',
  ]);
});
