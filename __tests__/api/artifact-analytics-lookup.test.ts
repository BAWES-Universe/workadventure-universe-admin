import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/admin/artifact-analytics/lookup/route';
import { artifactHash } from '@/lib/artifact-analytics/identity';
import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/db', () => ({ prisma: { artifact: { findUnique: jest.fn(), findMany: jest.fn() } } }));

const session = jest.mocked(getSessionUser);
const one = prisma.artifact.findUnique as jest.Mock;
const many = prisma.artifact.findMany as jest.Mock;
const user = { id: randomUUID(), uuid: 'example', email: 'reviewer@example.test', name: null, tags: [], isSuperAdmin: true };
const id = randomUUID();
const env = process.env;
const lookup = (body: unknown) => POST(new NextRequest('https://example.test/api/admin/artifact-analytics/lookup', { method: 'POST', body: JSON.stringify(body) }));

beforeEach(() => {
  process.env = { ...env, ENCRYPTION_KEY: 'ab'.repeat(32), SUPER_ADMINS: user.email };
  jest.resetAllMocks();
  session.mockResolvedValue(user);
});
afterEach(() => { process.env = env; });

it('requires a real super admin session before looking up either direction', async () => {
  for (const sessionUser of [null, { ...user, email: 'other@example.test' }]) {
    session.mockResolvedValue(sessionUser);
    for (const query of [{ id }, { hash: artifactHash(id) }]) {
      expect((await lookup(query)).status).toBe(403);
    }
  }
  expect(one).not.toHaveBeenCalled();
  expect(many).not.toHaveBeenCalled();
});

it('rejects malformed, ambiguous and bulk requests', async () => {
  for (const bad of [null, [], {}, { id: [id] }, { id: 'hello' }, { hash: 'bad' }, { id, hash: artifactHash(id) }, { id, all: true }]) {
    expect((await lookup(bad)).status).toBe(400);
  }
  expect(one).not.toHaveBeenCalled();
  expect(many).not.toHaveBeenCalled();
});

it('maps one existing App to its digest and back without returning any other rows or caching the key', async () => {
  one.mockResolvedValue({ id, title: 'never returned' });
  const forward = await lookup({ id });
  expect(forward.status).toBe(200);
  expect(forward.headers.get('cache-control')).toContain('no-store');
  expect(await forward.json()).toEqual({ id, hash: artifactHash(id) });
  expect(one).toHaveBeenCalledWith({ where: { id }, select: { id: true } });

  const first = Array.from({ length: 512 }, () => ({ id: randomUUID() }));
  many.mockResolvedValueOnce(first).mockResolvedValueOnce([{ id, title: 'never returned' }]);
  const reverse = await lookup({ hash: artifactHash(id) });
  expect(reverse.status).toBe(200);
  expect(reverse.headers.get('cache-control')).toContain('no-store');
  expect(await reverse.json()).toEqual({ id, hash: artifactHash(id) });
  expect(many).toHaveBeenNthCalledWith(2, {
    where: { id: { gt: first[first.length - 1].id } }, select: { id: true }, orderBy: { id: 'asc' }, take: 512,
  });
});

it('never guesses a match or discloses errors', async () => {
  one.mockResolvedValue(null);
  many.mockResolvedValue([{ id: randomUUID() }]);
  expect((await lookup({ id })).status).toBe(404);
  expect((await lookup({ hash: artifactHash(id) })).status).toBe(404);
  one.mockRejectedValue(new Error(id));
  const response = await lookup({ id });
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain(id);
});
