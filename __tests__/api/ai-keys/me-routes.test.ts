import { NextRequest } from 'next/server';
import { GET } from '@/app/api/me/ai-keys/route';
import { DELETE } from '@/app/api/me/ai-keys/[id]/route';
import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { moveBotsOffKey } from '@/lib/ai-key-lend';
import { clearDownNotice } from '@/lib/ai-key-health';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: {
    brickMember: { findMany: jest.fn(async () => []) },
    botsAiProvider: { findMany: jest.fn(), findFirst: jest.fn(), deleteMany: jest.fn() },
    botsAiUsage: { groupBy: jest.fn() },
    aiKeyLend: { findMany: jest.fn(async () => []) },
    bot: { findMany: jest.fn(async () => []) },
    // The keys and the owner's Bricks are read in one snapshot: the queries are already started, so the array resolves as it is
    $transaction: jest.fn(async (queries: Promise<unknown>[]) => Promise.all(queries)),
  },
}));
jest.mock('@/lib/ai-key-lend', () => ({ moveBotsOffKey: jest.fn(async () => ({ count: 0, universes: [] })) }));
jest.mock('@/lib/ai-key-health', () => ({ ...jest.requireActual('@/lib/ai-key-health'), clearDownNotice: jest.fn(async () => undefined) }));

const provider = prisma.botsAiProvider as unknown as Record<'findMany' | 'findFirst' | 'deleteMany', jest.Mock>;
const usage = prisma.botsAiUsage as unknown as { groupBy: jest.Mock };
const lendRows = (prisma as unknown as { aiKeyLend: { findMany: jest.Mock } }).aiKeyLend;
const botRows = (prisma as unknown as { bot: { findMany: jest.Mock } }).bot;
const alice = { id: 'user-a', uuid: 'uuid-a', email: 'a@example.com', name: 'A', tags: [], isSuperAdmin: false };

const row = {
  providerId: 'key-1', name: 'My DeepSeek', model: 'deepseek-v4-flash', endpoint: 'https://api.deepseek.com', refusedBricks: {} as Record<string, number>,
  apiKeyLast4: '4f2a', settings: { kind: 'deepseek' }, createdAt: new Date('2026-10-19T00:00:00Z'),
  // Fields a leak would come from: the list must never copy them out.
  apiKeyEncrypted: 'iv:tag:secret',
};

const list = () => GET(new NextRequest('http://localhost:3333/api/me/ai-keys'));
const revoke = (id: string) => DELETE(new NextRequest(`http://localhost:3333/api/me/ai-keys/${id}`, { method: 'DELETE' }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  jest.clearAllMocks();
  (getSessionUser as jest.Mock).mockResolvedValue(alice);
});

describe('GET /api/me/ai-keys', () => {
  it('needs a signed-in user', async () => {
    (getSessionUser as jest.Mock).mockResolvedValue(null);
    expect((await list()).status).toBe(401);
  });

  it('lists the facts saved on a key, and only the well-formed ones', async () => {
    provider.findMany.mockResolvedValue([
      { ...row, settings: { kind: 'deepseek', caps: { tools: false, vision: 'yes', context: 64000, secret: 'x' } } },
      { ...row, providerId: 'key-2', settings: { kind: 'deepseek', caps: 'nope' } },
    ]);
    usage.groupBy.mockResolvedValue([]);
    const body = await (await list()).json();
    expect(body.keys.map((key: { caps: unknown }) => key.caps)).toEqual([{ tools: false, context: 64000 }, {}]);
  });

  it('reads the keys and the owner\'s Bricks in ONE repeatable-read snapshot, so a model saved between two reads never shows the new model with the count the save just cleared', async () => {
    provider.findMany.mockResolvedValue([{ ...row, refusedBricks: { 'brick-1': 3 } }]);
    botRows.findMany.mockResolvedValue([{ id: 'brick-1', name: 'Sam', aiProviderRef: 'key-1', aiModel: null }]);
    usage.groupBy.mockResolvedValue([]);
    await list();
    const transaction = (prisma as unknown as { $transaction: jest.Mock }).$transaction;
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(transaction.mock.calls[0][0]).toHaveLength(2);
    expect(transaction.mock.calls[0][1]).toEqual({ isolationLevel: 'RepeatableRead' });
  });

  it('offers no "nothing moves" buttons for a Brick whose own model is marked Not working: it replies on another', async () => {
    provider.findMany.mockResolvedValue([{ ...row, refusedBricks: { 'brick-1': 3, 'brick-2': 3 }, settings: { kind: 'deepseek', refusedModels: { 'deepseek-v4-pro': '2026-12-25T00:00:00.000Z' } } }]);
    botRows.findMany.mockResolvedValue([
      { id: 'brick-1', name: 'Moved', aiProviderRef: 'key-1', aiModel: 'deepseek-v4-pro' },
      { id: 'brick-2', name: 'Sam', aiProviderRef: 'key-1', aiModel: null },
    ]);
    usage.groupBy.mockResolvedValue([]);
    const body = await (await list()).json();
    expect(body.keys[0].bricks.map((brick: { id: string }) => brick.id)).toEqual(['brick-2']);
    expect(body.keys[0].refusedReplies).toBe(3);
  });

  it.each([
    ['names the model its Bricks reply with meanwhile', { own: ['deepseek-v4-pro'], lend: null, inUniverse: ['deepseek-v4-pro', null] }, 'deepseek-v4-flash'],
    ['names none when no Brick is set to the model that is not working', { own: [null], lend: null, inUniverse: [] }, null],
    ['names none when a universe’s Bricks may use nothing that works', { own: [], lend: ['deepseek-v4-pro'], inUniverse: ['deepseek-v4-pro'] }, null],
    ['names none when people a lend reaches could use nothing that works', { own: ['deepseek-v4-pro'], lend: ['deepseek-v4-pro'], inUniverse: [] }, null],
    ['names none when two universes’ Bricks reply with different ones', { own: ['deepseek-v4-pro'], lend: ['deepseek-v4-pro', 'deepseek-v4-lite'], inUniverse: ['deepseek-v4-pro'] }, null],
  ])('with a model not working %s', async (_name, { own, lend, inUniverse }, expected) => {
    provider.findMany.mockResolvedValue([{ ...row, settings: { kind: 'deepseek', refusedModels: { 'deepseek-v4-pro': '2026-12-25T00:00:00.000Z' } } }]);
    lendRows.findMany.mockResolvedValue([{ providerId: 'key-1', models: lend, universe: { id: 'u1', name: 'One', ownerId: 'user-a' } }] as never);
    const brick = (aiModel: string | null, i: number) => ({ id: `b${i}`, name: `B${i}`, aiProviderRef: 'key-1', aiModel, room: { world: { universeId: 'u1' } } });
    botRows.findMany.mockImplementation((async ({ where }: { where: { ownerId?: string } }) => (where.ownerId ? own : inUniverse).map(brick)) as never);
    usage.groupBy.mockResolvedValue([]);
    const body = await (await list()).json();
    expect(body.keys[0].repliesWith).toBe(expected);
    lendRows.findMany.mockResolvedValue([]);
    botRows.findMany.mockReset();
    botRows.findMany.mockResolvedValue([]);
  });

  it('says how many models a key has when the provider last listed them, and nothing for a key not counted yet (#575)', async () => {
    provider.findMany.mockResolvedValue([
      { ...row, settings: { kind: 'deepseek', modelCount: 3 } },
      { ...row, providerId: 'key-2', settings: { kind: 'deepseek', modelCount: 'many' } },
      { ...row, providerId: 'key-3' },
    ]);
    usage.groupBy.mockResolvedValue([]);
    const body = await (await list()).json();
    expect(body.keys.map((key: { modelCount: unknown }) => key.modelCount)).toEqual([3, null, null]);
  });

  it('lists only the caller’s keys, with this month’s use, and never a key', async () => {
    provider.findMany.mockResolvedValue([row]);
    usage.groupBy.mockResolvedValue([
      { providerId: 'key-1', error: false, _sum: { apiCalls: 12, tokensUsed: 3000 } },
      { providerId: 'key-1', error: true, _sum: { apiCalls: 2, tokensUsed: 400 } },
    ]);
    const response = await list();
    expect(provider.findMany.mock.calls[0][0].where).toEqual({ ownerId: 'user-a' });
    // Failed replies are not counted as replies, though the tokens they used on the key are (both are in the figures below).
    // Nor is the check of a message sent mid-reply: it is grouped apart here, and left out of each Brick's count
    expect(usage.groupBy.mock.calls[0][0]).toMatchObject({ by: ['providerId', 'error', 'midReplyCheck'], where: { providerId: { in: ['key-1'] } } });
    expect(usage.groupBy.mock.calls[1][0]).toMatchObject({ where: { error: false, midReplyCheck: false } });
    const body = await response.json();
    expect(body.keys).toEqual([{
      id: 'key-1', name: 'My DeepSeek', kind: 'deepseek', kindLabel: 'DeepSeek', model: 'deepseek-v4-flash', modelCount: null, modelsFine: 1, caps: {}, address: null,
      last4: '4f2a', month: { replies: 12, tokens: 3400 }, lentTo: [], createdAt: '2026-10-19T00:00:00.000Z',
      status: 'working', downSince: null, downReason: null, refusedReplies: 0, bricks: [], yourChats: [], notWorking: [], repliesWith: null, ifDown: 'universe-ai',
      limits: { reply: 32000, steps: 30, continue: 2, memory: 20, read: 50000, wait: 60, recentFiles: 5, results: 10, part: 8000, room: 80000 },
    }]);
    expect(JSON.stringify(body)).not.toContain('secret');
  });

  it('says where a key is lent and which bots run on it there, with their replies this month', async () => {
    provider.findMany.mockResolvedValue([row]);
    usage.groupBy.mockImplementation(async ({ by }: { by: string[] }) =>
      by.includes('botId')
        ? [{ providerId: 'key-1', botId: 'b1', _sum: { apiCalls: 1240 } }]
        : [{ providerId: 'key-1', _sum: { apiCalls: 1240, tokensUsed: 412000 } }]);
    lendRows.findMany.mockResolvedValue([
      { providerId: 'key-1', models: null, universe: { id: 'bawes', name: 'BAWES Universe', ownerId: 'someone-else' } },
      { providerId: 'key-1', models: ['deepseek-v4-pro'], universe: { id: 'sandbox', name: 'Sandbox Universe', ownerId: 'user-a' } },
    ]);
    botRows.findMany.mockResolvedValue([
      { id: 'b1', name: 'Sam', aiProviderRef: 'key-1', aiModel: null, room: { world: { universeId: 'bawes' } } },
      { id: 'b2', name: 'Elsewhere', aiProviderRef: 'key-1', room: { world: { universeId: 'not-lent-here' } } },
    ]);
    const [key] = (await (await list()).json()).keys;
    expect(key.lentTo).toEqual([
      // A bot with no model of its own replies with the key's check model; a lend with a list says which models it allows (#575)
      { universeId: 'bawes', universeName: 'BAWES Universe', ownedByYou: false, models: null, bots: [{ id: 'b1', name: 'Sam', replies: 1240, model: row.model, output: null }] },
      { universeId: 'sandbox', universeName: 'Sandbox Universe', ownedByYou: true, models: ['deepseek-v4-pro'], bots: [] },
    ]);
    // Only this key's lends and bots are read
    expect(lendRows.findMany.mock.calls[0][0].where).toEqual({ providerId: { in: ['key-1'] } });
    expect(botRows.findMany.mock.calls.map((call) => call[0].where).find((where) => !where.ownerId)).toEqual({ aiProviderRef: { in: ['key-1'] } });
    lendRows.findMany.mockResolvedValue([]);
    botRows.findMany.mockResolvedValue([]);
    usage.groupBy.mockReset();
  });

  it('says refusing for the Brick each run belongs to: its own count, from its third, never another Brick’s (nor a deleted or moved one)', async () => {
    provider.findMany.mockResolvedValue([
      { ...row, refusedBricks: { 'brick-1': 3, 'brick-2': 1 } },
      { ...row, providerId: 'key-2', refusedBricks: { 'brick-1': 5 }, downSince: new Date('2026-12-08T10:00:00Z'), downReason: 'rejected' },
      // A run of a bot the owner no longer has on the key: nothing is left to fix, so it does not say "Refusing"
      { ...row, providerId: 'key-3', refusedBricks: { 'gone-bot': 4 } },
      { ...row, providerId: 'key-4', refusedBricks: { 'brick-3': 7, 'brick-4': 3 } },
    ]);
    usage.groupBy.mockResolvedValue([]);
    botRows.findMany.mockImplementation(async ({ where }: { where: { ownerId?: string } }) =>
      where.ownerId
        ? [
            { id: 'brick-1', name: 'Mishari’s Brick', aiProviderRef: 'key-1', aiModel: 'gpt-6.2-sol' },
            { id: 'brick-2', name: 'Plain', aiProviderRef: 'key-1', aiModel: null },
            { id: 'brick-1', name: 'Mishari’s Brick', aiProviderRef: 'key-2', aiModel: null },
            { id: 'brick-3', name: 'Third', aiProviderRef: 'key-4', aiModel: null },
            { id: 'brick-4', name: 'Fourth', aiProviderRef: 'key-4', aiModel: null },
          ]
        : []);
    const body = await (await list()).json();
    // The count is the Brick's own: 3 here, not the sum of its neighbours' runs
    expect(body.keys.map((key: { refusedReplies: number }) => key.refusedReplies)).toEqual([3, 0, 0, 7]);
    // Brick 2 was refused once: the buttons are not offered for it
    expect(body.keys[0].bricks).toEqual([{ id: 'brick-1', name: 'Mishari’s Brick', model: 'gpt-6.2-sol' }]);
    expect(body.keys[1].bricks).toEqual([]);
    expect(body.keys[2].bricks).toEqual([]);
    expect(body.keys[3].bricks.map((brick: { id: string }) => brick.id)).toEqual(['brick-3', 'brick-4']);
    // Only this person's own live Bricks are asked for, in the same snapshot as the keys (so the filter to their keys is made on what was read)
    const asked = botRows.findMany.mock.calls.map((call) => call[0].where).find((where) => where.ownerId);
    expect(asked).toEqual({ ownerId: 'user-a', aiProviderRef: { not: null }, deletedAt: null });
    botRows.findMany.mockReset();
    botRows.findMany.mockResolvedValue([]);
  });

  it('shows only the host of an own-computer key, never its path or query', async () => {
    provider.findMany.mockResolvedValue([{ ...row, name: 'My LM Studio', endpoint: 'https://lm.example.com/private/path?token=x', apiKeyLast4: null, settings: { kind: 'lmstudio' } }]);
    usage.groupBy.mockResolvedValue([]);
    const [key] = (await (await list()).json()).keys;
    expect(key.address).toBe('lm.example.com');
    expect(key.month).toEqual({ replies: 0, tokens: 0 });
  });

  it('answers with an empty list, with no usage lookup, for someone with no keys', async () => {
    provider.findMany.mockResolvedValue([]);
    expect(await (await list()).json()).toEqual({ keys: [] });
    expect(usage.groupBy).not.toHaveBeenCalled();
  });

  it('says so when it fails, never an empty list', async () => {
    provider.findMany.mockRejectedValue(new Error('db down'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect((await list()).status).toBe(500);
    spy.mockRestore();
  });
});

describe('DELETE /api/me/ai-keys/:id', () => {
  it('needs a signed-in user', async () => {
    (getSessionUser as jest.Mock).mockResolvedValue(null);
    expect((await revoke('key-1')).status).toBe(401);
    expect(provider.deleteMany).not.toHaveBeenCalled();
  });

  it('revokes the caller’s own key, matching on owner so no one else’s can go', async () => {
    provider.findFirst.mockResolvedValue({ providerId: 'key-1' });
    provider.deleteMany.mockResolvedValue({ count: 1 });
    const response = await revoke('key-1');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'revoked', moved: 0 });
    expect(provider.findFirst).toHaveBeenCalledWith({ where: { providerId: 'key-1', ownerId: 'user-a' }, select: { providerId: true } });
    expect(provider.deleteMany).toHaveBeenCalledWith({ where: { providerId: 'key-1', ownerId: 'user-a' } });
  });

  it('moves the bots on the key to Universe AI before it is deleted, and says how many', async () => {
    provider.findFirst.mockResolvedValue({ providerId: 'key-1' });
    provider.deleteMany.mockResolvedValue({ count: 1 });
    const order: string[] = [];
    (moveBotsOffKey as jest.Mock).mockImplementationOnce(async () => {
      order.push('moved');
      return { count: 2, universes: [] };
    });
    provider.deleteMany.mockImplementationOnce(async () => {
      order.push('deleted');
      return { count: 1 };
    });
    const response = await revoke('key-1');
    expect(await response.json()).toEqual({ status: 'revoked', moved: 2 });
    expect(order).toEqual(['moved', 'deleted']);
    expect(moveBotsOffKey).toHaveBeenCalledWith('key-1', { actor: { id: 'user-a', name: 'A' }, why: 'revoked' });
  });

  it('dismisses the key’s "is down" notice when the key is revoked, and still revokes if that fails', async () => {
    provider.findFirst.mockResolvedValue({ providerId: 'key-1' });
    provider.deleteMany.mockResolvedValue({ count: 1 });
    expect((await revoke('key-1')).status).toBe(200);
    expect(clearDownNotice).toHaveBeenCalledWith('user-a', 'key-1');
    (clearDownNotice as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await revoke('key-1');
    quiet.mockRestore();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'revoked', moved: 0 });
  });

  it('gives the same "not found" for someone else’s key and for a server provider, and moves nothing', async () => {
    provider.findFirst.mockResolvedValue(null);
    expect((await revoke('key-of-bob')).status).toBe(404);
    expect((await revoke('deepseek-flash')).status).toBe(404);
    expect(moveBotsOffKey).not.toHaveBeenCalled();
    expect(provider.deleteMany).not.toHaveBeenCalled();
  });
});
