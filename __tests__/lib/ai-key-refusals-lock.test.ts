import { lockKeysOfRun, replaceCheckModelOfKey } from '@/lib/ai-key-refusals';
import { prisma } from '@/lib/db';

jest.mock('@/lib/db', () => {
  const prisma: Record<string, unknown> = { bot: { findUnique: jest.fn(), findMany: jest.fn(async () => [{ id: 'follower' }]), updateMany: jest.fn() }, botsAiProvider: { updateMany: jest.fn() }, $executeRaw: jest.fn() };
  prisma.$transaction = jest.fn((run: (tx: unknown) => unknown) => run(prisma));
  return { prisma };
});

// The rows taken for a save of a Brick: its run's keys, and the owner's own key it runs on and the owner's own key a model was checked on, never someone else's
describe('lockKeysOfRun', () => {
  const take = async (...args: [string, string | null | undefined, string | undefined, (string | null)?]) => {
    const $queryRaw = jest.fn(async () => []);
    await lockKeysOfRun(args[0], { $queryRaw } as never, args[1], args[2], args[3]);
    return $queryRaw.mock.calls[0] as unknown as [TemplateStringsArray | { sql: string; values: unknown[] }, ...unknown[]];
  };
  const textOf = (call: Awaited<ReturnType<typeof take>>) => (Array.isArray(call[0]) ? (call[0] as unknown as string[]).join('?') : String((call[0] as { sql: string }).sql));
  const valuesOf = (call: Awaited<ReturnType<typeof take>>) => (Array.isArray(call[0]) ? call.slice(1) : (call[0] as { values: unknown[] }).values);

  it('names the Brick, the key it runs on, the key a model was checked on and the owner, in key order', async () => {
    const call = await take('brick-1', 'key-now', 'owner-1', 'key-checked');
    expect(valuesOf(call)).toEqual(['brick-1', 'key-now', 'key-checked', 'owner-1']);
    expect(textOf(call)).toContain('ORDER BY "provider_id" FOR UPDATE');
  });

  it('takes the two keys only when they are the owner\'s own', async () => {
    const text = textOf(await take('brick-1', 'key-now', 'owner-1', 'key-checked'));
    expect(text).toMatch(/\("provider_id" = \S+ OR "provider_id" = \S+\) AND "owner_id" = /);
  });

  it('names no key at all when none is given', async () => {
    expect(valuesOf(await take('brick-1', undefined, undefined))).toEqual(['brick-1', '', '', '']);
  });
});

// CodeRabbit on ebfe8171: the shared default is replaced only on the configuration its models were asked with
describe('replaceCheckModelOfKey', () => {
  const db = prisma as unknown as { botsAiProvider: { updateMany: jest.Mock }; bot: { findMany: jest.Mock; updateMany: jest.Mock } };
  const key = { providerId: 'key-1', ownerId: 'maker', model: 'old', endpoint: 'https://api.openai.com/v1', apiKeyEncrypted: 'enc', settings: { kind: 'openai' } };
  beforeEach(() => { db.botsAiProvider.updateMany.mockReset(); db.bot.findMany.mockClear(); db.bot.updateMany.mockClear(); });

  it('names the model, the address, the secret and the kind it was read with', async () => {
    db.botsAiProvider.updateMany.mockResolvedValue({ count: 1 });
    await replaceCheckModelOfKey(key, 'new', {});
    expect(db.botsAiProvider.updateMany.mock.calls[0][0].where).toEqual({
      providerId: 'key-1', ownerId: { not: null }, model: 'old', endpoint: 'https://api.openai.com/v1', apiKeyEncrypted: 'enc', settings: { path: ['kind'], equals: 'openai' },
    });
    expect(db.bot.findMany).toHaveBeenCalled();
  });

  it('a key with no address or secret is matched as having none', async () => {
    db.botsAiProvider.updateMany.mockResolvedValue({ count: 0 });
    await replaceCheckModelOfKey({ ...key, endpoint: null, apiKeyEncrypted: null, settings: {} }, 'new', {});
    expect(db.botsAiProvider.updateMany.mock.calls[0][0].where).toEqual({ providerId: 'key-1', ownerId: { not: null }, model: 'old', endpoint: null, apiKeyEncrypted: null });
  });

  it('forgets nobody’s run when the key was edited meanwhile (no row matched)', async () => {
    db.botsAiProvider.updateMany.mockResolvedValue({ count: 0 });
    expect(await replaceCheckModelOfKey(key, 'new', {})).toBe(0);
    expect(db.bot.findMany).not.toHaveBeenCalled();
    expect(db.bot.updateMany).not.toHaveBeenCalled();
  });
});
