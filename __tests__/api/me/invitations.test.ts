import { NextRequest, NextResponse } from 'next/server';

const mockUser = jest.fn();
const mockAccept = jest.fn();
const mockReject = jest.fn();
jest.mock('@/lib/auth-session', () => ({ getSessionUser: () => mockUser() }));
jest.mock('@/lib/db', () => ({ prisma: { membershipInvitation: { findMany: jest.fn() }, role: { findMany: jest.fn() } } }));
jest.mock('@/app/api/memberships/invitations/[id]/accept/route', () => ({ POST: (...args: unknown[]) => mockAccept(...args) }));
jest.mock('@/app/api/memberships/invitations/[id]/reject/route', () => ({ POST: (...args: unknown[]) => mockReject(...args) }));

import { GET } from '@/app/api/me/invitations/route';
import { POST } from '@/app/api/me/invitations/[id]/route';
import { prisma } from '@/lib/db';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
const context = { params: Promise.resolve({ id: 'i1' }) };
const list = (headers: Record<string, string> = {}) => GET(new NextRequest('http://localhost/api/me/invitations', { headers }));
const answer = (body: unknown, headers: Record<string, string> = {}) =>
  POST(new NextRequest('http://localhost/api/me/invitations/i1', { method: 'POST', headers, body: JSON.stringify(body) }), context);

const invitation = (over: object = {}) => ({
  id: 'i1',
  universeId: 'u1',
  allWorlds: true,
  roleIds: ['low', 'high'],
  message: null,
  invitedBy: { name: 'Dana' },
  world: { name: 'Town', universe: { id: 'u1', name: 'Harbour' } },
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockUser.mockResolvedValue({ id: 'me' });
  db.role.findMany.mockResolvedValue([{ id: 'high', name: 'Editor' }, { id: 'low', name: 'Member' }]);
});

it('lists what waits for you, with the highest role and no address of whoever invited you', async () => {
  db.membershipInvitation.findMany.mockResolvedValue([invitation(), invitation({ id: 'i2', universeId: null, allWorlds: false, roleIds: [] })]);
  expect((await (await list()).json()).invitations).toEqual([
    { id: 'i1', universe: { id: 'u1', name: 'Harbour' }, world: null, role: 'Editor', invitedBy: 'Dana', message: null },
    { id: 'i2', universe: { id: 'u1', name: 'Harbour' }, world: 'Town', role: null, invitedBy: 'Dana', message: null },
  ]);
  const { where, select } = db.membershipInvitation.findMany.mock.calls[0][0];
  expect(where).toEqual({ invitedUserId: 'me', status: 'pending' });
  expect(select.invitedBy).toEqual({ select: { name: true } });
});

it('answers with Orbit’s own Accept and Decline, and passes on what they refuse', async () => {
  mockAccept.mockResolvedValue(NextResponse.json({ member: {} }));
  expect(await (await answer({ accept: true })).json()).toEqual({ accepted: true });
  expect(mockReject).not.toHaveBeenCalled();
  mockReject.mockResolvedValue(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const refused = await answer({ accept: false });
  expect(refused.status).toBe(403);
  expect(await refused.json()).toEqual({ error: 'Forbidden' });
});

it('refuses an answer that is none, another site, and someone signed out', async () => {
  expect((await answer({})).status).toBe(400);
  expect((await answer({ accept: true }, { origin: 'https://elsewhere.test' })).status).toBe(403);
  expect((await list({ origin: 'https://elsewhere.test' })).status).toBe(403);
  mockUser.mockResolvedValue(null);
  expect((await list()).status).toBe(401);
  expect(mockAccept).not.toHaveBeenCalled();
});
