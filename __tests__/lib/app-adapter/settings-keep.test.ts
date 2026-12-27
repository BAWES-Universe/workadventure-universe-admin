/** What a super admin changed is kept in memory for a few seconds; a read that was under way when a save forgot it is never kept. */
const findUnique = jest.fn();
jest.mock('@/lib/db', () => ({ prisma: { appSetting: { findUnique: (...args: unknown[]) => findUnique(...args) } } }));

import { forgetOverrides, keepOverridesForTests, readOverrides } from '@/lib/app-adapter/settings';

const saved = (apps: Record<string, unknown>) => ({ value: { apps } });

beforeEach(() => {
  findUnique.mockReset();
  forgetOverrides();
  keepOverridesForTests(10_000);
});
afterAll(() => keepOverridesForTests(0));

describe('the Apps a super admin changed, kept in memory', () => {
  it('keeps a read for a few seconds', async () => {
    findUnique.mockResolvedValue(saved({ slack: { enabled: false } }));
    await readOverrides();
    await readOverrides();
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('does not keep a read that was under way when a save forgot it, so the saved setup is used at once', async () => {
    let finish!: (value: unknown) => void;
    findUnique.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const stale = readOverrides();
    // The save lands and forgets while the older read is still waiting for the database
    forgetOverrides();
    finish(saved({}));
    expect((await stale).size).toBe(0);
    // The next read asks again and sees the saved setup
    findUnique.mockResolvedValueOnce(saved({ buffer: { authConfigId: 'ac_new' } }));
    expect((await readOverrides()).get('buffer')).toEqual({ authConfigId: 'ac_new' });
    expect(findUnique).toHaveBeenCalledTimes(2);
    // And that one is kept
    await readOverrides();
    expect(findUnique).toHaveBeenCalledTimes(2);
  });
});
