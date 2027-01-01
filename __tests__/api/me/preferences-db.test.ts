import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { PUT } from '@/app/api/me/preferences/route';
import { getSessionUser } from '@/lib/auth-session';
import { showOwnersScreens } from '@/lib/computer-screen-home';
import { prisma } from '@/lib/db';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/computer-screen-home', () => ({ showOwnersScreens: jest.fn(async () => undefined) }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('language choices saved at once, in a real database', () => {
  const userId = randomUUID();
  const where = { userId_key: { userId, key: 'language' } };
  const read = () => prisma.userPreference.findUniqueOrThrow({ where });
  const put = (value: string, languageRevision?: string | null) =>
    PUT(new NextRequest('http://localhost:3333/api/me/preferences', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'language', value, languageRevision }),
    }));

  beforeAll(async () => {
    await prisma.user.create({ data: { id: userId, uuid: randomUUID() } });
    (getSessionUser as jest.Mock).mockResolvedValue({ id: userId });
  });

  afterAll(async () => {
    await prisma.user.delete({ where: { id: userId } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.userPreference.deleteMany({ where: { userId } });
    jest.clearAllMocks();
  });

  it('an old request arriving after the accepted language and its repeat never wins', async () => {
    const first = await (await put('en-US', null)).json();
    const recent = await (await put('fr-FR', first.updatedAt)).json();
    await put('fr-FR', recent.updatedAt);
    const late = await put('ar-SA', first.updatedAt);
    expect((await read()).value).toBe('fr-FR');
    expect(late.status).toBe(409);
    expect(showOwnersScreens).toHaveBeenCalledTimes(2);
  });

  it('keeps legacy language saves ahead of the saved revision even when the server clock is behind', async () => {
    const ahead = new Date(Date.now() + 60_000);
    await prisma.userPreference.create({ data: { userId, key: 'language', value: 'en-US', updatedAt: ahead } });
    const repeat = await (await put('en-US')).json();
    expect((await put('fr-FR', ahead.toISOString())).status).toBe(409);
    expect(Date.parse(repeat.updatedAt)).toBeGreaterThan(ahead.getTime());
    const chosen = await (await put('ar-SA')).json();
    expect(Date.parse(chosen.updatedAt)).toBeGreaterThan(Date.parse(repeat.updatedAt));
    expect((await put('fr-FR', repeat.updatedAt)).status).toBe(409);
    expect((await read()).value).toBe('ar-SA');
    expect(showOwnersScreens).toHaveBeenCalledTimes(1);
  });

  it('gives concurrent legacy saves different revisions, including first creation', async () => {
    const results = await Promise.all(['ar-SA', 'fr-FR', 'en-US'].map(async (language) => {
      const saved = await put(language);
      expect(saved.status).toBe(200);
      return saved.json();
    }));
    const revisions = results.map((result) => Date.parse(result.updatedAt));
    expect(new Set(revisions).size).toBe(3);
    expect((await read()).updatedAt.getTime()).toBe(Math.max(...revisions));
  });

  it('allows one concurrent first save, then only one save for the same revision', async () => {
    const pair = (rev: string | null) => Promise.all([put('fr-FR', rev), put('ar-SA', rev)]);
    const first = await pair(null);
    expect(first.map((r) => r.status).sort()).toEqual([200, 409]);
    const revision = (await read()).updatedAt.toISOString();
    const next = await pair(revision);
    expect(next.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await read()).updatedAt.toISOString()).not.toEqual(revision);
    expect((await put('en-US')).status).toBe(200);
  });
});
