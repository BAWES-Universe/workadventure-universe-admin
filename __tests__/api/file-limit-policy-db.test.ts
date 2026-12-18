import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { FILE_KEYS, FILE_CEILINGS, FILE_DEFAULTS, allowedFileValue } from '@/lib/file-limit-values';
import { GET as publicRead } from '@/app/api/file-limits/route';
import { GET, PATCH } from '@/app/api/admin/file-limits/route';

let mockOwner = true;
jest.mock('@/lib/auth-session', () => ({ getSessionUser: async () => ({ id: 'test', email: 'test@example.test' }) }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: () => mockOwner }));

const read = () => GET(new NextRequest('https://orbit.test/api/admin/file-limits'));
const write = (body: unknown) => PATCH(new NextRequest('https://orbit.test/api/admin/file-limits', { method: 'PATCH', body: JSON.stringify(body) }));
const db = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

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
  beforeEach(async () => { mockOwner = true; await clean(); });
  afterAll(async () => { await clean(); await prisma.$disconnect(); });

  it('separates file audiences, page and code. Anonymous reads expose only the numerical contract', async () => {
    const result = await publicRead();
    expect(result.headers.get('Cache-Control')).toContain('no-store');
    expect(result.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await result.json()).toEqual({ values: FILE_DEFAULTS });
    expect((await (await read()).json()).values).toMatchObject({ personFileMb: 20, brickFileMb: 10, htmlPageMb: 10, textPreviewMb: 1 });
  });

  it('requires owner permission for the admin view and mutation', async () => {
    mockOwner = false;
    expect((await read()).status).toBe(403);
    expect((await write({ key: 'personFileMb', value: 1 })).status).toBe(403);
    expect((await (await publicRead()).json()).values.personFileMb).toBe(20);
  });

  it('accepts higher values within the reader budget and preserves concurrent edits', async () => {
    const updates = await Promise.all([write({ key: 'htmlPageMb', value: 30 }), write({ key: 'personFileMb', value: 50 })]);
    expect(updates.map(r => r.status)).toEqual([200, 200]);
    expect(await (await publicRead()).json()).toEqual({ values: { ...FILE_DEFAULTS, htmlPageMb: 30, personFileMb: 50 } });
  });

  it('rejects extra fields, inherited keys, invalid types and attempts to exceed the media service bound', async () => {
    for (const body of [null, [], { key: '__proto__', value: 1 }, { key: 'toString', value: 1 }, { key: 'personFileMb', value: 51 },
      { key: 'brickReadMb', value: '1' }, { key: 'brickFileMb', value: 1, updatedById: 'other' }]) {
      expect((await write(body)).status).toBe(400);
    }
    expect(await (await publicRead()).json()).toEqual({ values: FILE_DEFAULTS });
  });

  it('refuses corrupt settings without advertising a reset or exposing the row', async () => {
    await prisma.appSetting.create({ data: { key: 'file-limit.filesPerSend', value: 'bad' } });
    const response = await publicRead();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'FILE_LIMITS_UNAVAILABLE' });
    expect((await read()).status).toBe(503);
  });
});
