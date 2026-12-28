/**
 * Changing a saved key's address or model (#374): the row stays the same row, so lends and bots survive, and nothing is
 * saved until the new address answers the model list and one tiny chat reply.
 */
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { PATCH } from '@/app/api/me/ai-keys/[id]/route';
import { POST as listModels } from '@/app/api/me/ai-keys/[id]/models/route';
import { editSavedKey, listModelsForSavedKey } from '@/lib/ai-key-edit';
import { probeChat, probeModels, allowKeyAttempt } from '@/lib/ai-key-models';
import { markWorking } from '@/lib/ai-key-health';
import { clearNotices } from '@/lib/notices';

jest.mock('@/lib/db', () => {
  const prisma: Record<string, unknown> = { botsAiProvider: { findFirst: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() }, bot: { updateMany: jest.fn(), findMany: jest.fn() }, $executeRaw: jest.fn(), aiKeyLend: { findMany: jest.fn() }, $queryRaw: jest.fn() };
  prisma.$transaction = jest.fn((run: (tx: unknown) => unknown) => run(prisma));
  return { prisma };
});
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/encryption', () => ({ decryptApiKey: jest.fn((value: string) => value.replace('enc:', '')) }));
// Kept in the key's row by writes of its own, tested against a real database (key-refusals-db.test.ts)
jest.mock('@/lib/ai-key-answered', () => ({ noteAnswered: jest.fn() }));
jest.mock('@/lib/ai-key-lend', () => ({ moveBotsOffKey: jest.fn() }));
jest.mock('@/lib/notices', () => ({ addNotice: jest.fn(), clearNotices: jest.fn() }));
jest.mock('@/lib/ai-key-health', () => ({ ...jest.requireActual('@/lib/ai-key-health'), markWorking: jest.fn() }));
jest.mock('@/lib/ai-key-models', () => ({
  ...jest.requireActual('@/lib/ai-key-models'),
  probeModels: jest.fn(),
  probeChat: jest.fn(),
  allowKeyAttempt: jest.fn(() => true),
}));

const db = prisma as unknown as { botsAiProvider: Record<'findFirst' | 'findUnique' | 'updateMany', jest.Mock>; bot: { updateMany: jest.Mock; findMany: jest.Mock }; aiKeyLend: { findMany: jest.Mock } };
const alice = { id: 'maker', uuid: 'uuid-a', email: 'a@example.com', name: 'A', tags: [], isSuperAdmin: false };

const lmStudio = {
  providerId: 'key-1', name: 'My LM Studio', ownerId: 'maker', endpoint: 'https://old.trycloudflare.com', apiKeyEncrypted: null,
  settings: { kind: 'lmstudio' }, model: 'qwen3-8b', downSince: null, ifDown: 'universe-ai', healthCheckedAt: null,
};
const openai = { ...lmStudio, providerId: 'key-2', name: 'My OpenAI', endpoint: 'https://api.openai.com/v1', apiKeyEncrypted: 'enc:sk-secret', settings: { kind: 'openai' }, model: 'gpt-4o-mini' };

const patch = (id: string, body: unknown) =>
  PATCH(new NextRequest(`http://localhost:3333/api/me/ai-keys/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
const models = (id: string, body: unknown) =>
  listModels(new NextRequest(`http://localhost:3333/api/me/ai-keys/${id}/models`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  jest.clearAllMocks();
  (getSessionUser as jest.Mock).mockResolvedValue(alice);
  (allowKeyAttempt as jest.Mock).mockReturnValue(true);
  db.botsAiProvider.findFirst.mockReset().mockResolvedValue(lmStudio);
  db.botsAiProvider.updateMany.mockResolvedValue({ count: 1 });
  db.aiKeyLend.findMany.mockResolvedValue([]);
  db.bot.findMany.mockResolvedValue([]);
  (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['qwen3-8b', 'llama-3.1-8b'], facts: {} });
  (probeChat as jest.Mock).mockResolvedValue({ ok: true });
});

describe('a marked model that gives no reply when it is picked', () => {
  const marked = { ...lmStudio, settings: { kind: 'lmstudio', refusedModels: { 'llama-3.1-8b': '2026-12-25T00:00:00Z' }, failedOn: { 'llama-3.1-8b': 5 } } };

  it('stays marked, with the model the key had standing in for it, and its notice stays', async () => {
    db.botsAiProvider.findFirst.mockReset().mockResolvedValue(marked);
    db.botsAiProvider.findUnique.mockResolvedValue(null);
    (probeChat as jest.Mock)
      .mockResolvedValueOnce({ ok: false, reason: 'request', message: 'no' })
      .mockResolvedValueOnce({ ok: false, reason: 'request', message: 'no' })
      .mockResolvedValue({ ok: false, reason: 'credit', message: 'no credit' });
    expect(await editSavedKey('maker', 'key-1', { model: 'llama-3.1-8b' })).toMatchObject({ ok: true, model: 'llama-3.1-8b' });
    const { data } = db.botsAiProvider.updateMany.mock.calls[0][0];
    expect(data.tested).toBe(false);
    expect(data.settings).toMatchObject({ refusedModels: { 'llama-3.1-8b': '2026-12-25T00:00:00Z' }, failedOn: { 'llama-3.1-8b': 5 }, standIn: 'qwen3-8b' });
    expect(clearNotices).not.toHaveBeenCalled();
  });
});

describe('a key whose provider has no model list (#456)', () => {
  const groq = { ...openai, providerId: 'key-3', name: 'My Groq', settings: { kind: 'groq' }, model: 'old-model' };
  const noList = { ok: false, noList: true, reason: 'other', message: 'Groq doesn’t share a list of its models. Type the model name.' };
  beforeEach(() => {
    db.botsAiProvider.findFirst.mockResolvedValue(groq);
    (probeModels as jest.Mock).mockResolvedValue(noList);
  });

  it('tells the Edit sheet there is no list, so it asks for a typed name', async () => {
    const response = await models('key-3', {});
    expect(await response.json()).toMatchObject({ ok: false, noList: true });
  });

  it('saves a typed model after one tiny reply, leaving the saved model facts alone', async () => {
    expect(await editSavedKey('maker', 'key-3', { model: 'new-model' })).toMatchObject({ ok: true, model: 'new-model' });
    expect(probeChat).toHaveBeenCalledWith(expect.objectContaining({ model: 'new-model' }));
    // What was remembered of single models goes with the edit; the saved model facts stay
    expect(db.botsAiProvider.updateMany.mock.calls[0][0].data.settings).toEqual({ kind: 'groq' });
  });

  it('does not save a typed model the provider refuses, even with a 400', async () => {
    (probeChat as jest.Mock).mockResolvedValue({ ok: false, reason: 'request', message: 'Groq lists its models, but a chat call to nope failed (400). Check the model.' });
    expect(await editSavedKey('maker', 'key-3', { model: 'nope' })).toMatchObject({ ok: false, status: 400 });
    expect(db.botsAiProvider.updateMany).not.toHaveBeenCalled();
  });
});

describe('editSavedKey', () => {
  it('moves a key to its new address on the SAME row, and never moves lends or bots', async () => {
    const result = await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com/v1' });
    expect(result).toEqual({ ok: true, model: 'qwen3-8b', endpoint: 'https://new.trycloudflare.com' });
    expect(probeModels).toHaveBeenCalledWith(expect.objectContaining({ kind: 'lmstudio', address: 'https://new.trycloudflare.com/v1' }));
    expect(probeChat).toHaveBeenCalledWith(expect.objectContaining({ address: 'https://new.trycloudflare.com/v1', model: 'qwen3-8b' }));
    expect(db.botsAiProvider.updateMany).toHaveBeenCalledTimes(1);
    const call = db.botsAiProvider.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ providerId: 'key-1', ownerId: 'maker', model: 'qwen3-8b' });
    expect(call.data).toMatchObject({ endpoint: 'https://new.trycloudflare.com', model: 'qwen3-8b', tested: true });
    // Lends are other rows keyed on the provider; the edit only ever updates the one provider row
    // The model is on the list, so what the provider says about it is refreshed too; nothing else changes
    expect(Object.keys(call.data).sort()).toEqual(['checkClaim', 'endpoint', 'healthCheckedAt', 'model', 'refusedInARow', 'settings', 'supportsVision', 'tested', 'testedAt']);
    // The bots stay as they are; only their choice gets a new number, so a late reply about the old address counts for nothing
    expect(db.bot.updateMany.mock.calls).toEqual([[{ where: { aiProviderRef: 'key-1' }, data: { aiAssignmentRev: { increment: 1 } } }]]);
  });

  it('starts an edited key over: what was marked or counted was about the old address or secret', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue({ ...lmStudio, settings: { kind: 'lmstudio', refusedModels: { a: '2026-12-25T00:00:00Z' }, tripped: { a: 2 }, failedOn: { a: 5 } } });
    await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com/v1' });
    const { settings, refusedInARow } = db.botsAiProvider.updateMany.mock.calls[0][0].data;
    for (const kept of ['refusedModels', 'tripped', 'failedOn']) expect(settings).not.toHaveProperty(kept);
    expect(refusedInARow).toBe(0);
  });

  it('changes the model, checks it is on the list, and asks the saved key for a reply from it', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'gpt-4.1'], facts: {} });
    const result = await editSavedKey('maker', 'key-2', { model: 'gpt-4.1' });
    expect(result).toMatchObject({ ok: true, model: 'gpt-4.1' });
    expect(probeModels).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'sk-secret' }));
    expect(probeChat).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'sk-secret', model: 'gpt-4.1' }));
    expect(db.botsAiProvider.updateMany.mock.calls[0][0].data.model).toBe('gpt-4.1');
  });

  it('saves what the provider says about the new model, keeping the key’s kind and region', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue({ ...openai, endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1', settings: { kind: 'qwen', region: 'china', caps: { tools: true } } });
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'qwen-vl'], facts: { 'qwen-vl': { vision: true, tools: true, context: 8192 } } });
    await editSavedKey('maker', 'key-2', { model: 'qwen-vl' });
    expect(db.botsAiProvider.updateMany.mock.calls[0][0].data).toMatchObject({
      supportsVision: true,
      settings: { kind: 'qwen', region: 'china', caps: { vision: true, tools: true, context: 8192 } },
    });
  });

  it('asks a model just picked with a tool, as a bot asks, and the saved one on a new address as before (#706)', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'gpt-4.1'], facts: {} });
    await editSavedKey('maker', 'key-2', { model: 'gpt-4.1' });
    expect((probeChat as jest.Mock).mock.calls[0][0]).toMatchObject({ model: 'gpt-4.1', withTool: true });
    (probeChat as jest.Mock).mockClear();
    db.botsAiProvider.findFirst.mockResolvedValue(lmStudio);
    await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com' });
    expect((probeChat as jest.Mock).mock.calls[0][0]).not.toHaveProperty('withTool');
  });

  it('refuses a picked model the provider says calls no tools, without asking it (#706)', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'tiny-chat'], facts: { 'tiny-chat': { tools: false } } });
    expect(await editSavedKey('maker', 'key-2', { model: 'tiny-chat' })).toEqual({ ok: false, status: 400, message: 'tiny-chat can’t use tools, which Bricks need.' });
    expect(probeChat).not.toHaveBeenCalled();
    expect(db.botsAiProvider.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a picked model that answers only without the tool (#706)', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'llama-no-tools'], facts: {} });
    (probeChat as jest.Mock).mockResolvedValueOnce({ ok: false, reason: 'request', message: 'does not support tools (400).' }).mockResolvedValueOnce({ ok: true });
    expect(await editSavedKey('maker', 'key-2', { model: 'llama-no-tools' })).toEqual({ ok: false, status: 400, message: 'llama-no-tools can’t use tools, which Bricks need.' });
    expect((probeChat as jest.Mock).mock.calls[1][0]).not.toHaveProperty('withTool');
    expect(db.botsAiProvider.updateMany).not.toHaveBeenCalled();
  });

  it('answers with the plain request failure when it fails for its own reason after a tool refusal', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'o4-mini'], facts: {} });
    (probeChat as jest.Mock).mockResolvedValueOnce({ ok: false, reason: 'request', message: 'max_tokens is too small (400).' }).mockResolvedValueOnce({ ok: false, reason: 'rejected', message: 'The key was refused (401).' });
    expect(await editSavedKey('maker', 'key-2', { model: 'o4-mini' })).toEqual({ ok: false, status: 400, message: 'The key was refused (401).' });
    expect(db.botsAiProvider.updateMany).not.toHaveBeenCalled();
  });

  it('still saves a picked listed model that refuses only the tiny request, with the tool and without it', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'o4-mini'], facts: {} });
    (probeChat as jest.Mock).mockResolvedValue({ ok: false, reason: 'request', message: 'max_tokens is too small (400).' });
    expect(await editSavedKey('maker', 'key-2', { model: 'o4-mini' })).toMatchObject({ ok: true, model: 'o4-mini' });
  });

  it('drops the old facts when the provider says nothing about the new model', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue({ ...openai, settings: { kind: 'openai', caps: { tools: false } } });
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'gpt-4.1'], facts: {} });
    await editSavedKey('maker', 'key-2', { model: 'gpt-4.1' });
    const data = db.botsAiProvider.updateMany.mock.calls[0][0].data;
    expect(data.settings).toEqual({ kind: 'openai', modelFacts: {}, modelCount: 2, modelIds: ['gpt-4.1', 'gpt-4o-mini'] });
    expect(data.supportsVision).toBeNull();
  });

  it('leaves the saved model’s facts alone when the list misses it, and keeps the new list’s count and facts', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue({ ...lmStudio, settings: { kind: 'lmstudio', caps: { tools: true } } });
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['other-model'], facts: {} });
    await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com' });
    const data = db.botsAiProvider.updateMany.mock.calls[0][0].data;
    expect(data.settings).toEqual({ kind: 'lmstudio', caps: { tools: true }, modelFacts: {}, modelCount: 1, modelIds: ['other-model'] });
    expect(data.supportsVision).toBeUndefined();
  });

  it('replaces the old address’s model count and facts with the new address’s', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue({ ...lmStudio, settings: { kind: 'lmstudio', modelCount: 9, modelFacts: { 'old-model': { vision: true } } } });
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['qwen3-8b', 'qwen3-vl-8b', 'llama-3.1-8b'], facts: { 'qwen3-vl-8b': { vision: true } } });
    await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com' });
    const { settings } = db.botsAiProvider.updateMany.mock.calls[0][0].data;
    expect(settings.modelCount).toBe(3);
    expect(settings.modelFacts).toEqual({ 'qwen3-vl-8b': { vision: true } });
  });

  it('refuses a model that is not on the list, and saves nothing', async () => {
    const result = await editSavedKey('maker', 'key-1', { model: 'made-up' });
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(probeChat).not.toHaveBeenCalled();
    expect(db.botsAiProvider.updateMany).not.toHaveBeenCalled();
  });

  it('keeps the saved model when only the address changes, even if the list misses it (the chat reply decides)', async () => {
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['other-model'], facts: {} });
    const result = await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com' });
    expect(result).toMatchObject({ ok: true, model: 'qwen3-8b' });
  });

  it('moves the bots still on the old model to the new one in the same save, never a bot given another model (#575)', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'gpt-4.1'], facts: {} });
    await editSavedKey('maker', 'key-2', { model: 'gpt-4.1' });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // The move, then the revision bump of the Bricks it moved (none found here)
    expect(db.bot.updateMany).toHaveBeenCalledTimes(2);
    expect(db.bot.updateMany).toHaveBeenNthCalledWith(1, { where: { aiProviderRef: 'key-2', aiModel: 'gpt-4o-mini' }, data: { aiModel: 'gpt-4.1' } });
  });

  it('takes the moved Bricks\' runs of refusals out in the same transaction: the new model starts clean, a room bot never has one', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    db.bot.findMany.mockResolvedValue([{ id: 'brick-a' }, { id: 'brick-b' }]);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'gpt-4.1'], facts: {} });
    await editSavedKey('maker', 'key-2', { model: 'gpt-4.1' });
    // The Bricks (no room) that were on the old model, or have none of their own and follow the key's, are found first, under the key's lock, then moved
    expect(db.bot.findMany).toHaveBeenCalledWith({ where: { aiProviderRef: 'key-2', roomId: null, OR: [{ aiModel: 'gpt-4o-mini' }, { aiModel: null }] }, select: { id: true } });
    expect(db.bot.findMany.mock.invocationCallOrder[0]).toBeLessThan(db.bot.updateMany.mock.invocationCallOrder[0]);
    // The moved Bricks' choice has a new number, so a report of a reply sent on the old model is dropped
    expect(db.bot.updateMany).toHaveBeenNthCalledWith(2, { where: { id: { in: ['brick-a', 'brick-b'] } }, data: { aiAssignmentRev: { increment: 1 } } });
    const raw = (prisma as unknown as { $executeRaw: jest.Mock }).$executeRaw;
    // Inside the transaction: this key's own row only (the one already locked), so two edits on two keys never wait on each other
    expect(raw).toHaveBeenCalledTimes(1);
    expect(raw.mock.calls[0][0].join('?')).toContain('"refused_bricks" - ?::text[] WHERE "provider_id" = ?');
    expect(raw.mock.calls[0].slice(1)).toEqual([['brick-a', 'brick-b', 'run:brick-a', 'run:brick-b'], 'key-2', ['brick-a', 'brick-b']]);
    // Nothing is swept on the other keys afterwards: a Brick's run is only ever on the key it runs on, and a late sweep could take out a refusal its new key recorded
    expect(raw.mock.calls.some((call) => call[0].join('?').includes('"provider_id" <> ?'))).toBe(false);
  });

  it('a failed clear inside the save undoes the whole save: the model and the runs never part ways', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    db.bot.findMany.mockResolvedValue([{ id: 'brick-a' }]);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'gpt-4.1'], facts: {} });
    const raw = (prisma as unknown as { $executeRaw: jest.Mock }).$executeRaw;
    raw.mockRejectedValueOnce(new Error('db down'));
    await expect(editSavedKey('maker', 'key-2', { model: 'gpt-4.1' })).rejects.toThrow('db down');
  });

  it('clears nothing when no Brick was on the old model', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'gpt-4.1'], facts: {} });
    await editSavedKey('maker', 'key-2', { model: 'gpt-4.1' });
    expect((prisma as unknown as { $executeRaw: jest.Mock }).$executeRaw).not.toHaveBeenCalled();
  });

  it('locks the key’s row before reading its model, so two saves at the same moment run one after the other', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'gpt-4.1'], facts: {} });
    await editSavedKey('maker', 'key-2', { model: 'gpt-4.1' });
    const lock = (prisma.$queryRaw as jest.Mock).mock;
    expect(lock.calls).toHaveLength(1);
    expect(lock.calls[0][0].join('?')).toMatch(/FROM "bots_ai_providers" WHERE "provider_id" = \? AND "owner_id" = \? FOR UPDATE$/);
    expect(lock.calls[0].slice(1)).toEqual(['key-2', 'maker']);
    // Read after the lock: the model a save that went first committed
    expect(lock.invocationCallOrder[0]).toBeLessThan(db.botsAiProvider.findFirst.mock.invocationCallOrder[1]);
  });

  it('holds the key\u2019s row when only the address changed too, so the address it replaces is the one there now', async () => {
    await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com/v1' });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('gives every bot on the key a new choice number when the check model was saved without a reply', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini'], facts: {} });
    (probeChat as jest.Mock).mockResolvedValue({ ok: false, reason: 'request', message: 'a chat call failed (400).' });
    await editSavedKey('maker', 'key-2', { model: 'gpt-4o-mini' });
    expect(db.bot.updateMany).toHaveBeenCalledWith({ where: { aiProviderRef: 'key-2' }, data: { aiAssignmentRev: { increment: 1 } } });
  });

  it('brings the bots back when another tab changed the model and this one types the model the key had before', async () => {
    // Opened on gpt-4o-mini; another tab saved gpt-4.1 (key and bots) while this one was checked; this one saves gpt-4o-mini
    db.botsAiProvider.findFirst.mockResolvedValueOnce(openai).mockResolvedValueOnce({ model: 'gpt-4.1', endpoint: openai.endpoint });
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'gpt-4.1'], facts: {} });
    await editSavedKey('maker', 'key-2', { model: 'gpt-4o-mini' });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(db.bot.updateMany).toHaveBeenCalledWith({ where: { aiProviderRef: 'key-2', aiModel: 'gpt-4.1' }, data: { aiModel: 'gpt-4o-mini' } });
  });

  it('moves the bots on the model the key has now, never one it had when this edit was opened', async () => {
    // Opened on gpt-4o-mini; another tab saved gpt-4o (and moved its bots) while this one was checked. A bot put on
    // gpt-4o-mini on purpose since then stays there; the bots on gpt-4o move to gpt-4.1
    db.botsAiProvider.findFirst.mockResolvedValueOnce(openai).mockResolvedValueOnce({ model: 'gpt-4o', endpoint: openai.endpoint });
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1'], facts: {} });
    await editSavedKey('maker', 'key-2', { model: 'gpt-4.1' });
    expect(db.bot.updateMany).toHaveBeenCalledTimes(2);
    expect(db.bot.updateMany).toHaveBeenNthCalledWith(1, { where: { aiProviderRef: 'key-2', aiModel: 'gpt-4o' }, data: { aiModel: 'gpt-4.1' } });
  });

  it('leaves the bots of a universe whose lend does not allow the new model on the old one', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'gpt-4.1'], facts: {} });
    db.aiKeyLend.findMany.mockResolvedValue([
      { universeId: 'u-all', models: null },
      { universeId: 'u-old-only', models: ['gpt-4o-mini'] },
      { universeId: 'u-both', models: ['gpt-4o-mini', 'gpt-4.1'] },
    ]);
    await editSavedKey('maker', 'key-2', { model: 'gpt-4.1' });
    expect(db.bot.updateMany).toHaveBeenCalledWith({
      where: { aiProviderRef: 'key-2', aiModel: 'gpt-4o-mini', OR: [{ roomId: null }, { NOT: { room: { world: { universeId: { in: ['u-old-only'] } } } } }] },
      data: { aiModel: 'gpt-4.1' },
    });
  });

  it('moves no bots when the model stays the same or the key changed while it was checked', async () => {
    await editSavedKey('maker', 'key-1', { model: 'qwen3-8b' });
    db.botsAiProvider.updateMany.mockResolvedValueOnce({ count: 0 });
    const result = await editSavedKey('maker', 'key-1', { model: 'llama-3.1-8b' });
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(db.bot.updateMany).not.toHaveBeenCalled();
  });

  it('never puts back a check model that was swapped while only the address was checked (#575)', async () => {
    db.botsAiProvider.updateMany.mockResolvedValueOnce({ count: 0 });
    const result = await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com/v1' });
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(db.botsAiProvider.updateMany.mock.calls[0][0].where).toEqual({ providerId: 'key-1', ownerId: 'maker', model: 'qwen3-8b' });
    expect(markWorking).not.toHaveBeenCalled();
  });

  it('saves a model the person picked whatever the key had meanwhile', async () => {
    await editSavedKey('maker', 'key-1', { model: 'llama-3.1-8b' });
    expect(db.botsAiProvider.updateMany.mock.calls[0][0].where).toEqual({ providerId: 'key-1', ownerId: 'maker' });
  });

  it('saves nothing when the new address does not answer', async () => {
    (probeModels as jest.Mock).mockResolvedValue({ ok: false, reason: 'unreachable', message: 'It didn’t answer. Is the server running and the tunnel up?' });
    const result = await editSavedKey('maker', 'key-1', { address: 'https://dead.trycloudflare.com' });
    expect(result).toEqual({ ok: false, status: 400, message: 'It didn’t answer. Is the server running and the tunnel up?' });
    expect(db.botsAiProvider.updateMany).not.toHaveBeenCalled();
  });

  it('saves nothing when the model lists but a chat reply fails', async () => {
    (probeChat as jest.Mock).mockResolvedValue({ ok: false, reason: 'gone', message: 'My LM Studio no longer has the model qwen3-8b.' });
    const result = await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com' });
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(db.botsAiProvider.updateMany).not.toHaveBeenCalled();
  });

  it('tells the person to pick a model when the new address does not have the saved one', async () => {
    (probeChat as jest.Mock).mockResolvedValue({ ok: false, reason: 'gone', message: 'My LM Studio no longer has the model qwen3-8b.' });
    expect(await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com' })).toEqual({
      ok: false, status: 400, code: 'model-missing', message: 'That address doesn’t have qwen3-8b. Pick a model it has.',
    });
    // Another kind of failure on a listed model is not a missing model
    (probeChat as jest.Mock).mockResolvedValue({ ok: false, reason: 'unreachable', message: 'It didn’t answer.' });
    expect(await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com' })).toEqual({ ok: false, status: 400, message: 'It didn’t answer.' });
    // A model that is not listed and gets a non-answer is a missing model too
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['other-model'] });
    for (const reason of ['other', 'request']) {
      (probeChat as jest.Mock).mockResolvedValue({ ok: false, reason, message: 'It answered with an error (400).' });
      expect(await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com' })).toMatchObject({ ok: false, code: 'model-missing' });
    }
    expect(db.botsAiProvider.updateMany).not.toHaveBeenCalled();
  });

  it('saves when the model is listed and the provider only refused the tiny reply with a 400', async () => {
    (probeChat as jest.Mock).mockResolvedValue({ ok: false, reason: 'request', message: 'a chat call failed (400).' });
    const result = await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com' });
    expect(result).toMatchObject({ ok: true, model: 'qwen3-8b' });
    expect(db.botsAiProvider.updateMany).toHaveBeenCalledTimes(1);
    // Asked once more at a normal size; still no real reply, so not marked tested
    expect((probeChat as jest.Mock).mock.calls.at(-1)![0]).toMatchObject({ withTool: true, maxTokens: 500 });
    expect(db.botsAiProvider.updateMany.mock.calls[0][0].data).toMatchObject({ tested: false, testedAt: null });
  });

  it('leaves a Down key Down when the second, normal-sized ask is refused for the key itself', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue({ ...lmStudio, downSince: new Date('2026-10-19T12:00:00Z') });
    (probeChat as jest.Mock).mockResolvedValueOnce({ ok: false, reason: 'request', message: 'a chat call failed (400).' }).mockResolvedValueOnce({ ok: false, reason: 'credit', message: 'Out of credit.' });
    expect(await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com' })).toMatchObject({ ok: true });
    expect(markWorking).not.toHaveBeenCalled();
    expect(db.botsAiProvider.updateMany.mock.calls[0][0].data).toMatchObject({ tested: false });
  });

  it('keeps a Down key Down when the model refused the small and the normal ask: no reply came', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue({ ...lmStudio, downSince: new Date('2026-10-19T12:00:00Z') });
    (probeChat as jest.Mock).mockResolvedValue({ ok: false, reason: 'request', message: 'a chat call failed (400).' });
    expect(await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com' })).toMatchObject({ ok: true });
    expect(markWorking).not.toHaveBeenCalled();
  });

  it('saves the new address and a model picked on it in one step', async () => {
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['llama-3.1-8b'], facts: {} });
    const result = await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com', model: 'llama-3.1-8b' });
    expect(result).toEqual({ ok: true, model: 'llama-3.1-8b', endpoint: 'https://new.trycloudflare.com' });
    expect(db.botsAiProvider.updateMany.mock.calls[0][0].data).toMatchObject({ endpoint: 'https://new.trycloudflare.com', model: 'llama-3.1-8b' });
  });

  it('answers the route with the code so the page can offer the models', async () => {
    (probeChat as jest.Mock).mockResolvedValue({ ok: false, reason: 'gone', message: 'x' });
    const response = await patch('key-1', { address: 'https://new.trycloudflare.com' });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'That address doesn’t have qwen3-8b. Pick a model it has.', code: 'model-missing' });
  });

  it('turns a Down key Working once the new address answers', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue({ ...lmStudio, downSince: new Date('2026-10-19T12:00:00Z') });
    await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com' });
    expect(markWorking).toHaveBeenCalledWith({ providerId: 'key-1', ownerId: 'maker' });
  });

  it('does not touch Working state of a key that was already Working', async () => {
    await editSavedKey('maker', 'key-1', { address: 'https://new.trycloudflare.com' });
    expect(markWorking).not.toHaveBeenCalled();
  });

  it('refuses a typed address for a hosted kind with a fixed address', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue({ ...openai, settings: { kind: 'deepseek' } });
    const result = await editSavedKey('maker', 'key-2', { address: 'https://evil.example.com' });
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(probeModels).not.toHaveBeenCalled();
  });

  it('never sends a hosted key to a typed address, NVIDIA NIM included', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue({ ...openai, settings: { kind: 'nim' }, endpoint: 'https://integrate.api.nvidia.com/v1' });
    const edited = await editSavedKey('maker', 'key-2', { address: 'https://attacker.example.com' });
    expect(edited).toMatchObject({ ok: false, status: 400 });
    const listed = await listModelsForSavedKey('maker', 'key-2', { address: 'https://attacker.example.com' });
    expect(listed).toMatchObject({ ok: false, status: 400 });
    expect(probeModels).not.toHaveBeenCalled();
    expect(probeChat).not.toHaveBeenCalled();
  });

  it('still changes the model of a NIM key, at its own address', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue({ ...openai, settings: { kind: 'nim' }, endpoint: 'https://integrate.api.nvidia.com/v1' });
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4o-mini', 'llama-3.3'], facts: {} });
    expect(await editSavedKey('maker', 'key-2', { model: 'llama-3.3' })).toMatchObject({ ok: true, model: 'llama-3.3' });
  });

  it('finds only keys the caller owns, so a server provider or another person’s key is "not found"', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(null);
    const result = await editSavedKey('maker', 'deepseek-flash', { model: 'x' });
    expect(result).toEqual({ ok: false, status: 404, message: 'Key not found' });
    expect(db.botsAiProvider.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { providerId: 'deepseek-flash', ownerId: 'maker' } }));
  });

  it('asks for a change when there is none', async () => {
    const result = await editSavedKey('maker', 'key-1', {});
    expect(result).toMatchObject({ ok: false, status: 400 });
  });
});

describe('PATCH /api/me/ai-keys/:id', () => {
  it('still sets "If this is down" and nothing else', async () => {
    const res = await patch('key-1', { ifDown: 'stop' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'saved', ifDown: 'stop' });
    expect(db.botsAiProvider.updateMany).toHaveBeenCalledWith({ where: { providerId: 'key-1', ownerId: 'maker' }, data: { ifDown: 'stop' } });
    expect(probeModels).not.toHaveBeenCalled();
  });

  it('rejects a body with nothing to change', async () => {
    expect((await patch('key-1', {})).status).toBe(400);
    expect((await patch('key-1', { ifDown: 'bad' })).status).toBe(400);
  });

  it('changes the address after the checks pass', async () => {
    const res = await patch('key-1', { address: 'https://new.trycloudflare.com' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'saved' });
  });

  it('answers 400 with the plain reason when the new address fails', async () => {
    (probeModels as jest.Mock).mockResolvedValue({ ok: false, reason: 'rejected', message: 'The server asked for a key, or didn’t accept the one you gave.' });
    const res = await patch('key-1', { address: 'https://new.trycloudflare.com' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/asked for a key/);
  });

  it('answers 404 for a key that is not theirs', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(null);
    expect((await patch('nope', { model: 'x' })).status).toBe(404);
  });

  it('is rate limited like the other routes that call out to typed addresses', async () => {
    (allowKeyAttempt as jest.Mock).mockReturnValue(false);
    expect((await patch('key-1', { address: 'https://new.trycloudflare.com' })).status).toBe(429);
    expect(probeModels).not.toHaveBeenCalled();
  });

  it('needs a signed-in person', async () => {
    (getSessionUser as jest.Mock).mockResolvedValue(null);
    expect((await patch('key-1', { model: 'x' })).status).toBe(401);
  });
});

describe('POST /api/me/ai-keys/:id/models', () => {
  it('lists models with the saved key, never returning the key', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4.1'], facts: { 'gpt-4.1': { tools: true } } });
    const res = await models('key-2', {});
    const body = await res.json();
    expect(body).toEqual({ ok: true, models: ['gpt-4.1'], facts: { 'gpt-4.1': { tools: true } } });
    expect(JSON.stringify(body)).not.toContain('sk-secret');
    expect(probeModels).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'sk-secret', address: 'https://api.openai.com/v1' }));
  });

  it('keeps how many models the key has, for its card, when listed at the saved address (#575)', async () => {
    const older = { ...openai, providerId: 'key-9' };
    db.botsAiProvider.findFirst.mockResolvedValue(older);
    db.botsAiProvider.findUnique.mockResolvedValue({ settings: { kind: 'openai' }, endpoint: older.endpoint });
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4.1', 'gpt-5-mini'], facts: {} });
    await models('key-9', {});
    expect(db.botsAiProvider.updateMany).toHaveBeenCalledWith({ where: { providerId: 'key-9', ownerId: { not: null }, endpoint: older.endpoint, settings: { equals: expect.anything() } }, data: { settings: { kind: 'openai', modelFacts: {}, modelCount: 2, modelIds: ['gpt-4.1', 'gpt-5-mini'] } } });
  });

  it('lists only the models that can call tools, at the saved address and a new one (#706)', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(openai);
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-4.1', 'tiny-chat'], facts: { 'gpt-4.1': { tools: true }, 'tiny-chat': { tools: false } } });
    expect(await (await models('key-2', {})).json()).toEqual({ ok: true, models: ['gpt-4.1'], facts: { 'gpt-4.1': { tools: true } } });
    db.botsAiProvider.findFirst.mockResolvedValue(lmStudio);
    expect(await (await models('key-1', { address: 'https://new.trycloudflare.com' })).json()).toEqual({ ok: true, models: ['gpt-4.1'], facts: { 'gpt-4.1': { tools: true } } });
  });

  it('says why when none of the models can call tools (#706)', async () => {
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['tiny-chat'], facts: { 'tiny-chat': { tools: false } } });
    expect(await (await models('key-1', { address: 'https://new.trycloudflare.com' })).json()).toEqual({ ok: false, message: 'None of LM Studio’s models here can use tools, which Bricks need.' });
  });

  it('tries a new address when one is given', async () => {
    await models('key-1', { address: 'https://new.trycloudflare.com' });
    expect(probeModels).toHaveBeenCalledWith(expect.objectContaining({ address: 'https://new.trycloudflare.com' }));
  });

  it('says why when the provider does not answer', async () => {
    (probeModels as jest.Mock).mockResolvedValue({ ok: false, reason: 'unreachable', message: 'It didn’t answer.' });
    expect(await (await models('key-1', {})).json()).toEqual({ ok: false, message: 'It didn’t answer.' });
  });

  it('answers 404 for a key that is not theirs, and 401 signed out', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(null);
    expect((await models('nope', {})).status).toBe(404);
    (getSessionUser as jest.Mock).mockResolvedValue(null);
    expect((await models('key-1', {})).status).toBe(401);
  });
});
