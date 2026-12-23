import { NextRequest, NextResponse } from 'next/server';

const mockContext = jest.fn();
const mockCandidates = jest.fn();
const mockInvite = jest.fn();
jest.mock('@/lib/universe-route', () => ({ universeContext: () => mockContext() }));
jest.mock('@/lib/db', () => ({ prisma: { role: { findMany: jest.fn() } } }));
jest.mock('@/app/api/admin/universes/[id]/invite-candidates/route', () => ({ GET: (...args: unknown[]) => mockCandidates(...args) }));
jest.mock('@/app/api/admin/universes/[id]/invitations/route', () => ({ POST: (...args: unknown[]) => mockInvite(...args) }));

import { GET, POST } from '@/app/api/me/universes/[universeId]/invite/route';
import { prisma } from '@/lib/db';
import { ALL_PERMISSIONS, fromKeys } from '@/lib/permissions';

const U = '11111111-1111-4111-8111-111111111111';
const PERSON = '22222222-2222-4222-8222-222222222222';
const EDITOR = '33333333-3333-4333-8333-333333333333';
const context = { params: Promise.resolve({ universeId: U }) };
const url = `http://localhost/api/me/universes/${U}/invite`;
const ask = (query = '', headers: Record<string, string> = {}) => GET(new NextRequest(url + query, { headers }), context);
const send = (body: unknown, headers: Record<string, string> = {}) => POST(new NextRequest(url, { method: 'POST', headers, body: JSON.stringify(body) }), context);
const invitedWith = async () => (await (mockInvite.mock.calls[0][0] as NextRequest).json()) as unknown;

const access = (over: object = {}) => ({ full: true, isOwner: true, inUniverse: true, highest: 1000, everywhere: ALL_PERMISSIONS, perWorld: new Map(), worldIds: ['w1', 'w2'], ...over });
const roles = [
  { id: EDITOR, key: 'editor', name: 'Editor', color: '#60A5FA', position: 100, permissions: BigInt(0) },
  { id: 'boss', key: 'boss', name: 'Boss', color: '#F87171', position: 900, permissions: fromKeys(['ADMINISTRATOR']) },
];

beforeEach(() => {
  jest.clearAllMocks();
  mockContext.mockResolvedValue({ ok: true, access: access() });
  (prisma.role.findMany as jest.Mock).mockResolvedValue(roles);
  mockCandidates.mockImplementation(async () =>
    NextResponse.json({ visitors: [{ userId: 'v', name: 'Visitor', at: 'x' }], friends: [{ userId: 'f', name: 'Friend', woka: ['a.png'] }], results: [{ userId: 'r', name: 'Found' }] }),
  );
  mockInvite.mockResolvedValue(NextResponse.json({ invitation: {} }, { status: 201 }));
});

it('offers friends first, then this week’s visitors, and the roles you may give', async () => {
  const body = await (await ask()).json();
  expect(body.people).toEqual([
    { userId: 'f', name: 'Friend', friend: true, woka: ['a.png'] },
    { userId: 'v', name: 'Visitor', friend: false, woka: [] },
  ]);
  expect(body.roles.map((role: { key: string }) => role.key)).toEqual(['editor', 'boss']);
});

it('looks for a name when one is typed', async () => {
  expect((await (await ask('?q=fo')).json()).people).toEqual([{ userId: 'r', name: 'Found', friend: false, woka: [] }]);
});

it('offers no role to someone who may only invite, and never a role that works everywhere to someone who works in some worlds', async () => {
  mockContext.mockResolvedValue({ ok: true, access: access({ full: false, everywhere: fromKeys(['INVITE_AND_REMOVE']) }) });
  expect((await (await ask()).json()).roles).toEqual([]);
  const some = fromKeys(['INVITE_AND_REMOVE', 'GIVE_ROLES']);
  mockContext.mockResolvedValue({ ok: true, access: access({ full: false, everywhere: BigInt(0), perWorld: new Map([['w1', some]]) }) });
  expect((await (await ask()).json()).roles.map((role: { key: string }) => role.key)).toEqual(['editor']);
});

it('invites to every world you may invite to, and with a role to the ones you may give it in', async () => {
  expect((await send({ userId: PERSON })).status).toBe(201);
  expect(await invitedWith()).toEqual({ userId: PERSON, roleIds: [], worlds: { allWorlds: true, worldIds: [] } });
  mockInvite.mockClear();
  const perWorld = new Map([['w1', fromKeys(['INVITE_AND_REMOVE', 'GIVE_ROLES'])], ['w2', fromKeys(['INVITE_AND_REMOVE'])]]);
  mockContext.mockResolvedValue({ ok: true, access: access({ full: false, everywhere: BigInt(0), perWorld }) });
  await send({ userId: PERSON, roleId: EDITOR });
  expect(await invitedWith()).toEqual({ userId: PERSON, roleIds: [EDITOR], worlds: { allWorlds: false, worldIds: ['w1'] } });
});

it('sends nothing without the right to, and passes on what Orbit refuses', async () => {
  mockContext.mockResolvedValue({ ok: true, access: access({ full: false, everywhere: BigInt(0) }) });
  expect((await send({ userId: PERSON })).status).toBe(403);
  expect(mockInvite).not.toHaveBeenCalled();
  mockContext.mockResolvedValue({ ok: true, access: access() });
  mockInvite.mockResolvedValue(NextResponse.json({ error: 'They already have an invitation to this universe' }, { status: 400 }));
  const refused = await send({ userId: PERSON });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toEqual({ error: 'They already have an invitation to this universe' });
  expect((await send({ userId: 'x' })).status).toBe(400);
  expect((await send({ userId: PERSON }, { origin: 'https://evil.example' })).status).toBe(403);
  expect((await ask('', { origin: 'https://evil.example' })).status).toBe(403);
});
