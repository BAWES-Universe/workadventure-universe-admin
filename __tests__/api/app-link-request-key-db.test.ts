/**
 * Adding an app by its link is repeat-safe (game "Add your own app"), against a real database: the same request key from the same
 * person answers the first app and never makes a second, also when the repeats come at the same moment; a key never answers
 * across people and never hides a different app. The route itself makes no new app (the owner's review card does): it answers a
 * repeat, and sends anything new to that card. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/app-link-request-key-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const mockUser: { current: { id: string; isGuest?: boolean } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@/lib/mcp/outbound-guard', () => ({
  ...jest.requireActual('@/lib/mcp/outbound-guard'),
  checkOutboundUrl: jest.fn(async () => ({ allowed: true })),
}));

import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { connectByLink } from '@/lib/app-connections';
import { GET as myApps, POST as addApp } from '@/app/api/me/apps/route';
import { DELETE as disconnectApp } from '@/app/api/me/apps/[connectionId]/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const LINK = 'https://firecrawl.example.com/mcp';
const body = (extra: Record<string, unknown> = {}) => ({ name: 'Firecrawl', serverUrl: LINK, authType: 'bearer', authConfig: 'fc-key', ...extra });
const post = (payload: unknown) =>
  addApp(new NextRequest('http://localhost/api/me/apps', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }));
const count = (ownerId: string) => prisma.appConnection.count({ where: { ownerId } });

let sara = '';
let omar = '';
const keyBefore = process.env.ENCRYPTION_KEY;

run('adding an app by its link twice, in a real database', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
    const person = (name: string) => prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
    sara = (await person('sara')).id;
    omar = (await person('omar')).id;
  });
  afterEach(async () => {
    mockUser.current = null;
    await prisma.appConnection.deleteMany({ where: { ownerId: { in: [sara, omar] } } });
  });
  afterAll(async () => {
    if (keyBefore === undefined) delete process.env.ENCRYPTION_KEY; else process.env.ENCRYPTION_KEY = keyBefore;
    await prisma.user.deleteMany({ where: { id: { in: [sara, omar] } } });
    await prisma.$disconnect();
  });

  const input = { name: 'Firecrawl', serverUrl: LINK, authType: 'bearer' as const, authConfig: 'fc-key' };

  it('sends a new request to the review card and makes nothing, with or without a key', async () => {
    mockUser.current = { id: sara };
    for (const extra of [{}, { requestKey: 'sheet-1' }, { requestKey: 'sheet-1', check: true }]) {
      const response = await post(body(extra));
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'Check this connection first.', check: '/apps/check' });
    }
    expect(await count(sara)).toBe(0);
  });

  it('answers a repeat of an app already made with its key (200), without reading back its sign-in, also after a rename', async () => {
    mockUser.current = { id: sara };
    const made = await connectByLink(sara, input, 'sheet-1');
    const again = await post(body({ requestKey: 'sheet-1' }));
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ id: made.id, name: 'Firecrawl' });
    const row = await prisma.appConnection.findUniqueOrThrow({ where: { id: made.id } });
    expect(row).toMatchObject({ ownerId: sara, source: 'link', requestKey: 'sheet-1' });
    expect(decryptApiKey(row.authConfig!)).toBe('fc-key');
    expect(JSON.stringify(await (await myApps(new NextRequest('http://localhost/api/me/apps'))).json())).not.toContain('fc-key');
    await prisma.appConnection.update({ where: { id: made.id }, data: { name: 'Firecrawl (renamed)' } });
    const renamed = await post(body({ requestKey: 'sheet-1', name: 'Firecrawl (renamed)' }));
    expect(renamed.status).toBe(200);
    expect((await renamed.json()).id).toBe(made.id);
    expect(await count(sara)).toBe(1);
  });

  it('makes one app when the same request arrives many times at the same moment', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => connectByLink(sara, input, 'lib-race')));
    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(new Set(results.map((result) => result.id)).size).toBe(1);
    expect(await count(sara)).toBe(1);
  });

  it('keeps two keys, and two people with the same key, apart', async () => {
    const a = await connectByLink(sara, input, 'a');
    const b = await connectByLink(sara, input, 'b');
    const theirs = await connectByLink(omar, input, 'a');
    expect(new Set([a.id, b.id, theirs.id]).size).toBe(3);
    expect(await count(sara)).toBe(2);
    expect(await count(omar)).toBe(1);
  });

  it('refuses a key that comes back with a different app, and makes nothing', async () => {
    mockUser.current = { id: sara };
    const first = await connectByLink(sara, input, 'sheet-3');
    for (const changed of [{ serverUrl: 'https://other.example.com/mcp' }, { name: 'Other' }, { authType: 'none', authConfig: null }]) {
      const refused = await post(body({ requestKey: 'sheet-3', ...changed }));
      expect(refused.status).toBe(409);
      expect((await refused.json()).error).toMatch(/requestKey/);
    }
    expect(await count(sara)).toBe(1);
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: first.id } })).serverUrl).toBe(LINK);
  });

  it('refuses a key that is empty, too long or not text', async () => {
    mockUser.current = { id: sara };
    for (const requestKey of ['', '   ', 'k'.repeat(201), 5, { a: 1 }]) {
      expect((await post(body({ requestKey }))).status).toBe(400);
    }
    expect(await count(sara)).toBe(0);
  });

  it('answers nothing from a disconnected app: the same key goes to the review card again', async () => {
    mockUser.current = { id: sara };
    const first = await connectByLink(sara, input, 'sheet-6');
    const gone = await disconnectApp(new NextRequest(`http://localhost/api/me/apps/${first.id}`, { method: 'DELETE' }), { params: Promise.resolve({ connectionId: first.id }) });
    expect(gone.status).toBeLessThan(300);
    expect((await post(body({ requestKey: 'sheet-6' }))).status).toBe(409);
    expect(await count(sara)).toBe(0);
  });
});
