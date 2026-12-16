import { lockKeysOfRun } from '@/lib/ai-key-refusals';

jest.mock('@/lib/db', () => ({ prisma: { bot: { findUnique: jest.fn() } } }));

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
