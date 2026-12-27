import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { GET } from '@/app/api/me/bot-ai/route';
import { getSessionUser } from '@/lib/auth-session';
import { canManageBots, canManageThisBot } from '@/lib/bot-permissions';
import { resolveRoomIdFromPlayUri } from '@/lib/bot-config-helpers';
import { checkKeyForBot } from '@/lib/ai-key-pay';
import { keyModels } from '@/lib/ai-key-model-list';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/bot-permissions', () => ({ canManageBots: jest.fn(), canManageThisBot: jest.fn() }));
jest.mock('@/lib/bot-config-helpers', () => ({ resolveRoomIdFromPlayUri: jest.fn() }));
jest.mock('@/lib/ai-key-pay', () => ({ ...jest.requireActual('@/lib/ai-key-pay'), checkKeyForBot: jest.fn() }));
jest.mock('@/lib/ai-key-model-list', () => ({ ...jest.requireActual('@/lib/ai-key-model-list'), keyModels: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: {
    bot: { findUnique: jest.fn() },
    room: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    botsAiProvider: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
    appSetting: { findUnique: jest.fn() },
  },
}));

const db = prisma as unknown as {
  bot: Record<'findUnique', jest.Mock>;
  room: Record<'findUnique', jest.Mock>;
  user: Record<'findUnique', jest.Mock>;
  botsAiProvider: Record<'findUnique' | 'findFirst' | 'findMany', jest.Mock>;
  appSetting: Record<'findUnique', jest.Mock>;
};
const mishari = { id: 'mishari', uuid: 'u', email: 'm@example.com', name: 'Mishari', tags: [], isSuperAdmin: false };
const sandbox = { world: { universe: { id: 'sandbox', name: 'Sandbox Universe' } } };
const get = (query: string, headers: Record<string, string> = {}) => GET(new NextRequest(`http://localhost:3333/api/me/bot-ai?${query}`, { headers }));
const myKey = { providerId: 'key-1', name: 'My DeepSeek', endpoint: 'https://api.deepseek.com', settings: { kind: 'deepseek' }, model: 'deepseek-v4-flash', supportsVision: false, lends: [] as { models: unknown }[] };
/** What the provider lists for the key; facts come from DeepSeek's docs (knownFacts). */
const DEEPSEEK_MODELS = [{ id: 'deepseek-v4-flash', vision: false }, { id: 'deepseek-v4-flash-vision-exp', vision: true }, { id: 'deepseek-v4-pro', vision: false }];

beforeEach(() => {
  jest.resetAllMocks();
  (getSessionUser as jest.Mock).mockResolvedValue(mishari);
  (canManageBots as jest.Mock).mockResolvedValue(true);
  (canManageThisBot as jest.Mock).mockResolvedValue(true);
  db.room.findUnique.mockResolvedValue(sandbox);
  db.user.findUnique.mockResolvedValue({ id: 'mishari', name: 'Mishari' });
  db.botsAiProvider.findFirst.mockResolvedValue({ providerId: 'deepseek-flash', enabled: true, model: 'deepseek-v4-flash', supportsVision: null });
  db.botsAiProvider.findMany.mockResolvedValue([]);
  db.botsAiProvider.findUnique.mockResolvedValue(null);
  db.appSetting.findUnique.mockResolvedValue(null);
  (keyModels as jest.Mock).mockResolvedValue({ ok: true, models: DEEPSEEK_MODELS.map((model) => model.id), facts: {}, listed: true });
});

describe('GET /api/me/bot-ai', () => {
  it('needs a signed-in user, an allowed origin, and a bot or room', async () => {
    (getSessionUser as jest.Mock).mockResolvedValue(null);
    expect((await get('botId=b1')).status).toBe(401);
    (getSessionUser as jest.Mock).mockResolvedValue(mishari);
    expect((await get('botId=b1', { origin: 'https://evil.example.com' })).status).toBe(403);
    expect((await get('')).status).toBe(400);
  });

  it('offers a new bot’s maker Universe AI and only their own keys lent to that universe', async () => {
    db.botsAiProvider.findMany.mockResolvedValueOnce([myKey]);
    const response = await get('roomId=11111111-1111-1111-1111-111111111111');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      current: null,
      currentModel: null,
      universeAi: { available: true, model: 'deepseek-v4-flash', supportsVision: null, limits: { reply: 32000, steps: 30 } },
      maker: { id: 'mishari', name: 'Mishari' },
      viewerIsMaker: true,
      keys: [{ id: 'key-1', name: 'My DeepSeek', kind: 'deepseek', kindLabel: 'DeepSeek', logo: 'deepseek', plainIcon: null, group: 'hosted', addressTyped: false, universeName: 'Sandbox Universe', status: 'working', refusedReplies: 0, ifDown: 'universe-ai', model: 'deepseek-v4-flash', output: null, supportsVision: false, visionModels: ['deepseek-v4-flash-vision-exp'], models: DEEPSEEK_MODELS, modelsProblem: null, limited: false, limits: { reply: 32000, steps: 30 } }],
      currentKey: null,
      vision: { saved: null, savedKey: null },
      providers: null,
    });
    expect(db.botsAiProvider.findMany.mock.calls[0][0].where).toEqual({ ownerId: 'mishari', lends: { some: { universeId: 'sandbox' } } });
  });

  it('leaves out of a key’s models the ones its provider says call no tools: bots on them never reply (#706)', async () => {
    db.botsAiProvider.findMany.mockResolvedValueOnce([{ ...myKey, settings: { kind: 'deepseek', modelFacts: { 'deepseek-v4-pro': { tools: false } } } }]);
    const body = await (await get('roomId=11111111-1111-1111-1111-111111111111')).json();
    expect(body.keys[0].models.map((model: { id: string }) => model.id)).toEqual(['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']);
  });

  it('says when the person typed a key’s address, so the Vision row defaults to This model there: their own computer, or their own NIM', async () => {
    db.botsAiProvider.findMany.mockResolvedValueOnce([
      myKey,
      { ...myKey, providerId: 'key-2', endpoint: 'http://192.168.1.20:1234', settings: { kind: 'lmstudio' } },
      { ...myKey, providerId: 'key-3', endpoint: 'https://integrate.api.nvidia.com/v1', settings: { kind: 'nim' } },
      { ...myKey, providerId: 'key-4', endpoint: 'https://nim.my-gpu.example/v1', settings: { kind: 'nim' } },
    ]);
    const body = await (await get('roomId=11111111-1111-1111-1111-111111111111')).json();
    expect(body.keys.map((key: { id: string; group: string; addressTyped: boolean }) => [key.id, key.group, key.addressTyped])).toEqual([
      ['key-1', 'hosted', false],
      ['key-2', 'own-computer', true],
      ['key-3', 'hosted', false],
      ['key-4', 'hosted', true],
    ]);
    // The key the bot is on says the same
    db.bot.findUnique.mockResolvedValue({ id: 'sam', roomId: 'room-1', aiProviderRef: 'key-4', createdBy: { id: 'mishari', name: 'Mishari' } });
    db.botsAiProvider.findUnique.mockResolvedValue({ providerId: 'key-4', name: 'My NIM', ownerId: 'mishari', owner: { name: 'Mishari' }, endpoint: 'https://nim.my-gpu.example/v1', settings: { kind: 'nim' }, model: 'm', supportsVision: false, lends: [] });
    expect((await (await get('botId=sam')).json()).currentKey).toMatchObject({ group: 'hosted', addressTyped: true });
  });

  it('resolves a play address to the room', async () => {
    (resolveRoomIdFromPlayUri as jest.Mock).mockResolvedValue('room-9');
    await get(`roomId=${encodeURIComponent('http://play.example.com/@/u/w/r')}`);
    expect(db.room.findUnique.mock.calls[0][0].where).toEqual({ id: 'room-9' });
    (resolveRoomIdFromPlayUri as jest.Mock).mockRejectedValue(new Error('Room not found'));
    expect((await get(`roomId=${encodeURIComponent('http://play.example.com/@/u/x/y')}`)).status).toBe(404);
  });

  it('shows someone else’s bot on its maker’s key by whose key it is, and offers the viewer their own keys to move it to (#709)', async () => {
    db.bot.findUnique.mockResolvedValue({ id: 'sam', roomId: 'room-1', aiProviderRef: 'key-m', createdBy: { id: 'maker', name: 'Mishari' } });
    (getSessionUser as jest.Mock).mockResolvedValue({ ...mishari, id: 'a-manager', name: 'Nora' });
    db.user.findUnique.mockResolvedValue({ id: 'a-manager', name: 'Nora' });
    db.botsAiProvider.findUnique.mockResolvedValue({ providerId: 'key-m', name: 'Work Claude', ownerId: 'maker', owner: { name: 'Mishari' }, settings: { kind: 'claude' }, lends: [] });
    db.botsAiProvider.findMany.mockResolvedValueOnce([{ ...myKey, name: 'Nora’s own' }]);
    const body = await (await get('botId=sam')).json();
    expect(body).toMatchObject({
      current: 'key-m', viewerIsMaker: false,
      keys: [{ id: 'key-1', name: 'Nora’s own' }],
      maker: { id: 'maker', name: 'Mishari' },
      // Never the key's own name, which is its owner's: whose it is and what it runs on
      currentKey: { id: 'key-m', name: 'Mishari’s Claude', ownerName: 'Mishari', mine: false },
      universeAi: { available: true, model: 'deepseek-v4-flash', supportsVision: null },
    });
    expect(db.botsAiProvider.findMany.mock.calls[0][0].where).toEqual({ ownerId: 'a-manager', lends: { some: { universeId: 'sandbox' } } });
  });

  it('names a key whose owner is gone plainly', async () => {
    db.bot.findUnique.mockResolvedValue({ id: 'sam', roomId: 'room-1', aiProviderRef: 'key-m', createdBy: null });
    db.botsAiProvider.findUnique.mockResolvedValue({ providerId: 'key-m', name: 'Work key', ownerId: 'left', owner: null, settings: { kind: 'unknown-kind' }, lends: [] });
    const body = await (await get('botId=sam')).json();
    expect(body.currentKey).toMatchObject({ name: 'Someone’s AI', ownerName: null, mine: false });
  });

  it('says which logo the key the bot is on gets: its provider’s, a plug for any server, a chip for a kind it does not know', async () => {
    (getSessionUser as jest.Mock).mockResolvedValue({ ...mishari, id: 'a-manager', name: 'Nora' });
    db.user.findUnique.mockResolvedValue({ id: 'a-manager', name: 'Nora' });
    const iconOf = async (settings: unknown) => {
      db.bot.findUnique.mockResolvedValue({ id: 'sam', roomId: 'room-1', aiProviderRef: 'key-m', createdBy: { id: 'maker', name: 'Mishari' } });
      db.botsAiProvider.findUnique.mockResolvedValue({ providerId: 'key-m', name: 'Key', ownerId: 'maker', settings, lends: [] });
      const { currentKey } = await (await get('botId=sam')).json();
      return { logo: currentKey.logo, plainIcon: currentKey.plainIcon };
    };
    expect(await iconOf({ kind: 'claude' })).toEqual({ logo: 'anthropic', plainIcon: null });
    expect(await iconOf({ kind: 'custom' })).toEqual({ logo: null, plainIcon: 'plug' });
    expect(await iconOf({})).toEqual({ logo: null, plainIcon: 'chip' });
  });

  it('says the longest reply the bot’s model can write, when its provider said (#673)', async () => {
    db.bot.findUnique.mockResolvedValue({ id: 'guide', roomId: 'room-1', aiProviderRef: 'key-9', aiModel: 'openai/gpt-4o-mini', createdBy: { id: 'mishari', name: 'Mishari' } });
    db.botsAiProvider.findUnique.mockResolvedValue({ providerId: 'key-9', name: 'My OpenRouter', ownerId: 'mishari', settings: { kind: 'openrouter', modelFacts: { 'openai/gpt-4o-mini': { tools: true, output: 16384 } } }, model: 'deepseek/deepseek-v4-flash', supportsVision: false, lends: [] });
    db.botsAiProvider.findMany.mockResolvedValueOnce([]);
    const body = await (await get('botId=guide')).json();
    expect(body.currentKey).toMatchObject({ model: 'openai/gpt-4o-mini', output: 16384 });
  });

  it('says the key is the viewer’s when it is, for the maker’s own bot', async () => {
    db.bot.findUnique.mockResolvedValue({ id: 'guide', roomId: 'room-1', aiProviderRef: 'key-1', createdBy: { id: 'mishari', name: 'Mishari' } });
    db.botsAiProvider.findUnique.mockResolvedValue({ providerId: 'key-1', name: 'My DeepSeek', ownerId: 'mishari', owner: { name: 'Mishari' }, endpoint: 'https://api.deepseek.com', settings: { kind: 'deepseek' }, model: 'deepseek-v4-flash', supportsVision: false, lends: [] });
    db.botsAiProvider.findMany.mockResolvedValueOnce([myKey]);
    const body = await (await get('botId=guide')).json();
    expect(body.currentKey).toEqual({ id: 'key-1', name: 'My DeepSeek', ownerName: 'Mishari', mine: true, status: 'working', refusedReplies: 0, ifDown: 'universe-ai', logo: 'deepseek', plainIcon: null, group: 'hosted', addressTyped: false, model: 'deepseek-v4-flash', output: null, supportsVision: false, visionModels: ['deepseek-v4-flash-vision-exp'], limits: { reply: 32000, steps: 30 } });
    expect(body.viewerIsMaker).toBe(true);
  });

  it('says a key is refusing for a Brick by that Brick’s own count: another Brick, or one refused once, is not told', async () => {
    const runs = { guide: 3, once: 1 };
    const refusedKey = { providerId: 'key-1', name: 'My DeepSeek', ownerId: 'mishari', owner: { name: 'Mishari' }, endpoint: 'https://api.deepseek.com', settings: { kind: 'deepseek' }, model: 'deepseek-v4-flash', supportsVision: false, lends: [], downSince: null, refusedBricks: runs };
    const asBot = async (id: string) => {
      db.bot.findUnique.mockResolvedValue({ id, roomId: 'room-1', aiProviderRef: 'key-1', createdBy: { id: 'mishari', name: 'Mishari' } });
      db.botsAiProvider.findUnique.mockResolvedValue(refusedKey);
      db.botsAiProvider.findMany.mockResolvedValueOnce([{ ...myKey, refusedBricks: runs }]);
      return (await get(`botId=${id}`)).json();
    };
    const refused = await asBot('guide');
    expect(refused.currentKey.refusedReplies).toBe(3);
    expect(refused.keys[0].refusedReplies).toBe(3);
    // Refused once: its own count, below the three that say "refusing" (the game shows it from three)
    expect((await asBot('once')).currentKey.refusedReplies).toBe(1);
    // Another bot on the same key: not told
    const other = await asBot('other');
    expect(other.currentKey.refusedReplies).toBe(0);
    expect(other.keys[0].refusedReplies).toBe(0);
  });

  it('does not say a Brick’s key is refusing once its own model is marked Not working: it is served another', async () => {
    const marked = { providerId: 'key-1', name: 'My DeepSeek', ownerId: 'mishari', owner: { name: 'Mishari' }, endpoint: 'https://api.deepseek.com', settings: { kind: 'deepseek', refusedModels: { 'deepseek-v4-flash': '2026-12-25T00:00:00.000Z' } }, model: 'deepseek-v4-flash', supportsVision: false, lends: [], downSince: null, refusedBricks: { guide: 3 } };
    db.bot.findUnique.mockResolvedValue({ id: 'guide', roomId: 'room-1', aiProviderRef: 'key-1', aiModel: null, createdBy: { id: 'mishari', name: 'Mishari' } });
    db.botsAiProvider.findUnique.mockResolvedValue(marked);
    db.botsAiProvider.findMany.mockResolvedValueOnce([{ ...myKey, settings: marked.settings, refusedBricks: marked.refusedBricks }]);
    const body = await (await get('botId=guide')).json();
    expect(body.currentKey.refusedReplies).toBe(0);
    expect(body.keys[0].refusedReplies).toBe(0);
    // Its only model is marked: it replies on none of this key's, so none is named
    expect(body.currentKey).toMatchObject({ model: null, output: null, supportsVision: null });
  });

  it('lists the key’s check model among its Vision models for a bot on another model, as the server uses it for images (#575)', async () => {
    // The check model sees; the bot runs on one that doesn't, so images go to the check model on the same key
    db.bot.findUnique.mockResolvedValue({ id: 'guide', roomId: 'room-1', aiProviderRef: 'key-1', aiModel: 'text-only', createdBy: { id: 'mishari', name: 'Mishari' } });
    db.botsAiProvider.findUnique.mockResolvedValue({ providerId: 'key-1', name: 'My LM Studio', ownerId: 'mishari', settings: { kind: 'lmstudio', modelFacts: { 'text-only': { vision: false } } }, model: 'sees-all', supportsVision: true, lends: [] });
    const body = await (await get('botId=guide')).json();
    expect(body.currentKey).toMatchObject({ model: 'text-only', supportsVision: false, visionModels: ['sees-all'] });
  });

  it('says when the key is down and what its bots do meanwhile, so the picker can say Universe AI answers', async () => {
    db.bot.findUnique.mockResolvedValue({ id: 'guide', roomId: 'room-1', aiProviderRef: 'key-1', createdBy: { id: 'mishari', name: 'Mishari' } });
    db.botsAiProvider.findUnique.mockResolvedValue({ providerId: 'key-1', name: 'My DeepSeek', ownerId: 'mishari', downSince: new Date(), ifDown: 'stop', lends: [] });
    db.botsAiProvider.findMany.mockResolvedValueOnce([{ ...myKey, downSince: new Date(), ifDown: 'universe-ai' }]);
    const body = await (await get('botId=guide')).json();
    expect(body.currentKey).toMatchObject({ status: 'down', ifDown: 'stop' });
    expect(body.keys[0]).toMatchObject({ status: 'down', ifDown: 'universe-ai' });
  });

  it('offers nobody the server’s providers, a super admin included: a bot runs on Universe AI or a lent key (game #1446)', async () => {
    (getSessionUser as jest.Mock).mockResolvedValue({ ...mishari, isSuperAdmin: true });
    db.botsAiProvider.findMany.mockResolvedValueOnce([]); // their keys
    const body = await (await get('roomId=11111111-1111-1111-1111-111111111111')).json();
    expect(body.providers).toBeNull();
    // Only their own keys are looked up, never the server's providers
    expect(db.botsAiProvider.findMany).toHaveBeenCalledTimes(1);
    expect(db.botsAiProvider.findMany.mock.calls[0][0].where).not.toEqual({ ownerId: null });
  });

  it('refuses someone who cannot manage bots in the room, and says Universe AI is unavailable when it is', async () => {
    (canManageBots as jest.Mock).mockResolvedValue(false);
    expect((await get('roomId=11111111-1111-1111-1111-111111111111')).status).toBe(403);
    (canManageBots as jest.Mock).mockResolvedValue(true);
    db.botsAiProvider.findFirst.mockResolvedValue(null);
    expect((await (await get('roomId=11111111-1111-1111-1111-111111111111')).json()).universeAi).toEqual({ available: false, model: null, supportsVision: null, limits: { reply: 32000, steps: 30 } });
  });

  it('holds a bot to its own Manage rules: room-level Manage bots alone does not show whose key it runs on', async () => {
    db.bot.findUnique.mockResolvedValue({ id: 'sam', roomId: 'room-1', aiProviderRef: 'key-m', createdById: 'maker', createdBy: { id: 'maker', name: 'Mishari' } });
    db.botsAiProvider.findUnique.mockResolvedValue({ providerId: 'key-m', name: 'Mishari’s Claude', ownerId: 'maker', lends: [] });
    (canManageThisBot as jest.Mock).mockResolvedValue(false);
    const response = await get('botId=sam');
    expect(response.status).toBe(403);
    expect(JSON.stringify(await response.json())).not.toContain('Claude');
    expect(canManageThisBot).toHaveBeenCalledWith('mishari', null, { id: 'sam', createdById: 'maker', roomId: 'room-1', ownerId: null, deletedAt: null }, { creatorPasses: false });
    expect(db.botsAiProvider.findUnique).not.toHaveBeenCalled();
  });

  it('is "not found" for a bot or room that is not there', async () => {
    db.bot.findUnique.mockResolvedValue(null);
    expect((await get('botId=nope')).status).toBe(404);
    db.room.findUnique.mockResolvedValue(null);
    expect((await get('roomId=11111111-1111-1111-1111-111111111111')).status).toBe(404);
  });
});

describe('GET /api/me/bot-ai: longest reply and steps (#666)', () => {
  it('says each choice’s longest reply and steps: Universe AI’s from the super admin, a key’s from its owner', async () => {
    db.appSetting.findUnique.mockResolvedValue({ key: 'bot-limits', value: { universeAi: { reply: 16000, steps: 20 } } });
    db.botsAiProvider.findMany.mockResolvedValueOnce([{ ...myKey, replyLimits: { reply: 64000 } }]);
    const body = await (await get('roomId=11111111-1111-1111-1111-111111111111')).json();
    expect(body.universeAi.limits).toEqual({ reply: 16000, steps: 20 });
    expect(body.keys[0].limits).toEqual({ reply: 64000, steps: 30 });
  });

  it('says the limits of someone else’s key the bot is on, so its page offers only lower ones', async () => {
    db.bot.findUnique.mockResolvedValue({ id: 'b1', roomId: 'r1', aiProviderRef: 'key-9', aiModel: null, behaviorConfig: {}, createdById: 'khalid', createdBy: { id: 'khalid', name: 'Khalid' } });
    db.botsAiProvider.findUnique.mockResolvedValue({ providerId: 'key-9', name: 'Khalid key', ownerId: 'khalid', settings: {}, model: 'm', supportsVision: false, downSince: null, ifDown: null, replyLimits: { steps: 8 }, lends: [] });
    const body = await (await get('botId=b1')).json();
    expect(body.currentKey.limits).toEqual({ reply: 32000, steps: 8 });
  });
});

describe('GET /api/me/bot-ai: where the bot’s images go', () => {
  const botWith = (behaviorConfig: unknown) => ({ id: 'guide', roomId: 'room-1', aiProviderRef: 'key-1', behaviorConfig, createdById: 'mishari', createdBy: { id: 'mishari', name: 'Mishari' } });

  it('says nothing is picked when nothing is saved', async () => {
    db.bot.findUnique.mockResolvedValue(botWith({ behaviorType: 'idle' }));
    expect((await (await get('botId=guide')).json()).vision).toEqual({ saved: null, savedKey: null });
  });

  it('gives what is saved, and for Another model the key’s name and that it can be used', async () => {
    db.bot.findUnique.mockResolvedValue(botWith({ vision: { choice: 'another', keyId: 'key-1', model: 'deepseek-v4-flash-vision-exp' } }));
    db.botsAiProvider.findUnique.mockResolvedValue({ ...myKey, ownerId: 'mishari', downSince: null, ifDown: 'universe-ai' });
    (checkKeyForBot as jest.Mock).mockResolvedValue({ ok: true });
    const body = await (await get('botId=guide')).json();
    expect(body.vision).toEqual({ saved: { choice: 'another', keyId: 'key-1', model: 'deepseek-v4-flash-vision-exp' }, savedKey: { name: 'My DeepSeek', problem: null } });
  });

  it('names someone else’s key picked for images by whose it is, never by its own name (#709)', async () => {
    db.bot.findUnique.mockResolvedValue(botWith({ vision: { choice: 'another', keyId: 'key-1', model: 'deepseek-v4-flash-vision-exp' } }));
    (getSessionUser as jest.Mock).mockResolvedValue({ ...mishari, id: 'a-manager', name: 'Nora' });
    db.botsAiProvider.findUnique.mockResolvedValue({ ...myKey, name: 'Secret project', ownerId: 'mishari', downSince: null, ifDown: 'universe-ai' });
    db.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === 'mishari' ? { name: 'Mishari' } : { id: 'a-manager', name: 'Nora' }));
    (checkKeyForBot as jest.Mock).mockResolvedValue({ ok: true });
    const body = await (await get('botId=guide')).json();
    expect(body.vision.savedKey).toEqual({ name: 'Mishari’s DeepSeek', problem: null });
    expect(JSON.stringify(body)).not.toContain('Secret project');
  });

  it('says why the key picked for images can’t be used: Down, or taken away', async () => {
    const pick = { vision: { choice: 'another', keyId: 'key-1', model: 'deepseek-v4-flash-vision-exp' } };
    (checkKeyForBot as jest.Mock).mockResolvedValue({ ok: true });
    db.bot.findUnique.mockResolvedValue(botWith(pick));
    db.botsAiProvider.findUnique.mockResolvedValue({ ...myKey, ownerId: 'mishari', downSince: new Date(), ifDown: 'universe-ai' });
    expect((await (await get('botId=guide')).json()).vision.savedKey).toEqual({ name: 'My DeepSeek', problem: 'down' });
    db.botsAiProvider.findUnique.mockResolvedValue(null);
    expect((await (await get('botId=guide')).json()).vision.savedKey).toEqual({ name: 'A key that was removed', problem: 'gone' });
  });

  it('ignores a saved pick it can’t read', async () => {
    db.bot.findUnique.mockResolvedValue(botWith({ vision: { choice: 'another' } }));
    expect((await (await get('botId=guide')).json()).vision).toEqual({ saved: null, savedKey: null });
  });
});
