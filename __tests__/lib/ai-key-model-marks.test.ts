import { prisma } from '@/lib/db';
import { addNotice, clearNotices } from '@/lib/notices';
import { probeChat } from '@/lib/ai-key-models';
import { askRefusedModelsIfDue, askRefusedModelsNow, askSentModelIfDue, markModels, modelNoticePrefix } from '@/lib/ai-key-model-marks';
import { isRefusedModel, noModelWorks, servedModel } from '@/lib/ai-key-model-list';

/** Health is kept for each model of a key: a refused one is never served or offered on the strength of another. */

jest.mock('@/lib/db', () => ({ prisma: { botsAiProvider: { findUnique: jest.fn(), updateMany: jest.fn() }, bot: { findMany: jest.fn() }, aiKeyLend: { findMany: jest.fn() }, $transaction: jest.fn() } }));
jest.mock('@/lib/notices', () => ({ addNotice: jest.fn(), clearNotices: jest.fn() }));
jest.mock('@/lib/ai-key-models', () => ({ ...jest.requireActual('@/lib/ai-key-models'), probeChat: jest.fn() }));
jest.mock('@/lib/encryption', () => ({ decryptApiKey: jest.fn((value: string) => value.replace('enc:', '')) }));

const db = prisma.botsAiProvider as unknown as Record<'findUnique' | 'updateMany', jest.Mock>;
const chat = probeChat as jest.Mock;
const notice = addNotice as jest.Mock;

const key = { providerId: 'key-1', name: 'My OpenAI', ownerId: 'owner', endpoint: 'https://api.openai.com/v1', apiKeyEncrypted: 'enc:sk', settings: { kind: 'openai' } as Record<string, unknown> };
/** The row's settings as the writes leave them, so one change is read by the next */
let stored: Record<string, unknown> = {};

beforeEach(() => {
  jest.clearAllMocks();
  stored = { kind: 'openai', label: 'mine' };
  (prisma.$transaction as jest.Mock).mockImplementation(async (work: (tx: unknown) => unknown) => work(prisma));
  db.findUnique.mockImplementation(async () => ({ settings: stored }));
  db.updateMany.mockImplementation(async ({ data }: { data: { settings?: Record<string, unknown> } }) => {
    if (data.settings) stored = data.settings;
    return { count: 1 };
  });
  (prisma.bot.findMany as jest.Mock).mockResolvedValue([{ aiModel: 'gpt-a' }]);
  (prisma.aiKeyLend.findMany as jest.Mock).mockResolvedValue([{ models: ['gpt-b'] }]);
});

const marked = () => Object.keys((stored.refusedModels as Record<string, string> | undefined) ?? {});

describe('markModels', () => {
  it('keeps the refused model beside the other settings, tells the owner once, and clears both when it answers', async () => {
    await markModels(key, { refused: ['gpt-a'] });
    expect(marked()).toEqual(['gpt-a']);
    expect(stored.label).toBe('mine');
    expect(notice.mock.calls[0][0]).toMatchObject({ userId: 'owner', title: 'gpt-a isn’t working on My OpenAI', badge: 'Not working' });
    await markModels(key, { refused: ['gpt-a'] });
    expect(notice).toHaveBeenCalledTimes(1);
    await markModels(key, { answered: ['gpt-a'] });
    expect(stored).toEqual({ kind: 'openai', label: 'mine' });
    expect(clearNotices).toHaveBeenCalledWith('owner', 'ai-key-down', modelNoticePrefix('key-1', 'gpt-a'));
  });

  const after = 'Universe keeps trying, and Bricks set to it go back once it answers.';
  it.each([
    ['universe-ai', [], `You don’t have to do anything. OpenAI isn’t answering with this model on your key, so Bricks that use it reply with another model on this key for now. If none can, they use Universe AI. ${after}`],
    ['stop', [], `You don’t have to do anything. OpenAI isn’t answering with this model on your key, so Bricks that use it reply with another model on this key for now. If none can, they stop replying until one works again. ${after}`],
    ['universe-ai', ['gpt-a'], `Add credit or raise your limit at OpenAI to fix this: it says there isn’t enough for this model on your key. Until then, Bricks that use it reply with another model on this key. If none can, they use Universe AI. ${after}`],
    ['stop', ['gpt-a'], `Add credit or raise your limit at OpenAI to fix this: it says there isn’t enough for this model on your key. Until then, Bricks that use it reply with another model on this key. If none can, they stop replying until one works again. ${after}`],
  ])('says whether there is anything to do and what Bricks do meanwhile (%s, unpaid %j)', async (ifDown, unpaid, body) => {
    // The Brick still has a model that works (the check model), so these are the words for Bricks that go on replying
    db.findUnique.mockImplementation(async () => ({ settings: stored, model: 'gpt-b', ifDown }));
    await markModels(key, { refused: ['gpt-a'], unpaid });
    expect(notice.mock.calls[0][0].body).toBe(body);
  });

  it('writes only on the key as it was read, and tells nobody when it was edited since', async () => {
    db.updateMany.mockResolvedValue({ count: 0 });
    await markModels(key, { refused: ['gpt-a'] });
    expect(db.updateMany.mock.calls[0][0].where).toMatchObject({ providerId: 'key-1', endpoint: key.endpoint, apiKeyEncrypted: 'enc:sk' });
    expect(notice).not.toHaveBeenCalled();
  });
});

describe('the model that answered in a marked check model’s place', () => {
  const at = '2026-12-26T00:00:00.000Z';
  const settings = (marks: Record<string, string>, standIn?: string) => ({ kind: 'openai', refusedModels: marks, ...(standIn ? { standIn } : {}) });
  const on = (marks: Record<string, string>, standIn?: string) => ({ model: 'gpt-a', settings: settings(marks, standIn) });

  it('is kept with the mark', async () => {
    await markModels(key, { refused: ['gpt-a'], standIn: 'gpt-c' });
    expect(stored.standIn).toBe('gpt-c');
  });

  it('serves a Brick with no lend while the check model is marked, and only then', () => {
    expect(servedModel({ aiModel: null }, on({ 'gpt-a': at }, 'gpt-c'), null)).toBe('gpt-c');
    expect(noModelWorks({ aiModel: null }, on({ 'gpt-a': at }, 'gpt-c'), null)).toBe(false);
    // The check model working comes first, and a lend keeps to its own list
    expect(servedModel({ aiModel: 'gpt-b' }, on({ 'gpt-b': at }, 'gpt-c'), null)).toBe('gpt-a');
    expect(noModelWorks({ aiModel: null }, on({ 'gpt-a': at }, 'gpt-c'), ['gpt-a'])).toBe(true);
    // Marked itself, it is served to nobody
    expect(noModelWorks({ aiModel: null }, on({ 'gpt-a': at, 'gpt-c': at }, 'gpt-c'), null)).toBe(true);
  });
});

describe('asking a refused model again', () => {
  const at = new Date('2026-12-25T10:00:00Z');
  const marks = { 'gpt-a': '2026-12-25T09:00:00.000Z', 'gpt-b': '2026-12-25T09:59:00.000Z' };
  const read = () => ({ ...key, settings: { kind: 'openai', refusedModels: marks } });
  beforeEach(() => {
    stored = { kind: 'openai', refusedModels: { ...marks } };
  });

  it('asks only the ones not asked for 5 minutes, and each comes back only by answering itself', async () => {
    chat.mockResolvedValue({ ok: true });
    await askRefusedModelsIfDue(read(), at);
    expect(chat.mock.calls.map((call) => call[0].model)).toEqual(['gpt-a']);
    expect(marked()).toEqual(['gpt-b']);
  });

  it('leaves one that is still refused marked, with the time it was asked, so the next request does not ask again', async () => {
    chat.mockResolvedValue({ ok: false, reason: 'rejected', status: 403, message: 'no' });
    await askRefusedModelsIfDue(read(), at);
    expect((stored.refusedModels as Record<string, string>)['gpt-a']).toBe(at.toISOString());
  });

  it('asks nothing for a model no Brick or lend names', async () => {
    (prisma.bot.findMany as jest.Mock).mockResolvedValue([{ aiModel: null }]);
    (prisma.aiKeyLend.findMany as jest.Mock).mockResolvedValue([]);
    await askRefusedModelsIfDue(read(), at);
    expect(chat).not.toHaveBeenCalled();
  });

  it('asks a second refused model by itself once in 5 minutes, and marks it', async () => {
    chat.mockResolvedValue({ ok: false, reason: 'rejected', status: 403, message: 'no' });
    await askSentModelIfDue(key, 'gpt-z', at);
    await askSentModelIfDue(key, 'gpt-z', at);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(marked()).toContain('gpt-z');
  });

  it('looks for a replacement when the marked check model is still gone, and not for a passing failure', async () => {
    const look = jest.fn();
    chat.mockResolvedValue({ ok: false, reason: 'gone', message: 'gone' });
    await askRefusedModelsIfDue({ ...read(), model: 'gpt-a' }, at, look);
    expect(look).toHaveBeenCalledTimes(1);
    stored = { kind: 'openai', refusedModels: { ...marks } };
    chat.mockResolvedValue({ ok: false, reason: 'busy', message: 'busy' });
    await askRefusedModelsIfDue({ ...read(), model: 'gpt-a' }, at, look);
    expect(look).toHaveBeenCalledTimes(1);
  });

  it('keeps the mark when the tiny request is only refused, until the model replies at a normal size', async () => {
    chat.mockResolvedValue({ ok: false, reason: 'request', message: 'no' });
    await askRefusedModelsIfDue(read(), at);
    await askRefusedModelsNow(read());
    expect(marked()).toEqual(['gpt-a', 'gpt-b']);
    stored = { kind: 'openai', refusedModels: { ...marks } };
    chat.mockReset().mockResolvedValueOnce({ ok: false, reason: 'request', message: 'no' }).mockResolvedValueOnce({ ok: true });
    await askRefusedModelsIfDue(read(), at);
    expect(chat.mock.calls[1][0].maxTokens).toBeGreaterThan(0);
    expect(marked()).toEqual(['gpt-b']);
  });

  it('asks every one for “Check now”', async () => {
    chat.mockResolvedValue({ ok: true });
    await askRefusedModelsNow(read());
    expect(chat.mock.calls.map((call) => call[0].model)).toEqual(['gpt-a', 'gpt-b']);
    expect(marked()).toEqual([]);
  });
});

describe('the model a Brick is served', () => {
  const withMarks = (...models: string[]) => ({ model: 'gpt-a', settings: { kind: 'openai', modelFacts: { 'gpt-a': {}, 'gpt-b': {}, 'gpt-c': {} }, refusedModels: Object.fromEntries(models.map((model) => [model, '2026-12-25T00:00:00.000Z'])) } });

  it('is never a refused one while another it may use works', () => {
    expect(servedModel({ aiModel: null }, withMarks(), null)).toBe('gpt-a');
    expect(servedModel({ aiModel: 'gpt-c' }, withMarks('gpt-c'), null)).toBe('gpt-a');
  });

  it('is never a listed model nobody asked: with the check model refused and no lend, the key can’t serve it', () => {
    expect(noModelWorks({ aiModel: null }, withMarks('gpt-a'), null)).toBe(true);
  });

  it('stays inside the lend: with every lent model refused the key can’t serve it, whatever its other models do', () => {
    expect(servedModel({ aiModel: null }, withMarks('gpt-b'), ['gpt-b', 'gpt-c'])).toBe('gpt-c');
    expect(noModelWorks({ aiModel: null }, withMarks('gpt-b'), ['gpt-b'])).toBe(true);
    expect(noModelWorks({ aiModel: null }, withMarks('gpt-a'), ['gpt-b'])).toBe(false);
    expect(noModelWorks({ aiModel: null }, withMarks(), ['gpt-b'])).toBe(false);
  });

  it('knows a refused model by the provider’s long name too', () => {
    expect(isRefusedModel({ kind: 'gemini', refusedModels: { 'gemini-flash-latest': 'x' } }, 'models/gemini-flash-latest')).toBe(true);
  });
});

describe('modelNoticePrefix', () => {
  it('never starts another model’s prefix, and fits a notice key for the longest model', () => {
    expect(modelNoticePrefix('key-1', 'org/model:free').startsWith(modelNoticePrefix('key-1', 'org/model'))).toBe(false);
    expect(modelNoticePrefix('key-1', 'org/model').startsWith(modelNoticePrefix('key-1'))).toBe(true);
    expect(`${modelNoticePrefix('a'.repeat(36), 'm'.repeat(255))}${new Date().toISOString()}:again`.length).toBeLessThanOrEqual(200);
  });
});
