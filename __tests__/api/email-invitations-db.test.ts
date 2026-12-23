/**
 * Invitations to a universe by email, end to end against a real database: who can claim one, what the inviter is told,
 * the daily limits, "don't email me", reports and bounces. Only the mail service is stood in for. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/woka-avatar', () => ({ withWokas: jest.fn(async (records: unknown[]) => records), wokaLayersForMany: jest.fn(async () => new Map()) }));
jest.mock('@/lib/push-messages', () => ({ notifyInvitation: jest.fn(), notifyRoleGiven: jest.fn() }));
jest.mock('@/lib/email-send', () => ({ ...jest.requireActual('@/lib/email-send'), sendEmail: jest.fn() }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { sendEmail, type Email } from '@/lib/email-send';
import { ensureBuiltInRoles } from '@/lib/roles';
import { joinUniverse } from '@/lib/universe-members';
import { claimForVerifiedAddress, emailHash } from '@/lib/email-invitations';
import { EMAIL_SETTINGS_KEY } from '@/lib/email-settings';
import { GET as listInvitations } from '@/app/api/admin/universes/[id]/invitations/route';
import { POST as inviteByEmail } from '@/app/api/admin/universes/[id]/email-invitations/route';
import * as one from '@/app/api/admin/universes/[id]/email-invitations/[invitationId]/route';
import { POST as claim } from '@/app/api/memberships/email-invitations/claim/route';
import { GET as myInvitations } from '@/app/api/memberships/invitations/route';
import { GET as invitationDetail } from '@/app/api/memberships/invitations/[id]/route';
import { POST as accept } from '@/app/api/memberships/invitations/[id]/accept/route';
import { POST as decline } from '@/app/api/memberships/invitations/[id]/reject/route';
import { POST as stop } from '@/app/api/email/stop/route';
import { POST as report } from '@/app/api/email/report/route';
import { POST as events } from '@/app/api/email/events/route';
import * as settingsRoute from '@/app/api/admin/invitation-emails/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const session = getSessionUser as jest.Mock;
const mail = sendEmail as jest.Mock;

const tag = randomUUID().slice(0, 8);
const address = (name: string) => `${name}-${tag}@example.test`;
const people: Record<string, string> = {};
let universeId = '';
let adminRole = '';
const webhookSecret = `whsec_${Buffer.from('a webhook secret for tests').toString('base64')}`;

type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function call(who: string | null, route: unknown, options: { params?: Record<string, string>; body?: unknown; method?: string; query?: string; headers?: Record<string, string> } = {}) {
  session.mockResolvedValue(
    who ? { id: people[who], uuid: `${who}-${tag}`, email: address(who), name: who, tags: [], isSuperAdmin: who === 'root' } : null,
  );
  const method = options.method ?? (options.body === undefined ? 'GET' : 'POST');
  const request = new NextRequest(`http://localhost/api?${options.query ?? ''}`, {
    method,
    headers: options.headers,
    ...(options.body === undefined ? {} : { body: typeof options.body === 'string' ? options.body : JSON.stringify(options.body) }),
  });
  const response = await (route as Handler)(request, { params: Promise.resolve({ id: universeId, ...options.params }) });
  return { status: response.status, body: await response.json() };
}

const invite = (email: string, who = 'owner', extra: Record<string, unknown> = {}) =>
  call(who, inviteByEmail, { body: { email, worlds: { allWorlds: true, worldIds: [] }, ...extra } });

const lastEmail = () => mail.mock.calls[mail.mock.calls.length - 1][1] as Email;
const tokenIn = (email: Email) => /#emailInvite=([A-Za-z0-9_-]+)/.exec(email.text)![1];
const queryIn = (email: Email, page: 'stop' | 'report') => new RegExp(`/email/${page}\\?(\\S+)`).exec(email.text)![1];

async function invited(email: string, who = 'owner', extra: Record<string, unknown> = {}) {
  const sent = await invite(email, who, extra);
  expect(sent.status).toBe(201);
  return { id: sent.body.invitation.id as string, token: tokenIn(lastEmail()) };
}

run('invitations by email (real database)', () => {
  const before = { key: process.env.ENCRYPTION_KEY, url: process.env.NEXT_PUBLIC_API_URL };
  let saved: unknown = null;

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ||= 'ab'.repeat(32);
    process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example.test';
    saved = (await prisma.appSetting.findUnique({ where: { key: EMAIL_SETTINGS_KEY } }))?.value ?? null;
    await prisma.appSetting.deleteMany({ where: { key: EMAIL_SETTINGS_KEY } });
    for (const who of ['owner', 'admin', 'noor', 'sam', 'root', 'taken']) {
      const user = await prisma.user.create({
        data: { uuid: `${who}-${tag}`, email: address(who), name: who, signInEmail: address(who) },
      });
      people[who] = user.id;
    }
    const universe = await prisma.universe.create({ data: { slug: `email-${tag}`, name: 'Email test', ownerId: people.owner, isPublic: false } });
    universeId = universe.id;
    await prisma.world.create({ data: { universeId, slug: 'a', name: 'A' } });
    await ensureBuiltInRoles(prisma, universeId);
    adminRole = (await prisma.role.findFirstOrThrow({ where: { universeId, key: 'admin' } })).id;
    const all = { allWorlds: true, worldIds: [] };
    await joinUniverse(prisma, { universeId, userId: people.admin, worlds: all, roles: [{ roleId: adminRole, scope: all }] });
  });

  beforeEach(() => {
    mail.mockReset();
    mail.mockImplementation(async () => ({ ok: true, id: randomUUID() }));
  });

  afterAll(async () => {
    await prisma.emailSend.deleteMany({ where: { universeId } });
    await prisma.universe.deleteMany({ where: { id: universeId } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(people) } } });
    await prisma.appSetting.deleteMany({ where: { key: EMAIL_SETTINGS_KEY } });
    if (saved) await prisma.appSetting.create({ data: { key: EMAIL_SETTINGS_KEY, value: saved as object } });
    process.env.ENCRYPTION_KEY = before.key;
    process.env.NEXT_PUBLIC_API_URL = before.url;
    await prisma.$disconnect();
  });

  it('offers nothing until a super admin saves a key and a sending address, and never shows the key back', async () => {
    expect((await invite(address('early'))).status).toBe(400);
    expect(mail).not.toHaveBeenCalled();

    expect((await call('owner', settingsRoute.GET)).status).toBe(403);
    const saving = await call('root', settingsRoute.PUT, {
      method: 'PUT',
      body: { apiKey: 're_test_key_123', from: 'Universe <invites@example.test>', webhookSecret, perInviterPerDay: 100 },
    });
    expect(saving.status).toBe(200);
    expect(saving.body).toMatchObject({ hasApiKey: true, hasWebhookSecret: true, expiryDays: 14, perInviterPerDay: 100, perUniversePerDay: 500, perAddressPerDay: 3 });
    expect(JSON.stringify(saving.body)).not.toContain('re_test_key_123');
    expect(JSON.stringify((await prisma.appSetting.findUnique({ where: { key: EMAIL_SETTINGS_KEY } }))!.value)).not.toContain('re_test_key_123');
  });

  it('answers the inviter the same whether or not the address has an account, and lists both alike', async () => {
    const known = await invite(address('taken'));
    const unknown = await invite(address('nobody'));
    expect(known.status).toBe(201);
    expect(unknown.status).toBe(201);
    expect(Object.keys(known.body.invitation)).toEqual(Object.keys(unknown.body.invitation));
    const list = await call('owner', listInvitations);
    const rows = list.body.emailInvitations.filter((row: { email: string }) => [address('taken'), address('nobody')].includes(row.email));
    expect(rows).toHaveLength(2);
    expect(Object.keys(rows[0])).toEqual(Object.keys(rows[1]));
    expect((await invite(address('nobody').toUpperCase())).body.error).toMatch(/already has an invitation/);
    expect((await invite(address('owner'))).status).toBe(400);
  });

  it('lets only the invited sign-in address open, see and accept it', async () => {
    const { id, token } = await invited(address('noor'), 'owner', { message: 'Come in' });
    expect(lastEmail()).toMatchObject({ to: address('noor'), from: 'Universe <invites@example.test>' });

    expect((await call(null, claim, { body: { token } })).status).toBe(401);
    const wrong = await call('sam', claim, { body: { token } });
    expect(wrong).toMatchObject({ status: 403, body: { why: 'other_address', email: address('noor'), signedInAs: address('sam') } });
    expect((await call('sam', accept, { params: { id }, body: {} })).status).toBe(404);

    expect(await call('noor', claim, { body: { token } })).toMatchObject({ status: 200, body: { id } });
    const mine = await call('noor', myInvitations);
    expect(mine.body.invitations.map((row: { id: string }) => row.id)).toContain(id);
    const detail = await call('noor', invitationDetail, { params: { id } });
    expect(detail.status).toBe(200);
    expect(detail.body.invitation ?? detail.body).toMatchObject({ id });
    expect((await call('sam', invitationDetail, { params: { id } })).status).toBe(404);

    expect((await call('noor', accept, { params: { id }, body: {} })).status).toBe(200);
    const member = await prisma.universeMember.findUnique({ where: { universeId_userId: { universeId, userId: people.noor } } });
    expect(member?.allWorlds).toBe(true);
    expect((await call('noor', accept, { params: { id }, body: {} })).status).toBe(400);
    // The link still leads the same person to the answered invitation, and nobody else
    expect((await call('noor', claim, { body: { token } })).status).toBe(200);
    expect((await call('sam', claim, { body: { token } })).status).toBe(404);
    await prisma.universeMember.deleteMany({ where: { universeId, userId: people.noor } });
  });

  it('can be declined', async () => {
    const { id, token } = await invited(address('sam'));
    await call('sam', claim, { body: { token } });
    expect((await call('sam', decline, { params: { id }, body: {} })).status).toBe(200);
    expect((await prisma.emailInvitation.findUniqueOrThrow({ where: { id } })).status).toBe('rejected');
    expect((await call('sam', claim, { body: { token } })).status).toBe(404);
  });

  it('stops working when taken back, sent again or expired', async () => {
    const first = await invited(address('later'));
    expect((await call('owner', one.POST, { params: { invitationId: first.id }, body: {} })).status).toBe(200);
    const second = tokenIn(lastEmail());
    expect(second).not.toBe(first.token);
    const late = await prisma.user.create({ data: { uuid: `later-${tag}`, email: address('later'), name: 'later', signInEmail: address('later') } });
    people.later = late.id;
    expect((await call('later', claim, { body: { token: first.token } })).status).toBe(404);

    await prisma.emailInvitation.update({ where: { id: first.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await call('later', claim, { body: { token: second } })).toMatchObject({ status: 410, body: { why: 'expired' } });
    // An expired one makes way for a new invitation
    const third = await invited(address('later'));
    expect((await prisma.emailInvitation.findUniqueOrThrow({ where: { id: first.id } })).status).toBe('cancelled');

    expect((await call('owner', one.DELETE, { params: { invitationId: third.id }, method: 'DELETE' })).status).toBe(200);
    expect((await call('later', claim, { body: { token: third.token } })).status).toBe(404);
  });

  it('refuses to accept what the inviter may no longer offer', async () => {
    const { id, token } = await invited(address('sam'), 'admin', { roleIds: [] });
    await call('sam', claim, { body: { token } });
    await prisma.universeMember.deleteMany({ where: { universeId, userId: people.admin } });
    const answer = await call('sam', accept, { params: { id }, body: {} });
    expect(answer.status).toBe(410);
    expect(await prisma.universeMember.findUnique({ where: { universeId_userId: { universeId, userId: people.sam } } })).toBeNull();
  });

  it('shows an invitation without the link once the sign-in service has checked the address', async () => {
    const { id } = await invited(address('verified'));
    const user = await prisma.user.create({ data: { uuid: `verified-${tag}`, email: address('verified'), name: 'verified', signInEmail: address('verified') } });
    people.verified = user.id;
    expect((await call('verified', myInvitations)).body.invitations).toEqual([]);
    await claimForVerifiedAddress(user.id, address('verified').toUpperCase());
    expect((await call('verified', myInvitations)).body.invitations.map((row: { id: string }) => row.id)).toEqual([id]);
  });

  it('holds the daily limit for one address, counting sends again', async () => {
    const { id } = await invited(address('full'));
    for (let sent = 0; sent < 2; sent += 1) expect((await call('owner', one.POST, { params: { invitationId: id }, body: {} })).status).toBe(200);
    const refused = await call('owner', one.POST, { params: { invitationId: id }, body: {} });
    expect(refused.status).toBe(429);
    expect(refused.body.error).toMatch(/That address/);
    expect(mail).toHaveBeenCalledTimes(3);
  });

  it('holds the daily limit for one inviter', async () => {
    await call('root', settingsRoute.PUT, { method: 'PUT', body: { perInviterPerDay: 1 } });
    try {
      const refused = await invite(address('one-more'));
      expect(refused.status).toBe(429);
      expect(mail).not.toHaveBeenCalled();
      expect(await prisma.emailInvitation.findFirst({ where: { universeId, email: address('one-more') } })).toBeNull();
    } finally {
      await call('root', settingsRoute.PUT, { method: 'PUT', body: { perInviterPerDay: 100 } });
    }
  });

  it('never emails an address that asked not to be, and takes that only from a signed link', async () => {
    await invited(address('quiet'));
    const query = queryIn(lastEmail(), 'stop');
    expect((await call(null, stop, { query: query.replace(/s=.*/, 's=forged'), body: {} })).status).toBe(400);
    expect((await call(null, stop, { query, body: {} })).status).toBe(200);
    await prisma.emailInvitation.updateMany({ where: { universeId, email: address('quiet') }, data: { status: 'cancelled' } });
    mail.mockClear();
    const again = await invite(address('quiet'));
    expect(again.status).toBe(201);
    expect(mail).not.toHaveBeenCalled();
    const row = await prisma.emailInvitation.findUniqueOrThrow({ where: { id: again.body.invitation.id } });
    expect(row.deliveryFailedAt).not.toBeNull();
  });

  it('withdraws a reported invitation and shows the report to super admins', async () => {
    const { id, token } = await invited(address('annoyed'), 'owner', { message: 'Buy things' });
    const query = queryIn(lastEmail(), 'report');
    expect((await call(null, report, { query: `i=${id}&s=forged`, body: {} })).status).toBe(400);
    expect((await call(null, report, { query, body: { reason: 'I don’t know them' } })).status).toBe(200);
    const row = await prisma.emailInvitation.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: 'cancelled', reportReason: 'I don’t know them' });
    expect(await prisma.emailOptOut.findUnique({ where: { emailHash: emailHash(address('annoyed')) } })).toMatchObject({ source: 'report' });
    expect((await call('sam', claim, { body: { token } })).status).toBe(404);
    const seen = await call('root', settingsRoute.GET);
    expect(seen.body.reports.find((entry: { id: string }) => entry.id === id)).toMatchObject({ reportReason: 'I don’t know them', message: 'Buy things' });
  });

  it('marks a bounce on the invitation, only from a signed report', async () => {
    mail.mockImplementation(async () => ({ ok: true, id: `msg-${tag}` }));
    const { id } = await invited(address('bounce'));
    const body = JSON.stringify({ type: 'email.bounced', data: { email_id: `msg-${tag}` } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', Buffer.from(webhookSecret.slice(6), 'base64')).update(`evt.${timestamp}.${body}`).digest('base64');
    const headers = { 'svix-id': 'evt', 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}` };
    expect((await call(null, events, { body, headers: { ...headers, 'svix-signature': 'v1,AAAA' } })).status).toBe(401);
    expect((await prisma.emailInvitation.findUniqueOrThrow({ where: { id } })).deliveryFailedAt).toBeNull();
    expect((await call(null, events, { body, headers })).status).toBe(200);
    expect((await prisma.emailInvitation.findUniqueOrThrow({ where: { id } })).deliveryFailedAt).not.toBeNull();
    const list = await call('owner', listInvitations);
    expect(list.body.emailInvitations.find((row: { id: string }) => row.id === id)).toMatchObject({ deliveryFailed: true });
  });
});
