import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { removePerson, changePart } from '@/lib/brick-members';
import { teamApps } from '@/lib/brick-team-apps';
import { teamPosts } from '@/lib/brick-team-posts';
import { runTeamPosts } from '@/lib/brick-team-post-worker';
import { retireTeamSignIns } from '@/lib/brick-team-signins';
import { getAdapter } from '@/lib/app-adapter';
import { meterUse } from '@/lib/app-adapter/ready-made';
import { POST as start } from '@/app/api/bricks/[id]/team-apps/route';
import { POST as startFromChat } from '@/app/api/bots/[id]/team-apps/route';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/app-adapter', () => ({ getAdapter: jest.fn() }));
jest.mock('@/lib/app-adapter/ready-made', () => ({
  meterUse: jest.fn().mockResolvedValue({ recorded: true, eventId: 'step', provider: 'composio' }),
  recordOutcome: jest.fn(),
}));
jest.mock('@/lib/capability-pause', () => ({ appCallIsPaused: async () => false }));
jest.mock('@/lib/app-adapter/settings', () => ({
  readOverridesNow: async () => new Map([['instagram', { name: 'Instagram' }], ['calendar', { name: 'Calendar' }]]),
}));
jest.mock('@/lib/provider-apps/resolve', () => ({
  resolveOnApp: async (key: string) => ({ key, name: key === 'instagram' ? 'Instagram' : 'Calendar', connect: key === 'keys' ? 'key' : 'signIn' }),
}));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const newPerson = (name: string) => ({ id: randomUUID(), uuid: randomUUID(), name, email: randomUUID() + '@example.test' });
const [adam, sara, omar] = ['Adam', 'Sara', 'Omar'].map(newPerson);
const member = (person: typeof adam) => ({ service: false, userId: person.id });
const connect = { action: 'connect', key: 'instagram', confirmed: true };
const roomId = '!' + randomUUID();
const env = process.env;
const fetchBefore = global.fetch;
const redirect = () => 'https://game.test/back';
const status = jest.fn();
const use = jest.fn();
const begin = jest.fn();
const drop = jest.fn();
const req = (body: unknown, query = '') => new NextRequest('https://orbit.test/api?' + query, {
  method: 'POST', headers: { authorization: 'Bearer ' + process.env.BOT_SERVICE_TOKEN }, body: JSON.stringify(body),
});

run('the team signs in on migrated PostgreSQL', () => {
  let botId = '';
  beforeAll(async () => {
    process.env = { ...env, BOT_SERVICE_TOKEN: randomUUID() };
    await prisma.user.createMany({ data: [adam, sara, omar] });
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    (getSessionUser as jest.Mock).mockResolvedValue(sara);
    (getAdapter as jest.Mock).mockReturnValue({ startConnect: begin, connectionStatus: status, use, dropConnectedAccount: drop });
    begin.mockImplementation(async () => ({ providerAccountId: randomUUID(), redirectUrl: 'https://accounts.test/connect' }));
    status.mockResolvedValue('active');
    use.mockImplementation(async ({ tool }) => ({
      ok: true, data: tool === 'INSTAGRAM_GET_USER_INFO' ? { username: 'sunset', id: '62' } : { data: { id: '938' } },
    }));
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ url: 'https://images.test/approved.jpg' }) });
    botId = (await prisma.bot.create({ data: { ownerId: adam.id, name: 'Social' } })).id;
    await prisma.brickMember.createMany({ data: [sara, omar].map((who) => ({
      botId, userId: who.id, state: 'joined', part: who === sara ? 'runs' : 'uses', joinedAt: new Date(),
    })) });
    await prisma.brickTeamChat.create({ data: { botId, roomId } });
  });
  afterEach(async () => {
    global.fetch = fetchBefore;
    await prisma.bot.deleteMany({ where: { id: botId } });
    await retireTeamSignIns();
  });
  afterAll(async () => {
    process.env = env;
    await prisma.user.deleteMany({ where: { id: { in: [adam.id, sara.id, omar.id] } } });
  });

  async function signedIn() {
    await teamApps(botId, member(sara), connect, redirect);
    return (await teamApps(botId, member(sara))).apps[0];
  }
  async function draft(appId: string) {
    return (await teamPosts(botId, member(omar), {
      action: 'draft', appId, requestId: randomUUID(), text: 'Open evening', imageEventId: '$team-picture',
    })).posts[0];
  }

  it('requires the warning confirmation and a runner in Play, even with a valid service sender', async () => {
    const ctx = { params: Promise.resolve({ id: botId }) };
    expect((await start(req({ ...connect, confirmed: false }), ctx)).status).toBe(400);
    expect((await startFromChat(req(connect, 'userUuid=' + adam.uuid), ctx)).status).toBe(403);
    (getSessionUser as jest.Mock).mockResolvedValue(omar);
    expect((await start(req(connect), ctx)).status).toBe(403);
    await expect(teamApps(botId, member(adam), { ...connect, key: 'keys' }, redirect)).rejects.toMatchObject({ status: 404 });
    expect(begin).not.toHaveBeenCalled();
  });

  it('uses a distinct team identity and a provider-confirmed public label only', async () => {
    const response = await start(req({ ...connect, returnUrl: 'https://elsewhere.test/' }), { params: Promise.resolve({ id: botId }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ url: 'https://accounts.test/connect', apps: [{ needsSignIn: true }] });
    expect(begin.mock.calls[0][0].person).not.toEqual(sara.id);
    expect(begin.mock.calls[0][0].returnUrl).not.toContain('elsewhere.test');
    status.mockResolvedValueOnce('pending');
    expect((await teamApps(botId, member(sara))).apps[0].needsSignIn).toBe(true);
    const ready = await teamApps(botId, member(sara));
    expect(ready.apps[0]).toMatchObject({ account: '@sunset', signedInBy: 'Sara', mine: true, post: 'asksFirst' });
    expect((await teamApps(botId, member(omar))).apps[0].mine).toBe(false);
    expect(JSON.stringify(ready)).not.toContain('providerAccountId');
    expect(await prisma.appConnection.count({ where: { ownerId: { in: [sara.id, adam.id] } } })).toBe(0);
    await expect(teamApps(botId, member(adam), connect, redirect)).rejects.toMatchObject({ status: 409 });
  });

  it('supports other signed-in tools and leaves personal grants alone', async () => {
    await teamApps(botId, member(sara), { ...connect, key: 'calendar' }, redirect);
    const view = await teamApps(botId, member(sara));
    expect(view.apps[0]).toMatchObject({ key: 'calendar', needsSignIn: false, canPost: false });
    expect(use).not.toHaveBeenCalled();
    expect(view.available).toContainEqual({ key: 'instagram', name: 'Instagram' });
  });

  it('a member cannot change policy, and removal clears even a pending sign-in', async () => {
    const [slot] = (await teamApps(botId, member(sara), connect, redirect)).apps;
    await expect(teamApps(botId, member(omar), { action: 'policy', id: slot.id, post: 'rightAway' })).rejects.toMatchObject({ status: 403 });
    await removePerson(botId, adam.id, sara.uuid);
    await expect(teamApps(botId, member(sara))).rejects.toMatchObject({ status: 404 });
    expect(await prisma.brickTeamSignIn.count({ where: { appId: slot.id } })).toBe(0);
    expect((await teamApps(botId, member(adam))).apps[0].needsSignIn).toBe(true);
    await retireTeamSignIns();
    expect(drop).toHaveBeenCalledTimes(1);
  });

  it('uses only the team connection and charges the planner once per provider action under competing workers', async () => {
    const app = await signedIn();
    await teamApps(botId, member(adam), { action: 'policy', id: app.id, post: 'rightAway' });
    const card = await draft(app.id);
    expect(card.status).toBe('pending');
    expect(global.fetch).not.toHaveBeenCalled();
    await teamPosts(botId, member(sara), { action: 'approve', id: card.id, revision: card.revision });
    await Promise.all([runTeamPosts(), runTeamPosts()]);
    const delivery = use.mock.calls.map(([arg]) => arg);
    expect(delivery.map((a) => a.tool)).toEqual(['INSTAGRAM_GET_USER_INFO', 'INSTAGRAM_POST_IG_USER_MEDIA', 'INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH']);
    expect(delivery[1].arguments).toEqual({ ig_user_id: '62', image_url: 'https://images.test/approved.jpg', caption: 'Open evening' });
    expect(delivery[2].arguments.creation_id).toBe('938');
    expect(delivery.every((a) => a.providerAccountId === delivery[0].providerAccountId && a.person === begin.mock.calls[0][0].person)).toBe(true);
    expect((meterUse as jest.Mock).mock.calls.slice(1).map(([arg]) => arg.ownerId)).toEqual([omar.id, omar.id]);
    expect((await teamPosts(botId, member(adam))).posts[0].status).toBe('sent');
  });

  it('keeps a paused post on a signer change and requires the replacement to take over', async () => {
    const app = await signedIn();
    const card = await draft(app.id);
    await teamPosts(botId, member(adam), { action: 'approve', id: card.id, revision: card.revision });
    await changePart(botId, adam.id, sara.uuid, 'uses');
    expect((await teamApps(botId, member(adam))).apps[0].needsSignIn).toBe(true);
    await teamApps(botId, member(adam), { ...connect, id: app.id }, redirect);
    await teamApps(botId, member(adam));
    await runTeamPosts();
    expect((await teamPosts(botId, member(adam))).posts[0]).toMatchObject({ status: 'paused', approvedBy: null, text: 'Open evening' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('keeps Stop effective while preparing a photo and prevents the final publish', async () => {
    const app = await signedIn();
    const post = await draft(app.id);
    await teamPosts(botId, member(sara), { action: 'approve', id: post.id, revision: post.revision });
    let stopped = false;
    use.mockImplementationOnce(async () => {
      const card = (await teamPosts(botId, member(adam))).posts[0];
      if (card.canStop) {
        await teamPosts(botId, member(adam), { action: 'stop', id: card.id, revision: card.revision });
        stopped = true;
      }
      return { ok: true, data: { id: '88' } };
    });
    await runTeamPosts();
    expect(stopped).toBe(true);
    expect((await teamPosts(botId, member(adam))).posts[0].status).toBe('stopped');
    expect(use.mock.calls.map(([arg]) => arg.tool)).toEqual(['INSTAGRAM_GET_USER_INFO', 'INSTAGRAM_POST_IG_USER_MEDIA']);
  });

  it('does not publish when a signer leaves while an image is being made ready', async () => {
    const app = await signedIn();
    const post = await draft(app.id);
    await teamPosts(botId, member(adam), { action: 'approve', id: post.id, revision: post.revision });
    use.mockImplementationOnce(async () => {
      await removePerson(botId, adam.id, sara.uuid);
      return { ok: true, data: { id: '88' } };
    });
    await runTeamPosts();
    expect((await teamPosts(botId, member(adam))).posts[0].status).toBe('paused');
    expect(use.mock.calls.map(([arg]) => arg.tool)).not.toContain('INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH');
  });

  it('keeps work paused when the provider ends the sign-in', async () => {
    const app = await signedIn();
    const post = await draft(app.id);
    await teamPosts(botId, member(adam), { action: 'approve', id: post.id, revision: post.revision });
    status.mockResolvedValue('failed');
    await runTeamPosts();
    expect((await teamPosts(botId, member(adam))).posts[0].status).toBe('paused');
    expect((await teamApps(botId, member(adam))).apps[0].needsSignIn).toBe(true);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('accepts a late provider response only for the attempt that still owns the slot', async () => {
    await teamApps(botId, member(sara), connect, redirect);
    status.mockImplementationOnce(async () => {
      await teamApps(botId, member(adam), connect, redirect);
      return 'active';
    });
    expect((await teamApps(botId, member(sara))).apps[0].needsSignIn).toBe(true);
    expect((await teamApps(botId, member(adam))).apps[0].signedInBy).toBe('Adam');
  });

  it('keeps a draft made during sign-in available for takeover with the newly confirmed account', async () => {
    const pending = await teamApps(botId, member(sara), connect, redirect);
    const card = await draft(pending.apps[0].id);
    expect(card.status).toBe('pending');
    await teamApps(botId, member(sara));
    const [paused] = (await teamPosts(botId, member(adam))).posts;
    expect(paused.status).toBe('paused');
    const taken = await teamPosts(botId, member(adam), { action: 'takeOver', id: paused.id, revision: paused.revision });
    expect(taken.posts[0]).toMatchObject({ text: card.text, account: '@sunset', status: 'pending', approvedBy: null });
  });
});
