import { NextRequest } from 'next/server';
import { POST } from '@/app/api/me/ai-keys/route';
import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { editSavedKey } from '@/lib/ai-key-edit';
import { loadModels, probeModels } from '@/lib/ai-key-models';
import { checkPublicHttpsUrl, safeRequest } from '@/lib/ai-key-fetch';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';

/**
 * CodeRabbit on #1129 (ebfe8171), with the REAL probe: a model the chat route sends to /v1/responses ("use function tools on /v1/responses") must not lose the tiny-request
 * fallback Add key and Edit key always had (a tiny diagnostic can be refused though a real reply works), and a Responses request that never got an answer is that route's failure,
 * not the provider's: Add key goes on to the next model, while a plain chat transport failure still ends the search.
 */
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/db', () => {
  const prisma: Record<string, unknown> = {
    botsAiProvider: { count: jest.fn(), create: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    botsAiUsage: { groupBy: jest.fn() },
    bot: { updateMany: jest.fn(), findMany: jest.fn() }, $executeRaw: jest.fn(), aiKeyLend: { findMany: jest.fn() }, $queryRaw: jest.fn(),
  };
  prisma.$transaction = jest.fn((run: (tx: unknown) => unknown) => run(prisma));
  return { prisma };
});
jest.mock('@/lib/encryption', () => ({ encryptApiKey: jest.fn((key: string) => `enc(${key})`), decryptApiKey: jest.fn((value: string) => value.replace('enc:', '')) }));
jest.mock('@/lib/ai-key-lend', () => ({ moveBotsOffKey: jest.fn() }));
jest.mock('@/lib/ai-key-health', () => ({ ...jest.requireActual('@/lib/ai-key-health'), markWorking: jest.fn() }));
jest.mock('@/lib/ai-key-models', () => ({ ...jest.requireActual('@/lib/ai-key-models'), loadModels: jest.fn(), probeModels: jest.fn(), allowKeyAttempt: jest.fn(() => true) }));
jest.mock('@/lib/ai-key-fetch', () => ({ ...jest.requireActual('@/lib/ai-key-fetch'), checkPublicHttpsUrl: jest.fn(), safeRequest: jest.fn() }));

const db = prisma as unknown as { botsAiProvider: Record<'count' | 'create' | 'findFirst' | 'updateMany', jest.Mock>; bot: { findMany: jest.Mock }; aiKeyLend: { findMany: jest.Mock } };
const send = safeRequest as jest.Mock;
const alice = { id: 'maker', uuid: 'uuid-a', email: 'a@example.com', name: 'A', tags: [], isSuperAdmin: false };
const reply = (status: number, message = '') => ({ ok: true, status, body: JSON.stringify({ error: { message } }) });
const redirect = 'Function tools with reasoning_effort are not supported for sample in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to \'none\'.';
const post = (body: unknown) => POST(new NextRequest('http://localhost:3333/api/me/ai-keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));

type Sent = { url: URL };
type Body = { tools?: unknown; model?: string };
// The chat route refuses a request with a tool and says to use /v1/responses; the plain chat request (no tool) and the Responses request are what `plain` and `responses` say
const provider = (plain: (model: string) => unknown, responses: (model: string) => unknown) =>
  send.mockImplementation(async (target: Sent, options: { body: Body }) => {
    const model = options.body.model ?? '';
    if (target.url.pathname.endsWith('/responses')) return responses(model);
    return options.body.tools ? reply(400, redirect) : plain(model);
  });

beforeEach(() => {
  jest.resetAllMocks();
  // resetAllMocks takes the encryption stand-ins' behaviour away too: put it back, so the keys the requests carry are the fixture's
  (encryptApiKey as jest.Mock).mockImplementation((key: string) => `enc(${key})`);
  (decryptApiKey as jest.Mock).mockImplementation((value: string) => value.replace('enc:', ''));
  (getSessionUser as jest.Mock).mockResolvedValue(alice);
  (checkPublicHttpsUrl as jest.Mock).mockImplementation(async (address: string) => ({ url: new URL(address), addresses: ['checked'] }));
  (prisma.$transaction as unknown as jest.Mock).mockImplementation(async (run: (tx: unknown) => Promise<unknown>) => run(prisma));
  const mocks = jest.requireMock('@/lib/ai-key-models') as { allowKeyAttempt: jest.Mock };
  mocks.allowKeyAttempt.mockReturnValue(true);
  db.botsAiProvider.count.mockResolvedValue(0);
  db.botsAiProvider.create.mockResolvedValue({ providerId: 'key-new' });
  db.botsAiProvider.updateMany.mockResolvedValue({ count: 1 });
  db.aiKeyLend.findMany.mockResolvedValue([]);
  db.bot.findMany.mockResolvedValue([]);
});

describe('Add key: a model that refuses the tiny request on its Responses route', () => {
  it('is still accepted when it refuses the plain tiny request too (a reasoning model that wants a bigger cap), as before the redirect', async () => {
    (loadModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-big'], facts: {} });
    provider(() => reply(400, 'max_tokens is too small'), () => reply(400, 'max_output_tokens is too small'));
    const response = await post({ kind: 'openai', apiKey: 'sk-abcdef4f2a' });
    expect(response.status).toBe(201);
    expect(db.botsAiProvider.create.mock.calls[0][0].data.model).toBe('gpt-big');
    // The chat request and the Responses request both carried the key that was typed, and what was saved is its encrypted form
    expect(send.mock.calls.some(([target]) => target.url.pathname.endsWith('/responses'))).toBe(true);
    for (const [, options] of send.mock.calls) expect(options.headers.Authorization).toBe('Bearer sk-abcdef4f2a');
    expect(db.botsAiProvider.create.mock.calls[0][0].data.apiKeyEncrypted).toBe('enc(sk-abcdef4f2a)');
  });

  it('says it cannot call tools, as before, when its plain request answers', async () => {
    (loadModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-big'], facts: {} });
    provider(() => reply(200), () => reply(400, 'invalid'));
    const response = await post({ kind: 'openai', apiKey: 'sk-abcdef4f2a' });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'OpenAI answered, but gpt-big can’t use tools, which Bricks need.' });
    expect(db.botsAiProvider.create).not.toHaveBeenCalled();
  });
});

describe('Add key: a Responses request that got no answer', () => {
  it('goes on to the next model, which answers, and saves it', async () => {
    (loadModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-slow', 'gpt-ok'], facts: {} });
    send.mockImplementation(async (target: Sent, options: { body: Body }) => {
      if (options.body.model === 'gpt-slow') return target.url.pathname.endsWith('/responses') ? { ok: false, reason: 'timeout' } : reply(400, redirect);
      return reply(200);
    });
    const response = await post({ kind: 'openai', apiKey: 'sk-abcdef4f2a' });
    expect(response.status).toBe(201);
    expect(db.botsAiProvider.create.mock.calls[0][0].data.model).toBe('gpt-ok');
  });

  it('a plain chat transport failure still ends the search at the first model', async () => {
    (loadModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-slow', 'gpt-ok'], facts: {} });
    send.mockImplementation(async (_target: Sent, options: { body: Body }) => (options.body.model === 'gpt-slow' ? { ok: false, reason: 'timeout' } : reply(200)));
    const response = await post({ kind: 'openai', apiKey: 'sk-abcdef4f2a' });
    expect(response.status).toBe(400);
    expect(db.botsAiProvider.create).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('Edit key: a model that refuses the tiny request on its Responses route', () => {
  const key = {
    providerId: 'key-2', name: 'My OpenAI', ownerId: 'maker', endpoint: 'https://api.openai.com/v1', apiKeyEncrypted: 'enc:sk-secret', settings: { kind: 'openai' },
    model: 'gpt-old', downSince: null, ifDown: 'universe-ai', healthCheckedAt: null,
  };
  beforeEach(() => {
    db.botsAiProvider.findFirst.mockResolvedValue(key);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-old', 'gpt-big'], facts: {} });
  });

  it('is still saved when it refuses the plain tiny request too, as before the redirect', async () => {
    provider(() => reply(400, 'max_tokens is too small'), () => reply(400, 'max_output_tokens is too small'));
    expect(await editSavedKey('maker', 'key-2', { model: 'gpt-big' })).toMatchObject({ ok: true, model: 'gpt-big' });
    expect(db.botsAiProvider.updateMany).toHaveBeenCalledTimes(1);
    // Every request, the Responses one included, carried the saved key, decrypted
    expect(send.mock.calls.some(([target]) => target.url.pathname.endsWith('/responses'))).toBe(true);
    for (const [, options] of send.mock.calls) expect(options.headers.Authorization).toBe('Bearer sk-secret');
  });

  it('still says it cannot call tools when its plain request answers', async () => {
    provider(() => reply(200), () => reply(400, 'invalid'));
    expect(await editSavedKey('maker', 'key-2', { model: 'gpt-big' })).toEqual({ ok: false, status: 400, message: 'gpt-big can’t use tools, which Bricks need.' });
    expect(db.botsAiProvider.updateMany).not.toHaveBeenCalled();
  });
});
