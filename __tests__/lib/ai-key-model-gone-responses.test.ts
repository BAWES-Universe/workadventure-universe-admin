import { prisma } from '@/lib/db';
import { keyModels } from '@/lib/ai-key-model-list';
import { decryptApiKey } from '@/lib/encryption';
import { checkPublicHttpsUrl, safeRequest } from '@/lib/ai-key-fetch';
import { addNotice } from '@/lib/notices';
import { moveBotOffGoneModel } from '@/lib/ai-key-model-gone';

/**
 * CodeRabbit on #1129: a Brick's missing-model report is decided with the real probe. The probe's second request, to the Responses route (after the chat route's
 * "use /v1/responses" refusal), says what THAT route does; it must never mark the key Down for everyone on it, and never prove the model gone and move the Brick.
 */

// Kept in the key's row by writes of its own, tested against a real database (key-refusals-db.test.ts)
jest.mock('@/lib/ai-key-answered', () => ({ noteAnswered: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: {
    $executeRaw: jest.fn(async () => 1),
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
    bot: { findUnique: jest.fn(), findMany: jest.fn(), updateMany: jest.fn() },
    aiKeyLend: { findUnique: jest.fn() },
    botsAiProvider: { findUnique: jest.fn(), updateMany: jest.fn() },
  },
}));
jest.mock('@/lib/notices', () => ({ addNotice: jest.fn() }));
jest.mock('@/lib/ai-key-model-marks', () => ({ markModels: jest.fn(), tellStillMarked: jest.fn() }));
jest.mock('@/lib/ai-key-lend', () => ({ moveBotsOffKey: jest.fn() }));
jest.mock('@/lib/ai-key-model-list', () => ({ ...jest.requireActual('@/lib/ai-key-model-list'), keyModels: jest.fn() }));
jest.mock('@/lib/encryption', () => ({ decryptApiKey: jest.fn() }));
jest.mock('@/lib/ai-key-fetch', () => ({ ...jest.requireActual('@/lib/ai-key-fetch'), checkPublicHttpsUrl: jest.fn(), safeRequest: jest.fn() }));

const db = prisma as unknown as { bot: Record<'findUnique' | 'findMany' | 'updateMany', jest.Mock>; botsAiProvider: Record<'findUnique' | 'updateMany', jest.Mock> };
const post = safeRequest as jest.Mock;
const reply = (status: number, message = '') => ({ ok: true, status, body: JSON.stringify({ error: { message } }) });
const redirect = 'Function tools with reasoning_effort are not supported for sample in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to \'none\'.';
const key = { providerId: 'key-1', name: 'My OpenAI', ownerId: 'maker', endpoint: 'https://api.openai.com/v1', apiKeyEncrypted: 'enc', settings: { kind: 'openai' }, model: 'gpt-old' };
let count = 0;

beforeEach(() => {
  jest.resetAllMocks();
  (prisma.$transaction as unknown as jest.Mock).mockImplementation(async (run: (tx: unknown) => Promise<unknown>) => run(prisma));
  const brick = { id: `brick-${++count}`, name: 'Brick', aiModel: 'sample', aiProviderRef: 'key-1', aiAssignmentRev: 3, room: null };
  db.bot.findUnique.mockResolvedValue(brick);
  db.bot.findMany.mockResolvedValue([]);
  db.botsAiProvider.findUnique.mockResolvedValue(key);
  db.bot.updateMany.mockResolvedValue({ count: 1 });
  (keyModels as jest.Mock).mockResolvedValue({ ok: true, models: ['sample', 'other'], facts: {}, listed: true });
  (decryptApiKey as jest.Mock).mockReturnValue('fixture');
  (checkPublicHttpsUrl as jest.Mock).mockImplementation(async (address: string) => ({ url: new URL(address), addresses: ['checked'] }));
});


describe('a Responses-only answer after the chat route’s refusal', () => {
  it.each([401, 403])('a %s there does not mark the key Down for everyone on it', async status => {
    post.mockResolvedValueOnce(reply(400, redirect)).mockResolvedValueOnce(reply(status, 'not allowed'));
    const verdict = await moveBotOffGoneModel(key, `brick-${count}`);
    // 'rejected' would be marked Down by the caller; 'count' counts the reply's failure like any other and changes nothing else
    expect(verdict).toBe('count');
    expect(post.mock.calls[1][0].url.pathname).toBe('/v1/responses');
    expect(db.bot.updateMany).not.toHaveBeenCalled();
  });

  it('a 404 there does not move the Brick to Universe AI or to another model', async () => {
    post.mockResolvedValueOnce(reply(400, redirect)).mockResolvedValueOnce(reply(404, 'not found'));
    // The failure still counts like any other (as the chat route's own refusal did before the redirect)
    expect(await moveBotOffGoneModel(key, `brick-${count}`)).toBe('count');
    expect(db.bot.updateMany).not.toHaveBeenCalled();
    expect(addNotice).not.toHaveBeenCalled();
    // nothing beyond the one second look was asked
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('the chat route’s own 404 still moves the Brick (the same decision, the model really answers gone there)', async () => {
    post.mockResolvedValue(reply(404, 'The model `sample` does not exist'));
    expect(await moveBotOffGoneModel(key, `brick-${count}`)).toBe(true);
    expect(db.bot.updateMany).toHaveBeenCalled();
  });
});

describe('a throttled or failing Responses route on the replacement model (Opus on c73c5d86)', () => {
  // The Brick's model is gone (404 on the chat route); the replacement answers the chat route's "use /v1/responses" refusal and then the Responses route fails
  const replacementFails = (status: number) =>
    post.mockImplementation(async (target: { url: URL }, options: { body: { model?: string } }) => {
      if (options.body.model === 'sample') return reply(404, 'The model `sample` does not exist');
      return target.url.pathname.endsWith('/responses') ? reply(status) : reply(400, redirect);
    });

  it.each([429, 529, 503])('a %s there decides nothing: the key stays up, the Brick stays, the next report asks again', async status => {
    replacementFails(status);
    expect(await moveBotOffGoneModel(key, `brick-${count}`)).toBe(true);
    expect(db.bot.updateMany).not.toHaveBeenCalled();
    expect(addNotice).not.toHaveBeenCalled();
  });

  it.each([429, 503])('the Brick’s own model answering a %s on its Responses route is no verdict either: nothing is decided', async status => {
    post.mockImplementation(async (target: { url: URL }) => (target.url.pathname.endsWith('/responses') ? reply(status) : reply(400, redirect)));
    const verdict = await moveBotOffGoneModel(key, `brick-${count}`);
    // not 'rejected' or 'credit' (Down), and not a move
    expect(verdict).toBe(true);
    expect(db.bot.updateMany).not.toHaveBeenCalled();
  });
});

describe('the shared default is never changed on proof from an earlier configuration of the key (CodeRabbit on ebfe8171)', () => {
  // The check model `sample` is gone (404 on the chat route); `other` answers only through the Responses route. Meanwhile the owner edited the key's address (the same check model, validated at the NEW address)
  const current = { endpoint: 'https://edited.example.com/v1', apiKeyEncrypted: 'enc', model: 'sample' };
  const onlyThroughResponses = () =>
    post.mockImplementation(async (target: { url: URL }, options: { body: { model?: string } }) => {
      if (options.body.model === 'sample') return reply(404, 'The model `sample` does not exist');
      return target.url.pathname.endsWith('/responses') ? reply(200) : reply(400, redirect);
    });
  const row = { providerId: 'key-1', name: 'My OpenAI', ownerId: 'maker', endpoint: 'https://api.openai.com/v1', apiKeyEncrypted: 'enc', settings: { kind: 'openai' }, model: 'sample' };
  const provider = prisma.botsAiProvider as unknown as Record<'findUnique' | 'updateMany', jest.Mock>;

  beforeEach(() => {
    // The row as the database has it now: a write goes through only where the filter matches it
    provider.findUnique.mockResolvedValue({ settings: { kind: 'openai' } });
    provider.updateMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => ({
      count: where.endpoint === current.endpoint && where.apiKeyEncrypted === current.apiKeyEncrypted && where.model === current.model ? 1 : 0,
    }));
    db.bot.findUnique.mockResolvedValue({ id: `brick-${count}`, name: 'Brick', aiModel: null, aiProviderRef: 'key-1', aiAssignmentRev: 3, room: null });
  });

  it('writes nothing, and takes nobody off their runs, when the address changed after the probe', async () => {
    onlyThroughResponses();
    await moveBotOffGoneModel(row, `brick-${count}`);
    const write = provider.updateMany.mock.calls[0][0];
    // The write names the configuration its probe used
    expect(write.where).toMatchObject({ providerId: 'key-1', model: 'sample', endpoint: 'https://api.openai.com/v1', apiKeyEncrypted: 'enc', settings: { path: ['kind'], equals: 'openai' } });
    // …so it did not match the edited key: no followers were looked up, no run was taken out
    expect(db.bot.findMany).not.toHaveBeenCalled();
  });

  it('writes when the key is as it was probed', async () => {
    onlyThroughResponses();
    provider.updateMany.mockResolvedValue({ count: 1 });
    await moveBotOffGoneModel(row, `brick-${count}`);
    expect(provider.updateMany.mock.calls.some(([args]) => args.data.model === 'other')).toBe(true);
    expect(db.bot.findMany).toHaveBeenCalled();
  });

  it('reports on a key edited meanwhile do not share what the provider answered at the old address', async () => {
    post.mockImplementation(async () => reply(404, 'The model `sample` does not exist'));
    db.bot.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({ id: where.id, name: 'Brick', aiModel: 'sample', aiProviderRef: 'key-1', aiAssignmentRev: 3, room: null }));
    const asks = () => post.mock.calls.filter(([, options]) => (options as { body: { model?: string } }).body.model === 'sample').length;
    await Promise.all([moveBotOffGoneModel(row, 'brick-a'), moveBotOffGoneModel(row, 'brick-b')]);
    const together = asks();
    post.mockClear();
    await Promise.all([moveBotOffGoneModel(row, 'brick-c'), moveBotOffGoneModel({ ...row, endpoint: 'https://edited.example.com/v1' }, 'brick-d')]);
    // Two reports on one configuration share one answer; a report on an edited configuration asks for its own
    expect(asks()).toBeGreaterThan(together);
  });
});
