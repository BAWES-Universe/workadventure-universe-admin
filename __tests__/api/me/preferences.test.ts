import { NextRequest } from 'next/server';
import { GET, OPTIONS, PUT } from '@/app/api/me/preferences/route';
import { getSessionUser } from '@/lib/auth-session';
import { showOwnersScreens } from '@/lib/computer-screen-home';
import { prisma } from '@/lib/db';

type Row = { userId: string; key: string; value: unknown; updatedAt: Date };
const rows: Row[] = [];

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/computer-screen-home', () => ({ showOwnersScreens: jest.fn(async () => undefined) }));
jest.mock('@/lib/discover-credit', () => ({ shownPeople: jest.fn(async (_db: unknown, ids: string[]) => new Map(ids.filter((id) => id === 'user-a').map((id) => [id, 'Alice']))) }));
jest.mock('@/lib/db', () => ({
  prisma: {
    userPreference: {
      findMany: jest.fn(async ({ where }: { where: { userId: string; key?: string } }) =>
        rows.filter((row) => row.userId === where.userId && (where.key === undefined || row.key === where.key))
          .map(({ key, value, updatedAt }) => ({ key, value, updatedAt }))),
      createMany: jest.fn(async ({ data }: { data: Row }) => {
        if (rows.some((row) => row.userId === data.userId && row.key === data.key)) return { count: 0 };
        rows.push({ ...data });
        return { count: 1 };
      }),
      updateMany: jest.fn(async ({ where, data }: {
        where: { userId: string; key: string; NOT?: { value: { equals: unknown } }; updatedAt?: Date };
        data: { value: unknown; updatedAt?: Date };
      }) => {
        const differing = rows.filter((row) => row.userId === where.userId && row.key === where.key && (!where.NOT || row.value !== where.NOT.value.equals)
          && (!where.updatedAt || row.updatedAt.getTime() === where.updatedAt.getTime()));
        for (const row of differing) Object.assign(row, data);
        return { count: differing.length };
      }),
      upsert: jest.fn(async ({ where, create, update }: {
        where: { userId_key: { userId: string; key: string } };
        create: { userId: string; key: string; value: unknown };
        update: { value: unknown };
      }) => {
        const existing = rows.find((row) => row.userId === where.userId_key.userId && row.key === where.userId_key.key);
        if (existing) {
          existing.value = update.value;
          existing.updatedAt = new Date();
          return { key: existing.key, value: existing.value, updatedAt: existing.updatedAt };
        }
        const row = { ...create, updatedAt: new Date() };
        rows.push(row);
        return { key: row.key, value: row.value, updatedAt: row.updatedAt };
      }),
    },
  },
}));

const BASE = 'http://localhost:3333/api/me/preferences';
const alice = { id: 'user-a', uuid: 'uuid-a', email: 'a@example.com', name: 'A', tags: [], isSuperAdmin: false };

function put(body: unknown, headers: Record<string, string> = {}) {
  return PUT(new NextRequest(BASE, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
}

function get(query = '', headers: Record<string, string> = {}) {
  return GET(new NextRequest(`${BASE}${query}`, { headers }));
}

describe('/api/me/preferences', () => {
  beforeEach(() => {
    rows.length = 0;
    jest.clearAllMocks();
    (getSessionUser as jest.Mock).mockResolvedValue(alice);
  });

  it('returns 401 when signed out, for both GET and PUT', async () => {
    (getSessionUser as jest.Mock).mockResolvedValue(null);
    expect((await get()).status).toBe(401);
    expect((await put({ key: 'orbit.introSeen', value: true })).status).toBe(401);
    expect(prisma.userPreference.findMany).not.toHaveBeenCalled();
    expect(prisma.userPreference.upsert).not.toHaveBeenCalled();
  });

  it('GET returns what PUT stored', async () => {
    expect((await put({ key: 'orbit.introSeen', value: true })).status).toBe(200);
    expect((await put({ key: 'guidance.dismissed.first-room', value: { at: 1 } })).status).toBe(200);
    expect((await put({ key: 'orbit.introSeen', value: false })).status).toBe(200);

    const all = await get();
    expect(all.status).toBe(200);
    expect(await all.json()).toEqual({
      preferences: { 'orbit.introSeen': false, 'guidance.dismissed.first-room': { at: 1 } },
    });

    const one = await get('?key=guidance.dismissed.first-room');
    expect(await one.json()).toEqual({ preferences: { 'guidance.dismissed.first-room': { at: 1 } } });
  });

  it('only ever touches the session user rows, ignoring any userId in body or query', async () => {
    rows.push({ userId: 'user-b', key: 'orbit.introSeen', value: 'b-secret', updatedAt: new Date() });

    const written = await put({ key: 'orbit.introSeen', value: true, userId: 'user-b' });
    expect(written.status).toBe(200);
    expect(prisma.userPreference.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId_key: { userId: 'user-a', key: 'orbit.introSeen' } },
      create: { userId: 'user-a', key: 'orbit.introSeen', value: true },
    }));
    expect(rows.find((row) => row.userId === 'user-b')?.value).toBe('b-secret');

    const read = await get('?userId=user-b');
    expect(await read.json()).toEqual({ preferences: { 'orbit.introSeen': true } });
    expect(prisma.userPreference.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 'user-a' } }));
  });

  it.each([
    'orbit.somethingElse',
    'guidance.dismissed.',
    'guidance.dismissed.../x',
    'guidance.dismissed.has space',
    `guidance.dismissed.${'a'.repeat(65)}`,
    '__proto__',
  ])('rejects unknown key %p with 400', async (key) => {
    expect((await put({ key, value: true })).status).toBe(400);
    expect((await get(`?key=${encodeURIComponent(key)}`)).status).toBe(400);
    expect(prisma.userPreference.upsert).not.toHaveBeenCalled();
    expect(prisma.userPreference.findMany).not.toHaveBeenCalled();
  });

  it('writes the Home pages again only when the language changes', async () => {
    (getSessionUser as jest.Mock).mockResolvedValue(alice);
    for (const value of ['ar-SA', 'ar-SA', 'en-US']) expect((await put({ key: 'language', value })).status).toBe(200);
    expect(showOwnersScreens).toHaveBeenCalledTimes(2);
    // Only the first save creates the row: nothing writes after the compare-and-write, so a save cannot undo a later one
    expect(prisma.userPreference.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.userPreference.updateMany).toHaveBeenCalledTimes(2);
    expect(prisma.userPreference.upsert).not.toHaveBeenCalled();
    expect(await (await put({ key: 'language', value: 'en-US' })).json()).toMatchObject({ key: 'language', value: 'en-US' });
  });

  it('advances the language revision even in one millisecond and even when the choice returns to the same value', async () => {
    const save = (value: string, languageRevision: string | null) => put({ key: 'language', value, languageRevision });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:00:00.000Z'));
    try {
      const first = await (await save('en-US', null)).json();
      const latest = await (await save('en-US', first.updatedAt)).json();
      const late = await save('ar-SA', first.updatedAt);
      expect(late.status).toBe(409);
      expect(await late.json()).toMatchObject({ error: 'language_conflict', languageRevision: latest.updatedAt });
      expect(Date.parse(latest.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));
      expect(await (await get('?key=language')).json()).toEqual({ preferences: { language: 'en-US' } });
      expect(showOwnersScreens).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('accepts only one concurrent first save and one update for each language revision', async () => {
    const race = async (languageRevision: string | null) => {
      const results = await Promise.all(['ar-SA', 'fr-FR'].map(value => put({ key: 'language', value, languageRevision })));
      expect(results.map(result => result.status).sort()).toEqual([200, 409]);
      const accepted = await results.find(result => result.status === 200)!.json();
      const refused = await results.find(result => result.status === 409)!.json();
      expect(refused.languageRevision).toBe(accepted.updatedAt);
      expect(await (await get('?key=language')).json()).toEqual({ preferences: { language: accepted.value } });
      return accepted.updatedAt;
    };
    const first = await race(null);
    expect(await race(first)).not.toBe(first);
  });

  it('never treats an invalid revision as permission for a legacy write', async () => {
    expect((await put({ key: 'language', value: 'en-US', languageRevision: 'invalid' })).status).toBe(400);
    expect(rows).toHaveLength(0);
  });

  it('rejects an oversized value', async () => {
    const response = await put({ key: 'quests.invitationDeclined', value: 'x'.repeat(2100) });
    expect(response.status).toBe(413);
    expect(prisma.userPreference.upsert).not.toHaveBeenCalled();
  });

  it('accepts people settings only with one of their allowed values', async () => {
    expect((await put({ key: 'people.ringFrom', value: 'everyone' })).status).toBe(400);
    expect((await put({ key: 'people.findableByName', value: 'yes' })).status).toBe(400);
    expect(prisma.userPreference.upsert).not.toHaveBeenCalled();
    expect((await put({ key: 'people.ringFrom', value: 'nobody' })).status).toBe(200);
  });

  it('accepts the Live now switch only as true or false', async () => {
    expect((await put({ key: 'people.hideLocation', value: 'true' })).status).toBe(400);
    expect((await put({ key: 'people.hideLocation', value: 1 })).status).toBe(400);
    expect(prisma.userPreference.upsert).not.toHaveBeenCalled();
    expect((await put({ key: 'people.hideLocation', value: true })).status).toBe(200);
  });

  it('accepts the two sharing choices only as Everyone, Friends or No one', async () => {
    for (const key of ['people.shareRoom', 'people.sharePassport']) {
      expect((await put({ key, value: 'strangers' })).status).toBe(400);
      expect((await put({ key, value: true })).status).toBe(400);
    }
    expect(prisma.userPreference.upsert).not.toHaveBeenCalled();
    for (const value of ['everyone', 'friends', 'nobody']) {
      expect((await put({ key: 'people.shareRoom', value })).status).toBe(200);
      expect((await put({ key: 'people.sharePassport', value })).status).toBe(200);
    }
  });

  it('accepts the name switch only as true or false', async () => {
    for (const value of ['false', 0, {}]) expect((await put({ key: 'sharing.nameOnPages', value })).status).toBe(400);
    expect(prisma.userPreference.upsert).not.toHaveBeenCalled();
    expect((await put({ key: 'sharing.nameOnPages', value: false })).status).toBe(200);
  });

  it('asked for the name switch alone, says the name your shared pages would show', async () => {
    expect(await (await get('?key=sharing.nameOnPages')).json()).toEqual({ preferences: {}, shownName: 'Alice' });
    (getSessionUser as jest.Mock).mockResolvedValue({ ...alice, id: 'user-nameless' });
    expect(await (await get('?key=sharing.nameOnPages')).json()).toEqual({ preferences: {}, shownName: null });
    // Any other question stays as it was
    expect(await (await get('?key=orbit.introSeen')).json()).toEqual({ preferences: {} });
  });

  it('rejects a missing value and invalid JSON', async () => {
    expect((await put({ key: 'orbit.introSeen' })).status).toBe(400);
    expect((await put('{not json')).status).toBe(400);
  });

  it('allows the game origin but not other origins, and never answers with *', async () => {
    const game = await get('', { Origin: 'http://play.workadventure.localhost' });
    expect(game.status).toBe(200);
    expect(game.headers.get('Access-Control-Allow-Origin')).toBe('http://play.workadventure.localhost');

    const evil = await put({ key: 'orbit.introSeen', value: true }, { Origin: 'https://evil.example' });
    expect(evil.status).toBe(403);
    expect(evil.headers.get('Access-Control-Allow-Origin')).toBeNull();

    const preflight = await OPTIONS(new NextRequest(BASE, { method: 'OPTIONS', headers: { Origin: 'http://play.workadventure.localhost' } }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toContain('PUT');

    const badPreflight = await OPTIONS(new NextRequest(BASE, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }));
    expect(badPreflight.status).toBe(403);
  });
});
