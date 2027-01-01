import { prisma } from '@/lib/db';
import { addNotice } from '@/lib/notices';
import { keyModels } from '@/lib/ai-key-model-list';
import { moveBotsOffKey } from '@/lib/ai-key-lend';
import { probeChat } from '@/lib/ai-key-models';
import { decryptApiKey } from '@/lib/encryption';
import { moveBotOffGoneModel } from '@/lib/ai-key-model-gone';
import { markModels, tellStillMarked } from '@/lib/ai-key-model-marks';

/** A provider drops the model one bot uses (#575): that bot moves, the key stays Working. */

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
jest.mock('@/lib/ai-key-models', () => ({ ...jest.requireActual('@/lib/ai-key-models'), probeChat: jest.fn() }));
jest.mock('@/lib/encryption', () => ({ decryptApiKey: jest.fn() }));

const raw = (prisma as unknown as { $executeRaw: jest.Mock }).$executeRaw;
const lock = (prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw;
const db = prisma as unknown as { bot: Record<'findUnique' | 'findMany' | 'updateMany', jest.Mock>; aiKeyLend: Record<'findUnique', jest.Mock>; botsAiProvider: Record<'findUnique' | 'updateMany', jest.Mock> };
const list = keyModels as jest.Mock;
const notice = addNotice as jest.Mock;
const chat = probeChat as jest.Mock;

const key = { providerId: 'key-1', name: 'My OpenRouter', ownerId: 'maker', endpoint: 'https://openrouter.ai/api/v1', apiKeyEncrypted: 'enc', settings: { kind: 'openrouter' }, model: 'openai/gpt-5-mini' };
// Each test gets a bot of its own
let botCount = 0;
const gone404 = { ok: false, reason: 'gone', message: 'OpenRouter doesn’t have that model.' };
const base = { id: 'b1', name: 'Guide', aiModel: 'meta-llama/llama-4-maverick', aiProviderRef: 'key-1', room: { world: { universe: { id: 'uni-1', name: 'Sandbox Universe' } } } };
let guide = base;

beforeEach(() => {
  jest.resetAllMocks();
  // A transaction here runs on the same mocks: what it does is asserted on them (the order of the key lock, the move and the clear is checked in a test of its own)
  (prisma.$transaction as unknown as jest.Mock).mockImplementation(async (run: (tx: unknown) => Promise<unknown>) => run(prisma));
  db.bot.findMany.mockResolvedValue([]);
  guide = { ...base, id: `bot-${++botCount}` };
  db.bot.findUnique.mockResolvedValue(guide);
  db.bot.updateMany.mockResolvedValue({ count: 1 });
  db.aiKeyLend.findUnique.mockResolvedValue({ models: null });
  db.botsAiProvider.updateMany.mockResolvedValue({ count: 1 });
  // The key as it is now: the address, secret and kind the answers were asked with
  db.botsAiProvider.findUnique.mockResolvedValue(key);
  (moveBotsOffKey as jest.Mock).mockResolvedValue({ count: 0, universes: [] });
  list.mockResolvedValue({ ok: true, models: ['deepseek/deepseek-v4-flash', 'openai/gpt-5-mini'], facts: {}, listed: true });
  // The bot's model, asked once more, says again it has no such model; every other model answers
  chat.mockResolvedValueOnce(gone404).mockResolvedValue({ ok: true });
  (decryptApiKey as jest.Mock).mockReturnValue('sk-or-v1-abcdef1234');
});

describe('moveBotOffGoneModel', () => {
  it('moves the bot to the first model the provider still lists, and tells its maker', async () => {
    list.mockResolvedValue({ ok: true, models: ['anthropic/claude-haiku-5-5', 'deepseek/deepseek-v4-flash', 'openai/gpt-5-mini'], facts: {}, listed: true });
    expect(await moveBotOffGoneModel(key, 'b1')).toBe(true);
    expect(list).toHaveBeenCalledWith(key, { fresh: true });
    expect(db.bot.updateMany).toHaveBeenCalledWith({ where: { id: guide.id, aiProviderRef: 'key-1', aiModel: 'meta-llama/llama-4-maverick' }, data: { aiModel: 'anthropic/claude-haiku-5-5', aiAssignmentRev: { increment: 1 } } });
    expect(notice.mock.calls[0][0]).toMatchObject({ userId: 'maker', kind: 'ai-key-moved', title: 'Guide now replies with anthropic/claude-haiku-5-5' });
    expect(notice.mock.calls[0][0].body).toBe('OpenRouter no longer has meta-llama/llama-4-maverick, so Guide in Sandbox Universe moved to anthropic/claude-haiku-5-5 on My OpenRouter. Pick another model for it on its Brick page if you like.');
    // The key's check model is still there: the key is not touched
    expect(db.botsAiProvider.updateMany).not.toHaveBeenCalled();
  });

  it('marks the model that is gone as not working, so no other Brick or borrower is offered it, and never moves a Brick onto a marked one', async () => {
    list.mockResolvedValue({ ok: true, models: ['anthropic/claude-haiku-5-5', 'deepseek/deepseek-v4-flash', 'openai/gpt-5-mini'], facts: {}, listed: true });
    const marked = { ...key, settings: { kind: 'openrouter', refusedModels: { 'anthropic/claude-haiku-5-5': '2026-12-25T00:00:00.000Z' } } };
    await moveBotOffGoneModel(marked, guide.id);
    expect(markModels).toHaveBeenCalledWith(marked, { refused: ['meta-llama/llama-4-maverick'] }, { quiet: true });
    expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { aiModel: 'deepseek/deepseek-v4-flash', aiAssignmentRev: { increment: 1 } } }));
  });

  it('keeps the Brick on the key while the others it may use are only marked Not working', async () => {
    const at = '2026-12-25T00:00:00.000Z';
    const marked = { ...key, settings: { kind: 'openrouter', refusedModels: { 'deepseek/deepseek-v4-flash': at, 'openai/gpt-5-mini': at } } };
    expect(await moveBotOffGoneModel(marked, guide.id)).toBe(true);
    expect(db.bot.updateMany).not.toHaveBeenCalled();
    expect(moveBotsOffKey).not.toHaveBeenCalled();
    // The model that is gone is marked, and with no move to tell of it the owner is told of the mark
    expect(markModels).toHaveBeenCalledWith(marked, { refused: ['meta-llama/llama-4-maverick'] }, { quiet: true });
    expect(tellStillMarked).toHaveBeenCalledWith(marked, 'meta-llama/llama-4-maverick', { stuck: true });
  });

  it('moves no bot to Universe AI when the owner chose Stop replying: they rest on the key, and the owner is told of the mark', async () => {
    db.aiKeyLend.findUnique.mockResolvedValue({ models: ['meta-llama/llama-4-maverick'] });
    db.botsAiProvider.findUnique.mockResolvedValue({ ...key, ifDown: 'stop' });
    expect(await moveBotOffGoneModel(key, 'b1')).toBe(true);
    expect(moveBotsOffKey).not.toHaveBeenCalled();
    expect(db.bot.updateMany).not.toHaveBeenCalled();
    expect(markModels).toHaveBeenCalledWith(key, { refused: ['meta-llama/llama-4-maverick'] }, { quiet: true });
    expect(tellStillMarked).toHaveBeenCalledWith(key, 'meta-llama/llama-4-maverick', { stuck: true });
  });

  it.each([
    ['sees onto one that doesn’t', { 'meta-llama/llama-4-maverick': { vision: true } }, true],
    ['never saw', {}, false],
  ])('notes on the key when a move takes a bot off a model that %s', async (_what, modelFacts, noted) => {
    db.botsAiProvider.findUnique.mockResolvedValue({ ...key, supportsVision: null, settings: { kind: 'openrouter', modelFacts } });
    expect(await moveBotOffGoneModel(key, guide.id)).toBe(true);
    const wrote = db.botsAiProvider.updateMany.mock.calls.some(([input]) => (input as { data?: { settings?: { lostSight?: boolean } } }).data?.settings?.lostSight === true);
    expect(wrote).toBe(noted);
  });

  it('keeps to the lend: the first model it allows that the provider still lists', async () => {
    db.aiKeyLend.findUnique.mockResolvedValue({ models: ['meta-llama/llama-4-maverick', 'openai/gpt-5-mini'] });
    await moveBotOffGoneModel(key, 'b1');
    expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { aiModel: 'openai/gpt-5-mini', aiAssignmentRev: { increment: 1 } } }));
  });

  it('checks the model the reply was really asked of: the lend’s first when the bot’s own isn’t allowed there', async () => {
    db.bot.findUnique.mockResolvedValue({ ...guide, aiModel: 'openai/gpt-5-mini' });
    db.aiKeyLend.findUnique.mockResolvedValue({ models: ['x-ai/grok-old', 'deepseek/deepseek-v4-flash'] });
    expect(await moveBotOffGoneModel(key, 'b1')).toBe(true);
    expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { aiModel: 'deepseek/deepseek-v4-flash', aiAssignmentRev: { increment: 1 } } }));
  });

  it('moves the bots there to Universe AI when the lend allows nothing the provider still lists', async () => {
    db.aiKeyLend.findUnique.mockResolvedValue({ models: ['meta-llama/llama-4-maverick'] });
    chat.mockResolvedValue({ ok: false, reason: 'gone', message: 'OpenRouter doesn’t have that model.' });
    expect(await moveBotOffGoneModel(key, 'b1')).toBe(true);
    // The bot's own model was asked once more before anyone left the key
    expect(chat.mock.calls.map((call) => call[0].model)).toEqual(['meta-llama/llama-4-maverick']);
    expect(moveBotsOffKey).toHaveBeenCalledWith('key-1', { universeId: 'uni-1', actor: { id: '', name: 'OpenRouter' }, why: 'models-gone', checked: key, lend: ['meta-llama/llama-4-maverick'] });
    expect(db.bot.updateMany).not.toHaveBeenCalled();
    // The universe is the key owner's own: the universe owner's notice is theirs, so nothing more
    expect(notice).not.toHaveBeenCalled();
  });

  it('pulls nobody off the key when the owner changed the lend while the provider was asked', async () => {
    db.aiKeyLend.findUnique.mockResolvedValueOnce({ models: ['meta-llama/llama-4-maverick'] }).mockResolvedValueOnce({ models: null });
    chat.mockResolvedValue({ ok: false, reason: 'gone', message: 'OpenRouter doesn’t have that model.' });
    expect(await moveBotOffGoneModel(key, 'b1')).toBe(true);
    expect(moveBotsOffKey).not.toHaveBeenCalled();
    expect(db.bot.updateMany).not.toHaveBeenCalled();
  });

  it('tells the key’s owner too when the bots moved in someone else’s universe', async () => {
    db.aiKeyLend.findUnique.mockResolvedValue({ models: ['meta-llama/llama-4-maverick'] });
    (moveBotsOffKey as jest.Mock).mockResolvedValue({ count: 1, universes: [{ id: 'uni-1', name: 'Sandbox Universe', ownerId: 'someone', botNames: ['Guide'], botIds: ['bot-guide'] }] });
    chat.mockResolvedValue({ ok: false, reason: 'gone', message: 'OpenRouter doesn’t have that model.' });
    expect(await moveBotOffGoneModel(key, guide.id)).toBe(true);
    expect(notice.mock.calls[0][0]).toMatchObject({ userId: 'maker', kind: 'ai-key-moved', title: 'Guide moved to Universe AI', href: '/admin/you/ai-keys' });
    expect(notice.mock.calls[0][0].body).toBe('OpenRouter no longer has any of the models My OpenRouter may use in Sandbox Universe, so Guide now replies on Universe AI.');
    // A notice naming one bot carries that bot's id, so saving the bot on something else can hide it
    expect(notice.mock.calls[0][0].dedupeKey).toMatch(/^models-gone:key-1:uni-1:bot-guide:/);
  });

  it('gives the key a new check model when the one that went was it', async () => {
    db.bot.findUnique.mockResolvedValue({ ...guide, aiModel: null });
    list.mockResolvedValue({ ok: true, models: ['deepseek/deepseek-v4-flash', 'qwen/qwen3-235b'], facts: {}, listed: true });
    // Two Bricks follow the key's check model (no model of their own): their runs on the old one go in the same step, and their choice has a new number
    db.bot.findMany.mockResolvedValue([{ id: 'follower-1' }, { id: 'follower-2' }]);
    await moveBotOffGoneModel(key, 'b1');
    expect(db.botsAiProvider.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ providerId: 'key-1', ownerId: { not: null }, model: 'openai/gpt-5-mini', endpoint: 'https://openrouter.ai/api/v1', apiKeyEncrypted: 'enc', settings: { path: ['kind'], equals: 'openrouter' } }),
      // The one that went looks at pictures and its replacement doesn't, which is remembered (`lostSight`)
      data: { model: 'deepseek/deepseek-v4-flash', settings: { kind: 'openrouter', lostSight: true }, supportsVision: null },
    });
    expect(db.bot.findMany).toHaveBeenCalledWith({ where: { aiProviderRef: 'key-1', roomId: null, aiModel: null, deletedAt: null, ownerId: 'maker' }, select: { id: true, aiAssignmentRev: true } });
    expect(db.bot.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['follower-1', 'follower-2'] } }, data: { aiAssignmentRev: { increment: 1 } } });
    const cleared = raw.mock.calls.find((call) => call[0].join('?').includes('"provider_id" = ?'));
    expect(cleared?.slice(1)).toEqual([['follower-1', 'follower-2', 'run:follower-1', 'run:follower-2'], 'key-1', ['follower-1', 'follower-2']]);
    expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { aiModel: 'deepseek/deepseek-v4-flash', aiAssignmentRev: { increment: 1 } } }));
  });

  it('prefers the provider’s suggested model when it lists it (DeepSeek)', async () => {
    const deepseek = { ...key, settings: { kind: 'deepseek' }, model: 'deepseek-v4-flash' };
    db.bot.findUnique.mockResolvedValue({ ...guide, aiModel: 'deepseek-v3' });
    db.botsAiProvider.findUnique.mockResolvedValue(deepseek);
    list.mockResolvedValue({ ok: true, models: ['deepseek-chat', 'deepseek-v4-flash'], facts: {}, listed: true });
    await moveBotOffGoneModel(deepseek, 'b1');
    expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { aiModel: 'deepseek-v4-flash', aiAssignmentRev: { increment: 1 } } }));
  });

  it('can’t decide, and leaves it to the usual count, when the list fails or the provider has none', async () => {
    chat.mockResolvedValue(gone404);
    list.mockResolvedValueOnce({ ok: false, message: 'down' });
    expect(await moveBotOffGoneModel(key, 'b1')).toBe(false);
    list.mockResolvedValueOnce({ ok: true, models: ['openai/gpt-5-mini'], facts: {}, listed: false });
    expect(await moveBotOffGoneModel(key, 'b1')).toBe(false);
    expect(db.bot.updateMany).not.toHaveBeenCalled();
  });

  it('gives the key another check model when its own, still listed, won’t answer, and moves the bot off it', async () => {
    db.bot.findUnique.mockResolvedValue({ ...guide, aiModel: null });
    list.mockResolvedValue({ ok: true, models: ['openai/gpt-5-mini', 'qwen/qwen3-235b'], facts: {}, listed: true });
    expect(await moveBotOffGoneModel(key, guide.id)).toBe(true);
    // The failing model is asked once more, never again after that
    expect(chat.mock.calls.filter((call) => call[0].model === 'openai/gpt-5-mini')).toHaveLength(1);
    expect(db.botsAiProvider.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ model: 'qwen/qwen3-235b' }) }));
    expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { aiModel: 'qwen/qwen3-235b', aiAssignmentRev: { increment: 1 } } }));
  });

  it('never moves a bot while the provider is busy, and decides again on the next report', async () => {
    list.mockResolvedValue({ ok: true, models: ['anthropic/claude-haiku-5-5', 'openai/gpt-5-mini'], facts: {}, listed: true });
    chat.mockResolvedValue({ ok: false, reason: 'busy', message: 'OpenRouter is busy right now.' });
    expect(await moveBotOffGoneModel(key, guide.id)).toBe(true);
    expect(db.bot.updateMany).not.toHaveBeenCalled();
    list.mockClear();
    chat.mockResolvedValueOnce(gone404).mockResolvedValue({ ok: true });
    expect(await moveBotOffGoneModel(key, guide.id)).toBe(true);
    expect(list).toHaveBeenCalled();
    expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { aiModel: 'anthropic/claude-haiku-5-5', aiAssignmentRev: { increment: 1 } } }));
  });

  it('leaves it to the key’s own rules when the provider refuses the key while other models are asked', async () => {
    list.mockResolvedValue({ ok: true, models: ['anthropic/claude-haiku-5-5', 'openai/gpt-5-mini'], facts: {}, listed: true });
    chat.mockResolvedValue({ ok: false, reason: 'rejected', message: 'OpenRouter didn’t accept this key.' });
    expect(await moveBotOffGoneModel(key, guide.id)).toBe('rejected');
    expect(db.bot.updateMany).not.toHaveBeenCalled();
    expect(moveBotsOffKey).not.toHaveBeenCalled();
  });

  it('moves a bot off its own model when the provider still lists it but won’t answer with it, keeping the key Working', async () => {
    list.mockResolvedValue({ ok: true, models: ['meta-llama/llama-4-maverick', 'openai/gpt-5-mini'], facts: {}, listed: true });
    expect(await moveBotOffGoneModel(key, guide.id)).toBe(true);
    expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { aiModel: 'openai/gpt-5-mini', aiAssignmentRev: { increment: 1 } } }));
    expect(chat.mock.calls.map((call) => call[0].model)).toEqual(['meta-llama/llama-4-maverick', 'openai/gpt-5-mini']);
    expect(notice.mock.calls[0][0].body).toBe('OpenRouter doesn’t answer with meta-llama/llama-4-maverick, so Guide in Sandbox Universe moved to openai/gpt-5-mini on My OpenRouter. Pick another model for it on its Brick page if you like.');
  });

  it('moves nothing on a late report for a bot it just moved: its new model answers when asked, and a real 404 later moves it again', async () => {
    db.bot.findUnique.mockResolvedValue({ ...guide, id: 'b7' });
    expect(await moveBotOffGoneModel(key, 'b7')).toBe(true);
    db.bot.updateMany.mockClear();
    list.mockClear();
    // The bot is on its new model now; a reply already on its way reports the old one, and the new one answers
    db.bot.findUnique.mockResolvedValue({ ...guide, id: 'b7', aiModel: 'deepseek/deepseek-v4-flash' });
    expect(await moveBotOffGoneModel(key, 'b7')).toBe('count');
    expect(chat.mock.calls.at(-1)?.[0].model).toBe('deepseek/deepseek-v4-flash');
    expect(list).not.toHaveBeenCalled();
    expect(db.bot.updateMany).not.toHaveBeenCalled();
    // Later the provider says it has no such model either: the bot moves off that one too
    chat.mockResolvedValueOnce(gone404);
    expect(await moveBotOffGoneModel(key, 'b7')).toBe(true);
    expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { aiModel: 'openai/gpt-5-mini', aiAssignmentRev: { increment: 1 } } }));
  });
  it('skips a listed model that doesn’t chat (an embedding model), for the bot and the check model alike, asking each once', async () => {
    db.bot.findUnique.mockResolvedValue({ ...guide, aiModel: null });
    list.mockResolvedValue({ ok: true, models: ['all-minilm', 'qwen/qwen3-235b'], facts: {}, listed: true });
    chat.mockImplementation(async ({ model }: { model: string }) => (model === 'all-minilm' ? { ok: false, reason: 'other', message: 'not a chat model' } : { ok: true }));
    await moveBotOffGoneModel(key, 'b1');
    expect(db.botsAiProvider.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ model: 'qwen/qwen3-235b' }) }));
    expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { aiModel: 'qwen/qwen3-235b', aiAssignmentRev: { increment: 1 } } }));
    expect(chat.mock.calls.map((call) => call[0].model)).toEqual(['openai/gpt-5-mini', 'all-minilm', 'qwen/qwen3-235b']);
    expect(chat).toHaveBeenCalledWith(expect.objectContaining({ kind: 'openrouter', address: 'https://openrouter.ai/api/v1', apiKey: 'sk-or-v1-abcdef1234' }));
  });

  it('moves nobody when the provider doesn’t answer the tiny reply at all, asking only one other model', async () => {
    list.mockResolvedValue({ ok: true, models: ['deepseek/deepseek-v4-flash', 'openai/gpt-5-mini', 'qwen/qwen3-235b'], facts: {}, listed: true });
    chat.mockResolvedValue({ ok: false, reason: 'unreachable', message: 'OpenRouter didn’t answer.' });
    expect(await moveBotOffGoneModel(key, 'b1')).toBe(true);
    expect(chat).toHaveBeenCalledTimes(2);
    expect(db.bot.updateMany).not.toHaveBeenCalled();
  });

  it('moves the bots there to Universe AI when none of the other allowed models answers either, so bots never cycle', async () => {
    db.bot.findUnique.mockResolvedValue({ ...guide, id: 'b7' });
    list.mockResolvedValue({ ok: true, models: ['meta-llama/llama-4-maverick', 'openai/gpt-5-mini'], facts: {}, listed: true });
    chat.mockResolvedValue({ ok: false, reason: 'gone', message: 'OpenRouter doesn’t have that model.' });
    expect(await moveBotOffGoneModel(key, 'b7')).toBe(true);
    expect(moveBotsOffKey).toHaveBeenCalledWith('key-1', { universeId: 'uni-1', actor: { id: '', name: 'OpenRouter' }, why: 'models-gone', checked: key, lend: null });
    expect(db.bot.updateMany).not.toHaveBeenCalled();
  });

  it('moves nobody off the key when one other allowed model failed for another reason than gone', async () => {
    list.mockResolvedValue({ ok: true, models: ['meta-llama/llama-4-maverick', 'm-1', 'm-2'], facts: {}, listed: true });
    chat.mockReset()
      .mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'OpenRouter doesn’t have that model.' })
      .mockResolvedValueOnce({ ok: false, reason: 'other', message: 'Request timed out.' })
      .mockResolvedValue({ ok: false, reason: 'gone', message: 'OpenRouter doesn’t have that model.' });
    expect(await moveBotOffGoneModel(key, guide.id)).toBe(false);
    expect(moveBotsOffKey).not.toHaveBeenCalled();
    expect(db.bot.updateMany).not.toHaveBeenCalled();
  });

  it('leaves it to the key’s own rules when not every allowed model could be asked', async () => {
    db.bot.findUnique.mockResolvedValue({ ...guide, id: 'b8' });
    list.mockResolvedValue({ ok: true, models: ['meta-llama/llama-4-maverick', 'm-1', 'm-2', 'm-3', 'm-4', 'm-5'], facts: {}, listed: true });
    chat.mockResolvedValue({ ok: false, reason: 'gone', message: 'OpenRouter doesn’t have that model.' });
    expect(await moveBotOffGoneModel(key, 'b8')).toBe(false);
    expect(moveBotsOffKey).not.toHaveBeenCalled();
    expect(db.bot.updateMany).not.toHaveBeenCalled();
  });

  it('moves nobody when the lend’s only model answers when asked again, or no clear answer comes', async () => {
    db.bot.findUnique.mockResolvedValue({ ...guide, id: 'b4' });
    db.aiKeyLend.findUnique.mockResolvedValue({ models: ['meta-llama/llama-4-maverick'] });
    list.mockResolvedValue({ ok: true, models: ['meta-llama/llama-4-maverick', 'openai/gpt-5-mini'], facts: {}, listed: true });
    chat.mockReset().mockResolvedValue({ ok: true });
    expect(await moveBotOffGoneModel(key, 'b4')).toBe('count');
    chat.mockResolvedValue({ ok: false, reason: 'busy', message: 'OpenRouter is busy right now.' });
    expect(await moveBotOffGoneModel(key, 'b4')).toBe(true);
    // Any other error (a timeout, a conflict) says nothing sure about the model either
    chat.mockResolvedValue({ ok: false, reason: 'other', message: 'Request timed out.' });
    expect(await moveBotOffGoneModel(key, 'b4')).toBe(true);
    expect(list).not.toHaveBeenCalled();
    expect(moveBotsOffKey).not.toHaveBeenCalled();
    expect(db.bot.updateMany).not.toHaveBeenCalled();
  });

  it('moves the bots there to Universe AI when the lend’s only model is listed but the provider says it hasn’t it, the key staying Working', async () => {
    db.bot.findUnique.mockResolvedValue({ ...guide, id: 'b9' });
    db.aiKeyLend.findUnique.mockResolvedValue({ models: ['meta-llama/llama-4-maverick'] });
    list.mockResolvedValue({ ok: true, models: ['meta-llama/llama-4-maverick', 'openai/gpt-5-mini'], facts: {}, listed: true });
    chat.mockResolvedValue({ ok: false, reason: 'gone', message: 'OpenRouter doesn’t have that model.' });
    expect(await moveBotOffGoneModel(key, 'b9')).toBe(true);
    expect(moveBotsOffKey).toHaveBeenCalledWith('key-1', { universeId: 'uni-1', actor: { id: '', name: 'OpenRouter' }, why: 'models-gone', checked: key, lend: ['meta-llama/llama-4-maverick'] });
  });

  it('leaves it to the key’s own rules when the key is refused as the bot’s model is asked again', async () => {
    db.aiKeyLend.findUnique.mockResolvedValue({ models: ['meta-llama/llama-4-maverick'] });
    chat.mockReset().mockResolvedValue({ ok: false, reason: 'rejected', message: 'OpenRouter didn’t accept this key.' });
    expect(await moveBotOffGoneModel(key, guide.id)).toBe('rejected');
    chat.mockResolvedValue({ ok: false, reason: 'credit', message: 'OpenRouter says this key is out of credit.' });
    expect(await moveBotOffGoneModel(key, guide.id)).toBe('credit');
    expect(moveBotsOffKey).not.toHaveBeenCalled();
  });

  it('takes a 404 on a model the provider says calls no tools as real, without asking, and moves the bot to one that does', async () => {
    const toolless = { ...key, settings: { kind: 'openrouter', modelFacts: { 'meta-llama/llama-4-maverick': { tools: false } } } };
    list.mockResolvedValue({
      ok: true,
      models: ['meta-llama/llama-4-maverick', 'mistralai/mistral-7b', 'openai/gpt-5-mini'],
      facts: { 'meta-llama/llama-4-maverick': { tools: false }, 'mistralai/mistral-7b': { tools: false }, 'openai/gpt-5-mini': { tools: true } },
      listed: true,
    });
    chat.mockReset().mockResolvedValue({ ok: true });
    expect(await moveBotOffGoneModel(toolless, guide.id)).toBe(true);
    expect(chat.mock.calls.map((call) => call[0].model)).toEqual(['openai/gpt-5-mini']);
    expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { aiModel: 'openai/gpt-5-mini', aiAssignmentRev: { increment: 1 } } }));
  });

  it('asks the provider once for replies in flight at once that report the same 404', async () => {
    list.mockResolvedValue({ ok: true, models: ['anthropic/claude-haiku-5-5', 'openai/gpt-5-mini'], facts: {}, listed: true });
    const answers = await Promise.all([moveBotOffGoneModel(key, guide.id), moveBotOffGoneModel(key, guide.id), moveBotOffGoneModel(key, guide.id)]);
    expect(answers).toEqual([true, true, true]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(db.bot.updateMany).toHaveBeenCalledTimes(1);
  });

  it('asks every model with one tool, as a bot asks, so a model that chats but won’t take tools isn’t taken as answering', async () => {
    list.mockResolvedValue({ ok: true, models: ['anthropic/claude-haiku-5-5', 'openai/gpt-5-mini'], facts: {}, listed: true });
    expect(await moveBotOffGoneModel(key, guide.id)).toBe(true);
    expect(chat.mock.calls.length).toBeGreaterThan(1);
    for (const [asked] of chat.mock.calls) expect(asked.withTool).toBe(true);
  });

  it('never moves a bot to a model that refuses the call with a tool in it, since its replies always offer one', async () => {
    list.mockResolvedValue({ ok: true, models: ['anthropic/claude-haiku-5-5', 'openai/gpt-5-mini'], facts: {}, listed: true });
    chat.mockReset()
      .mockResolvedValueOnce(gone404)
      .mockResolvedValue({ ok: false, reason: 'request', message: 'Tools are not supported for this model.' });
    expect(await moveBotOffGoneModel(key, guide.id)).toBe(false);
    expect(db.bot.updateMany).not.toHaveBeenCalled();
    expect(moveBotsOffKey).not.toHaveBeenCalled();
  });

  it('shares what each model answered between bots on the key reporting at once, so no model is asked twice', async () => {
    list.mockResolvedValue({ ok: true, models: ['anthropic/claude-haiku-5-5', 'openai/gpt-5-mini'], facts: {}, listed: true });
    db.bot.findUnique.mockImplementation(({ where }: { where: { id: string } }) => Promise.resolve({ ...guide, id: where.id }));
    const both = await Promise.all([moveBotOffGoneModel(key, `${guide.id}-a`), moveBotOffGoneModel(key, `${guide.id}-b`)]);
    expect(both).toEqual([true, true]);
    // The bot's model once, and the model both move to once
    expect(chat.mock.calls.map((call) => call[0].model)).toEqual(['meta-llama/llama-4-maverick', 'anthropic/claude-haiku-5-5']);
    expect(db.bot.updateMany).toHaveBeenCalledTimes(2);
  });

  it('keeps the check model and the bot where they are when no listed model answers while the provider is busy', async () => {
    db.bot.findUnique.mockResolvedValue({ ...guide, aiModel: null });
    list.mockResolvedValue({ ok: true, models: ['deepseek/deepseek-v4-flash', 'qwen/qwen3-235b'], facts: {}, listed: true });
    chat.mockResolvedValue({ ok: false, reason: 'busy', message: 'OpenRouter is busy right now.' });
    expect(await moveBotOffGoneModel(key, guide.id)).toBe(true);
    expect(db.botsAiProvider.updateMany).not.toHaveBeenCalled();
    expect(db.bot.updateMany).not.toHaveBeenCalled();
  });

  it('lets a report go from a bot that follows the check model, just after the check model changed: the new one answers', async () => {
    // A bot of its own model moves the check model off a gone one...
    db.bot.findUnique.mockResolvedValue({ ...guide, aiModel: null });
    list.mockResolvedValue({ ok: true, models: ['deepseek/deepseek-v4-flash', 'qwen/qwen3-235b'], facts: {}, listed: true });
    await moveBotOffGoneModel(key, guide.id);
    // ...then another bot on the same key, with no model of its own, reports the old check model a moment later
    list.mockClear();
    db.bot.findUnique.mockResolvedValue({ ...guide, id: 'follower', aiModel: null });
    expect(await moveBotOffGoneModel({ ...key, model: 'deepseek/deepseek-v4-flash' }, 'follower')).toBe('count');
    expect(list).not.toHaveBeenCalled();
  });

  it('keeps settings saved meanwhile, and leaves a model someone else picked meanwhile', async () => {
    db.bot.findUnique.mockResolvedValue({ ...guide, aiModel: null, aiProviderRef: 'key-9' });
    db.botsAiProvider.findUnique.mockResolvedValue({ settings: { kind: 'openrouter', label: 'Work' } });
    // The row is held, and by the save someone else has picked a model: the save matches nothing
    db.botsAiProvider.updateMany.mockImplementation(async ({ data }: { data: { model?: string } }) => ({ count: data.model ? 0 : 1 }));
    list.mockResolvedValue({ ok: true, models: ['deepseek/deepseek-v4-flash', 'qwen/qwen3-235b'], facts: {}, listed: true });
    const other = { ...key, providerId: 'key-9' };
    await moveBotOffGoneModel(other, guide.id);
    expect(db.botsAiProvider.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ settings: { kind: 'openrouter', label: 'Work' } }) }));
  });

  it('lets a report go from a bot that left this key while the reply was on its way, asking nothing', async () => {
    db.bot.findUnique.mockResolvedValue({ ...guide, aiProviderRef: 'universe-ai' });
    expect(await moveBotOffGoneModel(key, 'b1')).toBe(true);
    expect(chat).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(db.bot.updateMany).not.toHaveBeenCalled();
  });
});

/**
 * A Brick (game #1992) stands in no universe and runs only on its owner's own key, with all of that key's models. Its
 * model going is its own matter, as for any bot: the key stays Working for the room bots that share it.
 */
describe('moveBotOffGoneModel, for a Brick', () => {
  let brick: Omit<typeof base, 'room'> & { room: null };

  beforeEach(() => {
    brick = { ...guide, name: 'Brick', room: null };
    db.bot.findUnique.mockResolvedValue(brick);
  });

  it('moves the Brick to the first model the key still has, reading no lend, and tells its owner without naming a universe', async () => {
    expect(await moveBotOffGoneModel(key, brick.id)).toBe(true);
    expect(db.aiKeyLend.findUnique).not.toHaveBeenCalled();
    expect(db.bot.updateMany).toHaveBeenCalledWith({ where: { id: brick.id, aiProviderRef: 'key-1', aiModel: 'meta-llama/llama-4-maverick' }, data: { aiModel: 'deepseek/deepseek-v4-flash', aiAssignmentRev: { increment: 1 } } });
    expect(notice.mock.calls[0][0]).toMatchObject({ userId: 'maker', kind: 'ai-key-moved', title: 'Brick now replies with deepseek/deepseek-v4-flash', href: '/admin/you/ai-keys' });
    expect(notice.mock.calls[0][0].body).toBe('OpenRouter no longer has meta-llama/llama-4-maverick, so Brick moved to deepseek/deepseek-v4-flash on My OpenRouter.');
    // The run of refusals it had on the model it left is gone with it
    expect(raw).toHaveBeenCalledTimes(1);
    expect(raw.mock.calls[0][0].join('?')).toContain('"refused_bricks" - ?::text');
    expect(raw.mock.calls[0].slice(1)).toContain(brick.id);
  });

  it('takes the keys that hold its run, and its own key, before the Brick’s row, and clears the run in the same transaction as the move (CodeRabbit on #1100)', async () => {
    await moveBotOffGoneModel(key, brick.id);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // The key lock names this Brick, the key it runs on, no key a model was checked on (a move off a gone model checks none) and its owner
    expect(lock.mock.calls[0].slice(1)).toEqual([brick.id, 'key-1', '', 'maker']);
    const move = db.bot.updateMany.mock.invocationCallOrder[0];
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(move);
    expect(raw.mock.invocationCallOrder[0]).toBeGreaterThan(move);
  });

  it('a cleanup of its refusals that fails leaves the old choice: nothing is told, and the next report decides again', async () => {
    raw.mockRejectedValueOnce(new Error('db down'));
    // The transaction ended with the error (it rolls back the move on a real database), so the Brick is still on the old model
    await expect(moveBotOffGoneModel(key, brick.id)).rejects.toThrow('db down');
    expect(notice).not.toHaveBeenCalled();
  });

  it('counts the failure like any other when its model answers once asked again, so one 404 never marks the key Down', async () => {
    chat.mockReset().mockResolvedValue({ ok: true });
    expect(await moveBotOffGoneModel(key, brick.id)).toBe('count');
    expect(db.bot.updateMany).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
  });

  it('leaves a Brick alone whose owner picked another model while the provider was asked: nothing moves and nobody is told', async () => {
    chat.mockReset().mockResolvedValue(gone404);
    db.bot.updateMany.mockResolvedValue({ count: 0 });
    expect(await moveBotOffGoneModel(key, brick.id)).toBe(true);
    expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ aiModel: brick.aiModel }) }));
    expect(notice).not.toHaveBeenCalled();
  });

  it('leaves the Brick on the key when no other model answers and its owner chose Stop replying', async () => {
    db.botsAiProvider.findUnique.mockResolvedValue({ ...key, ifDown: 'stop' });
    chat.mockResolvedValue(gone404);
    expect(await moveBotOffGoneModel(key, guide.id)).toBe(true);
    expect(db.bot.updateMany).not.toHaveBeenCalled();
    expect(moveBotsOffKey).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
    expect(tellStillMarked).toHaveBeenCalledWith(key, 'meta-llama/llama-4-maverick', { stuck: true });
  });

  it('leaves the Brick on the key when Stop replying is picked just as it would move', async () => {
    db.botsAiProvider.findUnique.mockResolvedValue({ ...key, ifDown: 'universe-ai' });
    // The read before the move still says Universe AI; the one with the key's row held says stop
    (prisma.$transaction as unknown as jest.Mock).mockImplementation(async (run: (tx: unknown) => Promise<unknown>) => {
      db.botsAiProvider.findUnique.mockResolvedValue({ ...key, ifDown: 'stop' });
      return run(prisma);
    });
    chat.mockResolvedValue(gone404);
    expect(await moveBotOffGoneModel(key, guide.id)).toBe(true);
    expect(db.bot.updateMany).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
  });

  it('marks a model that calls no tools when Stop replying is picked just as the Brick would move', async () => {
    const noTools = { ...key, settings: { ...key.settings, modelFacts: { 'meta-llama/llama-4-maverick': { tools: false } } } };
    db.botsAiProvider.findUnique.mockResolvedValue({ ...noTools, ifDown: 'universe-ai' });
    (prisma.$transaction as unknown as jest.Mock).mockImplementation(async (run: (tx: unknown) => Promise<unknown>) => {
      db.botsAiProvider.findUnique.mockResolvedValue({ ...noTools, ifDown: 'stop' });
      return run(prisma);
    });
    chat.mockReset().mockResolvedValue(gone404);
    expect(await moveBotOffGoneModel(noTools, brick.id)).toBe(true);
    expect(db.bot.updateMany).not.toHaveBeenCalled();
    expect(markModels).toHaveBeenCalledWith(noTools, { refused: ['meta-llama/llama-4-maverick'] }, { stuck: true });
  });

  it('moves only the Brick to Universe AI when the key has no other model that answers, and tells its owner', async () => {
    chat.mockReset().mockResolvedValue(gone404);
    expect(await moveBotOffGoneModel(key, brick.id)).toBe(true);
    // Nobody else leaves the key: a Brick shares its home with no other bot
    expect(moveBotsOffKey).not.toHaveBeenCalled();
    expect(db.bot.updateMany).toHaveBeenCalledWith({ where: { id: brick.id, aiProviderRef: 'key-1', aiModel: brick.aiModel }, data: { aiProviderRef: 'universe-ai', aiModel: null, aiAssignmentRev: { increment: 1 } } });
    expect(notice.mock.calls[0][0]).toMatchObject({ userId: 'maker', kind: 'ai-key-moved', title: 'Brick moved to Universe AI', href: '/admin/you/ai-keys' });
    expect(notice.mock.calls[0][0].body).toBe('OpenRouter no longer has a model Brick can reply with on My OpenRouter, so Brick now replies on Universe AI.');
    expect(notice.mock.calls[0][0].dedupeKey).toMatch(new RegExp(`^models-gone:key-1:brick:${brick.id}:`));
    // It leaves the key, so its run of refusals on the key goes too
    expect(raw).toHaveBeenCalledTimes(1);
    expect(raw.mock.calls[0].slice(1)).toContain(brick.id);
  });

  describe('a newer choice of the Brick’s (CodeRabbit on #1129: the move is made on the number of choice it began on)', () => {
    it('moves only while the Brick is on the same number of choice the decision read, so a save away and back during the asking leaves the newer choice alone', async () => {
      db.bot.findUnique.mockResolvedValue({ ...brick, aiAssignmentRev: 7 });
      // The owner saved the Brick away and back while the replacement was asked: the model and key are the same again, the number is not
      db.bot.updateMany.mockImplementation(async ({ where }: { where: { aiAssignmentRev?: number } }) => ({ count: where.aiAssignmentRev === 9 ? 1 : 0 }));
      expect(await moveBotOffGoneModel(key, brick.id)).toBe(true);
      expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ aiAssignmentRev: 7 }) }));
      expect(notice).not.toHaveBeenCalled();
      expect(raw).not.toHaveBeenCalled();
    });

    it('does the same when the Brick goes to Universe AI', async () => {
      chat.mockReset().mockResolvedValue(gone404);
      db.bot.findUnique.mockResolvedValue({ ...brick, aiAssignmentRev: 7 });
      await moveBotOffGoneModel(key, brick.id);
      expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ aiAssignmentRev: 7 }), data: expect.objectContaining({ aiProviderRef: 'universe-ai' }) }));
    });

    it('decides nothing for a report of an earlier choice: the provider is not asked and nothing moves', async () => {
      db.bot.findUnique.mockResolvedValue({ ...brick, aiAssignmentRev: 8 });
      expect(await moveBotOffGoneModel(key, brick.id, 7)).toBe(true);
      expect(chat).not.toHaveBeenCalled();
      expect(db.bot.updateMany).not.toHaveBeenCalled();
    });

    it('still decides a report of the choice it is on', async () => {
      db.bot.findUnique.mockResolvedValue({ ...brick, aiAssignmentRev: 8 });
      expect(await moveBotOffGoneModel(key, brick.id, 8)).toBe(true);
      expect(db.bot.updateMany).toHaveBeenCalledTimes(1);
    });

    it('does not share one decision between reports of two different choices of the same Brick', async () => {
      db.bot.findUnique.mockResolvedValue({ ...brick, aiAssignmentRev: 8 });
      const [older, newer] = await Promise.all([moveBotOffGoneModel(key, brick.id, 7), moveBotOffGoneModel(key, brick.id, 8)]);
      expect([older, newer]).toEqual([true, true]);
      // the older report was dropped as stale, the newer one decided on its own
      expect(db.bot.updateMany).toHaveBeenCalledTimes(1);
    });
  });

  // CodeRabbit on d5bc1e40 (Major): every answer the move stands on was given to the address, secret and kind the key had when it was read
  describe('the key changed while the provider was asked', () => {
    const edited = [
      ['address', { ...key, endpoint: 'https://elsewhere.example/api/v1' }],
      ['secret', { ...key, apiKeyEncrypted: 'enc-new' }],
      ['kind', { ...key, settings: { kind: 'openai' } }],
    ] as const;

    it.each(edited)('leaves the Brick on its model when the key’s %s changed (a move to another model)', async (_what, now) => {
      db.botsAiProvider.findUnique.mockResolvedValue(now);
      expect(await moveBotOffGoneModel(key, brick.id)).toBe(true);
      expect(db.bot.updateMany).not.toHaveBeenCalled();
      expect(notice).not.toHaveBeenCalled();
      expect(raw).not.toHaveBeenCalled();
    });

    it.each(edited)('leaves the Brick on the key when the key’s %s changed (a move to Universe AI)', async (_what, now) => {
      chat.mockReset().mockResolvedValue(gone404);
      db.botsAiProvider.findUnique.mockResolvedValue(now);
      expect(await moveBotOffGoneModel(key, brick.id)).toBe(true);
      expect(db.bot.updateMany).not.toHaveBeenCalled();
      expect(notice).not.toHaveBeenCalled();
    });

    it('leaves the Brick when the key is gone', async () => {
      db.botsAiProvider.findUnique.mockResolvedValue(null);
      await moveBotOffGoneModel(key, brick.id);
      expect(db.bot.updateMany).not.toHaveBeenCalled();
    });

    it('reads the key under the key lock, before the Brick’s row is touched', async () => {
      const order: string[] = [];
      lock.mockImplementation(async () => { order.push('lock'); });
      db.botsAiProvider.findUnique.mockImplementation(async () => { order.push('read key'); return key; });
      db.bot.updateMany.mockImplementation(async () => { order.push('move'); return { count: 1 }; });
      await moveBotOffGoneModel(key, brick.id);
      // The second read, after the move, is for what the key can still look at
      expect(order.slice(order.indexOf('lock'))).toEqual(['lock', 'read key', 'move', 'read key']);
    });
  });

  // CodeRabbit on d5bc1e40 (Minor): the new default model is the Brick's new model too, so its owner is told, and only when it was this decision's Brick that moved
  describe('a Brick that follows the check model (no model of its own) when the check model is the one that went', () => {
    // The decision reads the Brick once (on `rev`); every read after it is the live row (see `rows`)
    const following = (rev: number) => {
      db.bot.findUnique.mockReset().mockResolvedValueOnce({ ...brick, aiModel: null, aiAssignmentRev: rev });
      return rev;
    };
    // The numbers a real database keeps: the default's replacement raises every follower's, and a move made on the number read before it finds none
    const rows = (current: number, leftTheKey = false) => {
      let number = current;
      const left = leftTheKey;
      db.bot.findMany.mockImplementation(async () => [{ id: brick.id, aiAssignmentRev: number }]);
      // The row as it stands when it is read again before the notice
      db.bot.findUnique.mockImplementation(async () => ({ ...brick, aiModel: null, aiAssignmentRev: number, aiProviderRef: left ? 'universe-ai' : 'key-1' }));
      db.bot.updateMany.mockImplementation(async ({ where, data }: { where: { id: string | { in: string[] }; aiAssignmentRev?: number }; data: unknown }) => {
        if (typeof where.id !== 'string') {
          number += 1;
          return { count: 1 };
        }
        return { count: where.aiAssignmentRev === number && data ? 1 : 0 };
      });
    };

    it('tells the owner, once, that the Brick now replies with the new default, without pinning it', async () => {
      following(5);
      rows(5);
      expect(await moveBotOffGoneModel(key, brick.id)).toBe(true);
      expect(notice).toHaveBeenCalledTimes(1);
      expect(notice.mock.calls[0][0]).toMatchObject({ userId: 'maker', kind: 'ai-key-moved', title: 'Brick now replies with deepseek/deepseek-v4-flash', href: '/admin/you/ai-keys' });
      expect(notice.mock.calls[0][0].body).toBe('OpenRouter doesn’t answer with openai/gpt-5-mini, so Brick moved to deepseek/deepseek-v4-flash on My OpenRouter.');
      // Only the follower bump wrote to the Brick: it was not given a model of its own
      expect(db.bot.updateMany.mock.calls.every(([call]) => typeof call.where.id !== 'string')).toBe(true);
    });

    // CodeRabbit on cd179a92: a revocation moves the Brick off the key between the follower bump and the notice, and the notice would say it replies with the new model
    it('tells nobody when the Brick left the key (the owner revoked it) after the replacement raised its choice number', async () => {
      following(5);
      rows(5, true);
      await moveBotOffGoneModel(key, brick.id);
      expect(notice).not.toHaveBeenCalled();
    });

    it('tells nobody when the Brick got a model of its own after the replacement', async () => {
      following(5);
      rows(5);
      const live = db.bot.findUnique.getMockImplementation()!;
      db.bot.findUnique.mockImplementation(async (...args: unknown[]) => ({ ...(await live(...args)), aiModel: 'anthropic/claude-haiku-5-5' }));
      await moveBotOffGoneModel(key, brick.id);
      expect(notice).not.toHaveBeenCalled();
    });

    it('tells nobody when the Brick’s choice number moved again after the replacement raised it (an edit, a move or a revocation)', async () => {
      following(5);
      rows(5);
      const live = db.bot.findUnique.getMockImplementation()!;
      db.bot.findUnique.mockImplementation(async (...args: unknown[]) => {
        const now = await live(...args);
        return { ...now, aiAssignmentRev: now.aiAssignmentRev + 1 };
      });
      await moveBotOffGoneModel(key, brick.id);
      expect(notice).not.toHaveBeenCalled();
    });

    it('reads the Brick again right before it tells the owner', async () => {
      following(5);
      rows(5);
      await moveBotOffGoneModel(key, brick.id);
      // The decision's read, then the one before the notice (the bump had just made the number 6)
      expect(db.bot.findUnique).toHaveBeenCalledTimes(2);
      expect(notice).toHaveBeenCalledTimes(1);
    });

    it('tells nobody when the owner changed the Brick’s choice while the replacement was found (the move was not the Brick’s)', async () => {
      following(5);
      rows(6);
      await moveBotOffGoneModel(key, brick.id);
      expect(notice).not.toHaveBeenCalled();
    });

    it('is told about once when the default was not replaced (someone else’s stands): the Brick is moved to a model of its own as before', async () => {
      following(5);
      rows(5);
      db.botsAiProvider.updateMany.mockResolvedValue({ count: 0 });
      await moveBotOffGoneModel(key, brick.id);
      expect(notice).toHaveBeenCalledTimes(1);
      expect(db.bot.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { aiModel: 'deepseek/deepseek-v4-flash', aiAssignmentRev: { increment: 1 } } }));
    });
  });

  it('tells nobody when the Brick had already left the key', async () => {
    chat.mockReset().mockResolvedValue(gone404);
    db.bot.updateMany.mockResolvedValue({ count: 0 });
    expect(await moveBotOffGoneModel(key, brick.id)).toBe(true);
    expect(notice).not.toHaveBeenCalled();
  });
});
