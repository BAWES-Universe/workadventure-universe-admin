import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { FILE_KEYS, FILE_CEILINGS, FILE_DEFAULTS, allowedFileValue } from '@/lib/file-limit-values';
import { GET as publicRead, OPTIONS as publicOptions } from '@/app/api/file-limits/route';
import { GET, PATCH } from '@/app/api/admin/file-limits/route';
import { forgetRecentFileValues } from '@/lib/file-limits';

let mockOwner = true;
jest.mock('@/lib/auth-session', () => ({ getSessionUser: async () => ({ id: 'test', email: 'test@example.test' }) }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: () => mockOwner }));

const PLAY = 'https://play.example';
// Jest gives each test file its own copy of the environment
process.env.NEXT_PUBLIC_PLAY_URL = PLAY;
delete process.env.CORS_ALLOWED_ORIGINS;
const getPublic = (origin?: string) => publicRead(new NextRequest('https://orbit.test/api/file-limits', origin ? { headers: { Origin: origin } } : {}));
const read = () => GET(new NextRequest('https://orbit.test/api/admin/file-limits'));
const write = (body: unknown) => PATCH(new NextRequest('https://orbit.test/api/admin/file-limits', { method: 'PATCH', body: JSON.stringify(body) }));
const db = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

describe('the public numbers answer a browser only through the one CORS rule', () => {
  it('answers the preflight with a grant for the game only, uncached', async () => {
    const allowed = await publicOptions(new NextRequest('https://orbit.test/api/file-limits', { method: 'OPTIONS', headers: { Origin: PLAY } }));
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe(PLAY);
    expect(allowed.headers.get('Access-Control-Allow-Methods')).toBe('GET, OPTIONS');
    expect(allowed.headers.get('Vary')).toBe('Origin');
    expect(allowed.headers.get('Cache-Control')).toBe('no-store');
    const other = await publicOptions(new NextRequest('https://orbit.test/api/file-limits', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }));
    expect(other.status).toBe(204);
    expect(other.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(other.headers.get('Vary')).toBe('Origin');
    expect(other.headers.get('Cache-Control')).toBe('no-store');
  });
});

it.each(FILE_KEYS)('validates default, exact ceiling and one more for %s', key => {
  expect(allowedFileValue(key, FILE_DEFAULTS[key])).toBe(true);
  expect(allowedFileValue(key, FILE_CEILINGS[key])).toBe(true);
  expect(allowedFileValue(key, FILE_CEILINGS[key] + 1)).toBe(false);
  for (const bad of [0, -1, '1', null, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(allowedFileValue(key, bad)).toBe(false);
  }
});

db('file limits on a throwaway database', () => {
  const clean = () => prisma.appSetting.deleteMany({ where: { key: { startsWith: 'file-limit.' } } });
  beforeEach(async () => { mockOwner = true; await clean(); forgetRecentFileValues(); });
  afterAll(async () => { await clean(); await prisma.$disconnect(); });

  it('separates file audiences, page and code. Anonymous reads expose only the numerical contract', async () => {
    const result = await getPublic(PLAY);
    expect(result.headers.get('Cache-Control')).toContain('no-store');
    // The game's own origin gets its origin back, never a wildcard; another browser origin gets no grant; both say Vary: Origin
    expect(result.headers.get('Access-Control-Allow-Origin')).toBe(PLAY);
    expect(result.headers.get('Vary')).toBe('Origin');
    expect(await result.json()).toEqual({ values: FILE_DEFAULTS });
    const stranger = await getPublic('https://evil.example');
    expect(stranger.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(stranger.headers.get('Vary')).toBe('Origin');
    expect(stranger.headers.get('Cache-Control')).toContain('no-store');
    expect((await getPublic()).headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect((await (await read()).json()).values).toMatchObject({ personFileMb: 20, brickFileMb: 10, textPreviewMb: 1 });
  });

  it('requires owner permission for the admin view and mutation', async () => {
    mockOwner = false;
    expect((await read()).status).toBe(403);
    expect((await write({ key: 'personFileMb', value: 1 })).status).toBe(403);
    expect((await (await getPublic()).json()).values.personFileMb).toBe(20);
  });

  it('accepts higher values within the reader budget and preserves concurrent edits', async () => {
    const updates = await Promise.all([write({ key: 'textPreviewMb', value: 30 }), write({ key: 'personFileMb', value: 50 })]);
    expect(updates.map(r => r.status)).toEqual([200, 200]);
    expect(await (await getPublic()).json()).toEqual({ values: { ...FILE_DEFAULTS, textPreviewMb: 30, personFileMb: 50 } });
  });

  it('rejects extra fields, inherited keys, invalid types and attempts to exceed the media service bound', async () => {
    for (const body of [null, [], { key: '__proto__', value: 1 }, { key: 'toString', value: 1 }, { key: 'personFileMb', value: 51 }, { key: 'brickFileMb', value: 26 },
      { key: 'brickReadMb', value: '1' }, { key: 'brickFileMb', value: 1, updatedById: 'other' }]) {
      expect((await write(body)).status).toBe(400);
    }
    expect(await (await getPublic()).json()).toEqual({ values: FILE_DEFAULTS });
  });

  it('reads a number saved above today’s maximum as the maximum, and the panel can save over it', async () => {
    await prisma.appSetting.create({ data: { key: 'file-limit.personFileMb', value: 500 } });
    expect((await (await getPublic()).json()).values).toEqual({ ...FILE_DEFAULTS, personFileMb: 50 });
    expect((await read()).status).toBe(200);
    expect((await write({ key: 'personFileMb', value: 30 })).status).toBe(200);
    expect((await (await getPublic()).json()).values.personFileMb).toBe(30);
  });

  it('answers the public read from the last few seconds, and at once after a save', async () => {
    expect((await (await getPublic()).json()).values.filesPerSend).toBe(10);
    await prisma.appSetting.create({ data: { key: 'file-limit.filesPerSend', value: 3 } });
    expect((await (await getPublic()).json()).values.filesPerSend).toBe(10);
    expect((await write({ key: 'guestFiles', value: 2 })).status).toBe(200);
    expect((await (await getPublic()).json()).values).toMatchObject({ filesPerSend: 3, guestFiles: 2 });
  });

  it('refuses corrupt settings without advertising a reset or exposing the row', async () => {
    await prisma.appSetting.create({ data: { key: 'file-limit.filesPerSend', value: 'bad' } });
    const response = await getPublic('https://evil.example');
    expect(response.status).toBe(503);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(response.headers.get('Vary')).toBe('Origin');
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(await response.json()).toEqual({ error: 'FILE_LIMITS_UNAVAILABLE' });
    expect((await read()).status).toBe(503);
  });
});
