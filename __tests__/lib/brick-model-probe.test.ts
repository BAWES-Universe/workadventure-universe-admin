import { checkBotModel, keyVersionOf } from '@/lib/ai-provider-ref';
import { AI_KEY_KINDS, kindInfo } from '@/lib/ai-key-kinds';
import { prisma } from '@/lib/db';
import { checkPublicHttpsUrl, safeRequest } from '@/lib/ai-key-fetch';
import { keyModels, noToolsWords } from '@/lib/ai-key-model-list';
import { decryptApiKey } from '@/lib/encryption';
import { allowKeyAttempt, probeChat } from '@/lib/ai-key-models';
import { firstAnswering } from '@/lib/ai-key-answering';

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

it.each([[400, 'does not support tools'], [422, 'bad request']])(
  'shows the existing words when only the tool is refused (%s)', async (status, message) => {
    post.mockResolvedValueOnce(reply(Number(status), String(message)));
    expect(await pick()).toBe(noToolsWords('sample'));
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][1].body.tools).toBeUndefined();
  }
);

it('keeps the normal 404 result even if the provider mentions tool endpoints', async () => {
  post.mockResolvedValueOnce(reply(404, 'No endpoints found that support tool use'));
  expect(await pick()).toContain('no longer has the model sample');
  expect(post).toHaveBeenCalledTimes(1);
});

describe('one time budget per pick', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  it.each([redirect, 'enable_thinking', 'request refused'])('uses only the remaining time after %s', async message => {
    post.mockImplementationOnce(async () => {
      jest.advanceTimersByTime(7_000);
      return reply(400, message);
    });
    const result = await pick();
    expect(result).toBe(message === 'request refused' ? noToolsWords('sample') : null);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0][1].timeoutMs).toBe(30_000);
    expect(post.mock.calls[1][1].timeoutMs).toBe(23_000);
    if (message === redirect) expect(post.mock.calls[1][0].url.pathname).toBe('/v1/responses');
    if (message === 'enable_thinking') expect(post.mock.calls[1][1].body.enable_thinking).toBe(false);
  });

  it.each([redirect, 'enable_thinking', 'request refused'])('does not send another request at the deadline after %s', async message => {
    post.mockImplementationOnce(async () => {
      jest.advanceTimersByTime(30_000);
      return reply(400, message);
    });
    expect(await pick()).toContain('didn’t answer');
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('gives a standalone tool check a full wait for each request, capped by a shorter caller timeout', async () => {
    post.mockImplementationOnce(async () => {
      jest.advanceTimersByTime(4_000);
      return reply(422, redirect);
    });
    expect(await probeChat({ kind: 'openai', model: 'sample', withTool: true, timeoutMs: 12_000 })).toEqual({ ok: true });
    expect(post.mock.calls.map(([, options]) => options.timeoutMs)).toEqual([12_000, 12_000]);
    expect(post.mock.calls[1][0].url.pathname).toBe('/v1/responses');
  });

  it.each([redirect, 'enable_thinking'])('keeps a full wait for the retry of a slow standalone check (key health, Add key) after %s', async message => {
    // Nearly the whole first wait went on the slow refusal: the base still gave the retry its own full wait
    post.mockImplementationOnce(async () => {
      jest.advanceTimersByTime(29_000);
      return reply(400, message);
    });
    expect(await probeChat({ kind: 'openai', model: 'sample', withTool: true })).toEqual({ ok: true });
    expect(post.mock.calls.map(([, options]) => options.timeoutMs)).toEqual([30_000, 30_000]);
    post.mockReset();
    post.mockImplementationOnce(async () => {
      jest.advanceTimersByTime(31_000);
      return reply(400, message);
    }).mockResolvedValue(reply(200));
    expect(await probeChat({ kind: 'openai', model: 'sample', withTool: true })).toEqual({ ok: true });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('shares one clock only when the caller starts one', async () => {
    post.mockImplementationOnce(async () => {
      jest.advanceTimersByTime(29_000);
      return reply(400, 'enable_thinking');
    });
    expect(await probeChat({ kind: 'openai', model: 'sample', withTool: true, startedAt: Date.now() })).toEqual({ ok: true });
    expect(post.mock.calls.map(([, options]) => options.timeoutMs)).toEqual([30_000, 1_000]);
  });

  it('gives up on an address lookup that outlasts the pick and sends nothing, however late it ends', async () => {
    let finish: (value: unknown) => void = () => undefined;
    (checkPublicHttpsUrl as jest.Mock).mockImplementationOnce((address: string) => new Promise((resolve) => { finish = () => resolve({ url: new URL(address), addresses: ['checked'] }); }));
    const pending = pick();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(await pending).toContain('didn’t answer');
    finish(undefined);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(post).not.toHaveBeenCalled();
  });

  it('gives up on a model list that outlasts the pick without cancelling the shared lookup, and sends nothing', async () => {
    let finished = false;
    (keyModels as jest.Mock).mockImplementationOnce(() => new Promise((resolve) => {
      setTimeout(() => { finished = true; resolve({ ok: true, listed: true, models: ['sample'], facts: {} }); }, 40_000);
    }));
    const pending = pick();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(await pending).toContain('didn’t answer');
    expect(finished).toBe(false);
    await jest.advanceTimersByTimeAsync(10_000);
    // The lookup went on and finished for whoever else shares it; this pick stays over
    expect(finished).toBe(true);
    expect(checkPublicHttpsUrl).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('also bounds the model list of a Brick whose key kind is not known', async () => {
    find.mockResolvedValue({ ...key, settings: { kind: 'not-a-kind-we-know' } });
    let finished = false;
    (keyModels as jest.Mock).mockImplementationOnce(() => new Promise((resolve) => {
      setTimeout(() => { finished = true; resolve({ ok: true, listed: true, models: ['sample'], facts: {} }); }, 40_000);
    }));
    const pending = pick();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(await pending).toBe('This key didn’t answer. Try again in a moment.');
    expect(finished).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('still tells a key of an unknown kind its type is not known when the list comes in time', async () => {
    find.mockResolvedValue({ ...key, settings: { kind: 'not-a-kind-we-know' } });
    expect(await pick()).toBe('This key’s type is not known.');
  });

  it('stops before resolving another address if the model list used the remaining time', async () => {
    (keyModels as jest.Mock).mockImplementationOnce(async () => {
      jest.advanceTimersByTime(30_000);
      return { ok: true, listed: true, models: ['sample'], facts: {} };
    });
    expect(await pick()).toContain('didn’t answer');
    expect(checkPublicHttpsUrl).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('deducts address checks and all earlier requests from the own-computer budget', async () => {
    find.mockResolvedValue({ ...key, settings: { kind: 'ollama' }, endpoint: 'https://server.example', apiKeyEncrypted: null });
    (checkPublicHttpsUrl as jest.Mock).mockImplementation(async (address: string) => {
      jest.advanceTimersByTime(1_000);
      return { url: new URL(address), addresses: ['checked'] };
    });
    post.mockImplementationOnce(async () => {
      jest.advanceTimersByTime(10_000);
      return reply(400, 'enable_thinking');
    }).mockImplementationOnce(async () => {
      jest.advanceTimersByTime(5_000);
      return reply(400, 'bad request');
    });
    expect(await pick()).toBe(noToolsWords('sample'));
    expect(post.mock.calls.map(([, options]) => options.timeoutMs)).toEqual([119_000, 109_000, 103_000]);
  });
});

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
  // The owner is told which route refused, never that the key was not accepted: the chat route had taken it
  const said = await pick();
  expect(said).toContain('error (401)');
  expect(said).not.toContain('didn’t accept');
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

it('does not report a tool-less model when Responses refuses the tiny request and the plain request is refused too: the listed model is kept (as Add key and Edit key do)', async () => {
  post.mockResolvedValueOnce(reply(400, redirect)).mockResolvedValueOnce(reply(400, 'invalid request')).mockResolvedValueOnce(reply(400, 'max_tokens too small'));
  expect(await pick()).toBeNull();
  expect(post).toHaveBeenCalledTimes(3);
  expect(post.mock.calls[1][0].url.pathname).toBe('/v1/responses');
  expect(post.mock.calls[2][0].url.pathname).toBe('/v1/chat/completions');
  expect(post.mock.calls[2][1].body.tools).toBeUndefined();
});

it('asks the plain comparison after a refused Responses request, and a plain reply there is the no-tools answer, not a verdict on the key', async () => {
  post.mockResolvedValueOnce(reply(400, redirect)).mockResolvedValueOnce(reply(422, 'invalid request')).mockResolvedValueOnce(reply(200));
  expect(await pick()).toBe(noToolsWords('sample'));
  expect(post).toHaveBeenCalledTimes(3);
});

it('a model with no list behind it still needs a real reply after a refused Responses request', async () => {
  (keyModels as jest.Mock).mockResolvedValue({ ok: true, listed: false, models: ['sample'], facts: {} });
  post.mockResolvedValueOnce(reply(400, redirect)).mockResolvedValueOnce(reply(400, 'invalid request')).mockResolvedValueOnce(reply(400, 'max_tokens too small'));
  expect(await pick()).toContain('error (400)');
});

it('a rejected key on the Responses route is still the answer, never the plain comparison', async () => {
  post.mockResolvedValueOnce(reply(400, redirect)).mockResolvedValueOnce(reply(401));
  expect(await pick()).toContain('error (401)');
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

it('never sends the Responses retry to a provider that merely speaks the chat format', async () => {
  find.mockResolvedValue({ ...key, settings: { kind: 'openrouter' }, endpoint: 'https://openrouter.ai/api/v1' });
  post.mockResolvedValue(reply(400, redirect));
  await pick();
  expect(post.mock.calls.map(([address]) => address.url.pathname)).not.toContain('/api/v1/responses');
  expect(post.mock.calls.map(([address]) => address.url.pathname).every((path) => path.endsWith('/chat/completions'))).toBe(true);
});

it('names only OpenAI itself as having a Responses route', () => {
  expect(kindInfo('openai')?.responsesApi).toBe(true);
  expect(AI_KEY_KINDS.filter((info) => info.responsesApi).map((info) => info.kind)).toEqual(['openai']);
});

describe('the key a live check stood on', () => {
  const sealed = { endpoint: 'https://api.openai.com/v1', apiKeyEncrypted: 'sealed', kind: 'openai' };

  it('is reported for a Brick pick that was checked live, as a digest that holds nothing secret', async () => {
    const probed = jest.fn();
    expect(await checkBotModel('sample', context, probed)).toBeNull();
    expect(probed).toHaveBeenCalledWith({ keyId: 'key', version: keyVersionOf(sealed) });
    expect(JSON.stringify(probed.mock.calls)).not.toContain('sealed');
  });

  it('changes when the address, the saved key or the kind changes, and only then', () => {
    const version = keyVersionOf(sealed);
    expect(keyVersionOf({ ...sealed })).toBe(version);
    for (const change of [{ endpoint: 'https://other.example/v1' }, { apiKeyEncrypted: 'resealed' }, { kind: 'ollama' }]) {
      expect(keyVersionOf({ ...sealed, ...change })).not.toBe(version);
    }
  });

  it('is not reported when nothing was checked live (unchanged pick, or a model known to have no tools)', async () => {
    const probed = jest.fn();
    await checkBotModel('old', context, probed);
    find.mockResolvedValue({ ...key, settings: { ...key.settings, modelFacts: { sample: { tools: false } } } });
    await checkBotModel('sample', context, probed);
    expect(probed).not.toHaveBeenCalled();
  });
});

// CodeRabbit on #1129: the answer of the Responses route is that route's answer. The key was accepted on the chat route (it answered the refusal that sent the probe there).
describe('a refusal on the Responses route is no verdict on the key or on the model’s existence', () => {
  const chatRefusal = reply(400, redirect);
  const asked = (answer: ReturnType<typeof reply>, extra = {}) => {
    post.mockReset().mockResolvedValueOnce(chatRefusal).mockResolvedValueOnce(answer);
    return probeChat({ kind: 'openai', apiKey: 'fixture', model: 'sample', withTool: true, ...extra });
  };

  it.each([401, 403])('a %s there is not a rejected key', async status => {
    const answer = await asked(reply(status, 'project not allowed'));
    expect(answer).toMatchObject({ ok: false, reason: 'other', status, viaResponses: true });
    expect((answer as { message: string }).message).not.toContain('didn’t accept');
    expect(post.mock.calls[1][0].url.pathname).toBe('/v1/responses');
  });

  it('a 404 there does not prove the model is gone', async () => {
    expect(await asked(reply(404, 'not found'))).toMatchObject({ ok: false, reason: 'other', status: 404 });
  });

  it.each([
    ['model refused', reply(400, 'The model `sample` does not exist or you do not have access to it.')],
    ['out of credit', reply(402, 'billing')],
  ])('%s there is none of key, credit or gone either', async (_name, answer) => {
    expect((await asked(answer)).ok).toBe(false);
    expect(await asked(answer)).toMatchObject({ reason: 'other' });
    // A refusal of the model itself or of its credit is not a refused tiny request
    expect(await asked(answer)).not.toHaveProperty('badRequest');
  });

  // CodeRabbit on ebfe8171: a refused request there is what a refused tiny request is on the chat route (Add key and Edit key then ask their plain comparison, as they always did)
  it.each([400, 413, 422])('a bad request (%s) there is marked as a refused request, not a verdict on the key, credit or the model', async status => {
    // Still 'other' for every verdict (key, credit, gone, a Brick pick); the mark lets Add key and Edit key ask their plain comparison
    expect(await asked(reply(status, 'invalid'))).toMatchObject({ ok: false, reason: 'other', status, viaResponses: true, badRequest: true });
  });

  it('a busy or failing Responses route keeps its reason (busy, unreachable) and says whose moment it was (Opus on c73c5d86)', async () => {
    expect(await asked(reply(429))).toMatchObject({ ok: false, reason: 'busy', status: 429, viaResponses: true, message: expect.stringContaining('busy') });
    expect(await asked(reply(529))).toMatchObject({ reason: 'busy', status: 529, viaResponses: true });
    expect(await asked(reply(503))).toMatchObject({ reason: 'unreachable', status: 503, viaResponses: true, message: expect.stringContaining('Try again') });
  });

  // CodeRabbit on ebfe8171: a Responses request that never got an answer (timed out, could not connect) is that route's failure too
  it('a Responses request with no answer at all says whose moment it was, and the search goes on to the next model', async () => {
    post.mockReset().mockResolvedValueOnce(chatRefusal).mockResolvedValueOnce({ ok: false, reason: 'timeout' });
    const one = await probeChat({ kind: 'openai', apiKey: 'fixture', model: 'sample', withTool: true });
    expect(one).toMatchObject({ ok: false, reason: 'unreachable', viaResponses: true });
    expect(one).not.toHaveProperty('status');
    post.mockReset().mockResolvedValueOnce(chatRefusal).mockResolvedValueOnce({ ok: false, reason: 'timeout' }).mockResolvedValueOnce(reply(200));
    expect(await firstAnswering({ kind: 'openai', apiKey: 'fixture', withTool: true }, ['first', 'second'], undefined)).toEqual({ ok: true, model: 'second' });
  });

  it('…and a search that finds no model ends on it as unreachable, deciding nothing about the key', async () => {
    post.mockReset().mockImplementation(async (target: { url: URL }) => (target.url.pathname.endsWith('/responses') ? { ok: false, reason: 'timeout' } : chatRefusal));
    expect(await firstAnswering({ kind: 'openai', apiKey: 'fixture', withTool: true }, ['first', 'second'], undefined)).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(post.mock.calls.filter(([target]) => target.url.pathname.endsWith('/responses'))).toHaveLength(2);
  });

  it('the chat route’s own transport failure carries no mark and still ends the search', async () => {
    post.mockReset().mockResolvedValue({ ok: false, reason: 'timeout' });
    const one = await probeChat({ kind: 'openai', apiKey: 'fixture', model: 'sample', withTool: true });
    expect(one).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(one).not.toHaveProperty('viaResponses');
    expect(await firstAnswering({ kind: 'openai', apiKey: 'fixture', withTool: true }, ['first', 'second'], undefined)).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('a search for a replacement model goes on to the next model after a throttled Responses route', async () => {
    post.mockReset()
      .mockResolvedValueOnce(chatRefusal).mockResolvedValueOnce(reply(429))
      .mockResolvedValueOnce(reply(200));
    const found = await firstAnswering({ kind: 'openai', apiKey: 'fixture', withTool: true }, ['first', 'second'], undefined);
    expect(found).toEqual({ ok: true, model: 'second' });
  });

  it.each([[429, 'busy'], [529, 'busy'], [503, 'unreachable']])('a search that finds no model to answer ends on a Responses %s (%s), never on "other"', async (status, reason) => {
    post.mockReset().mockImplementation(async (target: { url: URL }) => (target.url.pathname.endsWith('/responses') ? reply(status) : chatRefusal));
    expect(await firstAnswering({ kind: 'openai', apiKey: 'fixture', withTool: true }, ['first', 'second'], undefined)).toMatchObject({ ok: false, reason });
    // ...and both models were asked: one throttled model stops nothing
    expect(post.mock.calls.filter(([target]) => target.url.pathname.endsWith('/responses'))).toHaveLength(2);
  });

  it('a throttled Responses route after another model’s 403 still ends the search as busy: whether that model would have answered is not known', async () => {
    post.mockReset()
      .mockResolvedValueOnce(reply(403, 'organization not verified'))
      .mockResolvedValueOnce(chatRefusal).mockResolvedValueOnce(reply(429));
    expect(await firstAnswering({ kind: 'openai', apiKey: 'fixture', withTool: true }, ['first', 'second'], undefined)).toMatchObject({ ok: false, reason: 'busy' });
  });

  it('a chat-route busy answer still ends the search at once (the provider is busy for every model)', async () => {
    post.mockReset().mockResolvedValue(reply(429));
    expect(await firstAnswering({ kind: 'openai', apiKey: 'fixture', withTool: true }, ['first', 'second'], undefined)).toMatchObject({ ok: false, reason: 'busy' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('the same answers on the chat route itself are still verdicts', async () => {
    post.mockReset().mockResolvedValueOnce(reply(403, 'no'));
    expect(await probeChat({ kind: 'openai', apiKey: 'fixture', model: 'sample', withTool: true })).toMatchObject({ reason: 'rejected' });
    post.mockReset().mockResolvedValueOnce(reply(404, 'not found'));
    expect(await probeChat({ kind: 'openai', apiKey: 'fixture', model: 'sample', withTool: true })).toMatchObject({ reason: 'gone' });
  });
});
