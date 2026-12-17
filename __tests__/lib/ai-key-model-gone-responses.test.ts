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
jest.mock('@/lib/ai-key-lend', () => ({ moveBotsOffKey: jest.fn() }));
jest.mock('@/lib/ai-key-model-list', () => ({ ...jest.requireActual('@/lib/ai-key-model-list'), keyModels: jest.fn() }));
jest.mock('@/lib/encryption', () => ({ decryptApiKey: jest.fn() }));
jest.mock('@/lib/ai-key-fetch', () => ({ ...jest.requireActual('@/lib/ai-key-fetch'), checkPublicHttpsUrl: jest.fn(), safeRequest: jest.fn() }));

const db = prisma as unknown as { bot: Record<'findUnique' | 'findMany' | 'updateMany', jest.Mock> };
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
