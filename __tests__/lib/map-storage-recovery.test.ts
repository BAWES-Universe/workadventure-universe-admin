import { patchWamMapUrl } from '@/lib/map-storage';

afterEach(() => jest.restoreAllMocks());

const switchMap = () => patchWamMapUrl('https://storage.example.test', 'u/w/r/map.wam', 'new.tmj', 'test', 19_000);

it('reserves a readback after lock contention and a PATCH timeout', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(16_000);
  const timer = jest.spyOn(AbortSignal, 'timeout');
  jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
    if (init?.method === 'PATCH') {
      clock.mockReturnValue(16_000 + timer.mock.calls.at(-1)![0]);
      throw new DOMException('Timed out', 'TimeoutError');
    }
    return Response.json({ mapUrl: 'new.tmj' });
  });
  await expect(switchMap()).resolves.toBe(true);
  expect(jest.mocked(fetch).mock.calls.map(([, init]) => init?.method)).toEqual(['HEAD', 'PATCH', 'GET']);
  expect(timer).toHaveBeenLastCalledWith(1_000);
});

it('declines the switch when only the readback reserve remains', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(18_000);
  jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
  await expect(switchMap()).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ method: 'HEAD' }));
});

it.each([200, 503])('seeds both catalogs without claiming a default room on HEAD %i', async status => {
  jest.replaceProperty(process, 'env', {
    ...process.env, PUBLIC_MAP_STORAGE_URL: 'https://storage.example.test', MAP_STORAGE_API_TOKEN: 'test',
    PLAY_URL: 'https://play.example.test',
  });
  jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status }));
  const provisional = { $queryRaw: async () => [{ id: 'w' }], $executeRaw: async () => 1, room: { create: jest.fn(async () => ({ id: 'new-room' })) } };
  const commit = jest.fn();
  const template = jest.fn();
  const avatars = jest.fn();
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const db = {
    universe: {
      findUnique: async () => status === 200 ? { slug: 'default', worlds: [{ id: 'w', slug: 'default', rooms: [] }] } : null,
      create: async () => ({ id: 'u', slug: 'default' }),
    },
    user: { findFirst: async () => ({ id: 'system' }) },
    world: { create: async () => ({ id: 'w', slug: 'default' }) },
    $transaction: async (run: (tx: typeof provisional) => Promise<unknown>) => {
      const result = await run(provisional);
      commit();
      return result;
    },
    roomTemplateCategory: { findMany: async () => [], upsert: jest.fn(), findUnique: async () => ({ id: 'category' }) },
    roomTemplate: { upsert: template, findUnique: async () => ({ id: 'template' }) },
    roomTemplateMap: { findUnique: async () => null, create: jest.fn() },
    $disconnect: finish,
  };
  jest.doMock('@prisma/client', () => ({ PrismaClient: jest.fn(() => db) }));
  jest.doMock('@prisma/adapter-pg', () => ({ PrismaPg: jest.fn() }));
  jest.doMock('pg', () => ({ Pool: jest.fn() }));
  jest.doMock('@/prisma/seed-avatar-catalog', () => ({ main: avatars }));
  const exitCode = process.exitCode;
  let failed: typeof process.exitCode;
  try {
    await jest.isolateModulesAsync(async () => {
      await import('@/prisma/seed');
      await done;
    });
    failed = process.exitCode;
  } finally {
    process.exitCode = exitCode ?? 0;
  }
  // A taken address stays taken. A storage failure must fail the run, after the catalogs, so it is run again.
  expect(failed === 1).toBe(status === 503);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/default/default/default/map.wam'), expect.objectContaining({ method: 'HEAD' }));
  expect(provisional.room.create).toHaveBeenCalledTimes(1);
  expect(commit).not.toHaveBeenCalled();
  expect(template).toHaveBeenCalled();
  expect(avatars).toHaveBeenCalled();
});
