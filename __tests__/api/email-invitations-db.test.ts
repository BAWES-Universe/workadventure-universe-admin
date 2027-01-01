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
import { notifyInvitation } from '@/lib/push-messages';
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
import { GET as attention } from '@/app/api/me/attention/route';
import { POST as stop } from '@/app/api/email/stop/route';
import { POST as report } from '@/app/api/email/report/route';
import { POST as events } from '@/app/api/email/events/route';
import * as settingsRoute from '@/app/api/admin/invitation-emails/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const session = getSessionUser as jest.Mock;
const mail = sendEmail as jest.Mock;
const notified = notifyInvitation as jest.Mock;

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
        data: { uuid: `${who}-${tag}`, email: address(who), name: who, signInEmail: address(who), signInEmailVerified: true },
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
    notified.mockReset();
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
    const late = await prisma.user.create({ data: { uuid: `later-${tag}`, email: address('later'), name: 'later', signInEmail: address('later'), signInEmailVerified: true } });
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
    const user = await prisma.user.create({ data: { uuid: `verified-${tag}`, email: address('verified'), name: 'verified', signInEmail: address('verified'), signInEmailVerified: true } });
    people.verified = user.id;
    expect((await call('verified', myInvitations)).body.invitations).toEqual([]);
    await claimForVerifiedAddress(user.id, address('verified').toUpperCase());
    expect((await call('verified', myInvitations)).body.invitations.map((row: { id: string }) => row.id)).toEqual([id]);
  });

  it('never lets an address the sign-in service has not checked claim or accept', async () => {
    const issuer = process.env.OIDC_ISSUER;
    delete process.env.OIDC_ISSUER;
    const { id, token } = await invited(address('unchecked'));
    const user = await prisma.user.create({
      data: { uuid: `unchecked-${tag}`, email: address('unchecked'), name: 'unchecked', signInEmail: address('unchecked'), signInEmailVerified: false },
    });
    people.unchecked = user.id;
    expect(await call('unchecked', claim, { body: { token } })).toMatchObject({ status: 403, body: { why: 'unverified', confirmUrl: null } });
    process.env.OIDC_ISSUER = 'https://auth.example.test/application/o/universe/';
    expect((await call('unchecked', claim, { body: { token } })).body.confirmUrl).toBe(
      'https://auth.example.test/flows/-/default/authentication/?next=%2Fif%2Fflow%2Fverify-email%2F',
    );
    if (issuer === undefined) delete process.env.OIDC_ISSUER;
    else process.env.OIDC_ISSUER = issuer;
    // Even tied to them by an earlier, checked sign-in, accepting looks again
    await prisma.emailInvitation.update({ where: { id }, data: { claimedByUserId: user.id } });
    expect((await call('unchecked', accept, { params: { id }, body: {} })).status).toBe(403);
    expect(await prisma.universeMember.findUnique({ where: { universeId_userId: { universeId, userId: user.id } } })).toBeNull();
  });

  it('leaves out a world deleted since, and refuses only when none is left', async () => {
    const [b, c] = await Promise.all(
      ['b', 'c'].map((slug) => prisma.world.create({ data: { universeId, slug: `${slug}-${tag}`, name: slug } })),
    );
    const { id } = await invited(address('roam'), 'owner', { worlds: { allWorlds: false, worldIds: [b.id, c.id] } });
    const user = await prisma.user.create({
      data: { uuid: `roam-${tag}`, email: address('roam'), name: 'roam', signInEmail: address('roam'), signInEmailVerified: true },
    });
    people.roam = user.id;
    await prisma.world.delete({ where: { id: b.id } });
    expect((await call('owner', one.POST, { params: { invitationId: id }, body: {} })).status).toBe(200);
    expect((await call('roam', claim, { body: { token: tokenIn(lastEmail()) } })).status).toBe(200);
    expect((await call('roam', accept, { params: { id }, body: {} })).status).toBe(200);
    const member = await prisma.universeMember.findUniqueOrThrow({ where: { universeId_userId: { universeId, userId: people.roam } } });
    expect(member.worldIds).toEqual([c.id]);
  });

  it('shows it in the app at once to a checked address however sign-in spells it, and not after a report', async () => {
    const user = await prisma.user.create({
      data: { uuid: `cased-${tag}`, email: address('cased'), name: 'cased', signInEmail: address('Cased'), signInEmailVerified: true },
    });
    people.cased = user.id;
    const first = await invited(address('cased'));
    expect((await prisma.emailInvitation.findUniqueOrThrow({ where: { id: first.id } })).claimedByUserId).toBe(user.id);
    expect((await call(null, report, { query: queryIn(lastEmail(), 'report'), body: {} })).status).toBe(200);
    const again = await invite(address('cased'));
    expect(again.status).toBe(201);
    expect((await prisma.emailInvitation.findUniqueOrThrow({ where: { id: again.body.invitation.id } })).claimedByUserId).toBeNull();
  });

  it('shows one sent again after it expired to an account made meanwhile, and tells them once', async () => {
    const { id } = await invited(address('renewed'));
    await prisma.emailInvitation.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const user = await prisma.user.create({
      data: { uuid: `renewed-${tag}`, email: address('renewed'), name: 'renewed', signInEmail: address('renewed'), signInEmailVerified: true },
    });
    people.renewed = user.id;
    // Signing in passes over an expired one
    await claimForVerifiedAddress(user.id, address('renewed'));
    expect((await call('renewed', myInvitations)).body.invitations).toEqual([]);
    expect(notified).not.toHaveBeenCalled();

    const sendAgain = () => call('owner', one.POST, { params: { invitationId: id }, body: {} });
    expect((await sendAgain()).status).toBe(200);
    expect((await call('renewed', myInvitations)).body.invitations.map((row: { id: string }) => row.id)).toEqual([id]);
    expect(notified.mock.calls).toEqual([[expect.objectContaining({ id: user.id }), { id: universeId, name: 'Email test' }]]);
    expect((await sendAgain()).status).toBe(200);
    expect(notified).toHaveBeenCalledTimes(1);
    expect(mail).toHaveBeenCalledTimes(3);
  });

  it('counts for attention only what the list shows, also after every world it named is gone', async () => {
    const world = await prisma.world.create({ data: { universeId, slug: `gone-${tag}`, name: 'gone' } });
    const user = await prisma.user.create({
      data: { uuid: `badge-${tag}`, email: address('badge'), name: 'badge', signInEmail: address('badge'), signInEmailVerified: true },
    });
    people.badge = user.id;
    await invited(address('badge'), 'owner', { worlds: { allWorlds: false, worldIds: [world.id] } });
    const seen = async () => [(await call('badge', attention)).body.invitations, (await call('badge', myInvitations)).body.invitations.length];
    expect(await seen()).toEqual([1, 1]);
    await prisma.world.delete({ where: { id: world.id } });
    expect(await seen()).toEqual([0, 0]);
  });

  it('takes _ in an address as itself, never as any character', async () => {
    const stranger = await prisma.user.create({
      data: { uuid: `axb-${tag}`, email: address('axb'), name: 'axb', signInEmail: address('axb'), signInEmailVerified: true },
    });
    people.axb = stranger.id;
    const other = await invited(address('a_b'));
    expect((await prisma.emailInvitation.findUniqueOrThrow({ where: { id: other.id } })).claimedByUserId).toBeNull();
    const owner = await prisma.user.create({
      data: { uuid: `c_d-${tag}`, email: address('c_d'), name: 'c_d', signInEmail: address('C_D'), signInEmailVerified: true },
    });
    people.cd = owner.id;
    const theirs = await invited(address('c_d'));
    expect((await prisma.emailInvitation.findUniqueOrThrow({ where: { id: theirs.id } })).claimedByUserId).toBe(owner.id);
  });

  it('writes on the row when something stops the email after the answer', async () => {
    mail.mockImplementation(async () => {
      throw new Error('no network');
    });
    const sent = await invite(address('broken'));
    expect(sent.status).toBe(201);
    expect((await prisma.emailInvitation.findUniqueOrThrow({ where: { id: sent.body.invitation.id } })).deliveryFailedAt).not.toBeNull();
  });

  it('pages the waiting invitations by email', async () => {
    const before = (await call('owner', listInvitations)).body.emailTotal as number;
    await prisma.emailInvitation.createMany({
      data: Array.from({ length: 205 }, (_, index) => ({
        universeId,
        email: address(`bulk-${index}`),
        invitedByUserId: people.owner,
        allWorlds: true,
        tokenHash: `${tag}-bulk-${index}`,
        expiresAt: new Date(Date.now() + 1000 * 60 * 60),
      })),
    });
    const first = (await call('owner', listInvitations)).body;
    expect(first.emailInvitations).toHaveLength(200);
    expect(first.emailTotal).toBe(before + 205);
    const second = (await call('owner', listInvitations, { query: `emailCursor=${first.nextEmailCursor}` })).body;
    expect(second.emailInvitations).toHaveLength(before + 5);
    expect(second.nextEmailCursor).toBeNull();
    const seen = new Set([...first.emailInvitations, ...second.emailInvitations].map((row: { id: string }) => row.id));
    expect(seen.size).toBe(before + 205);
    await prisma.emailInvitation.deleteMany({ where: { universeId, tokenHash: { startsWith: `${tag}-bulk-` } } });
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
    expect(row.deliveryFailedAt).toBeNull();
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

    // A complaint stops emails to the address it names, even about a send we no longer hold the number of
    const complaint = JSON.stringify({ type: 'email.complained', data: { email_id: 'an-earlier-send', to: [address('bounce')] } });
    const signed = createHmac('sha256', Buffer.from(webhookSecret.slice(6), 'base64')).update(`evt.${timestamp}.${complaint}`).digest('base64');
    expect((await call(null, events, { body: complaint, headers: { ...headers, 'svix-signature': `v1,${signed}` } })).status).toBe(200);
    expect(await prisma.emailOptOut.findUnique({ where: { emailHash: emailHash(address('bounce')) } })).toMatchObject({ source: 'complaint' });
  });

  it('refuses a webhook secret that would sign with nothing', async () => {
    expect((await call('root', settingsRoute.PUT, { method: 'PUT', body: { webhookSecret: 'whsec_!!!!!!!!' } })).status).toBe(400);
  });
});
