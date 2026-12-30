import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { changePart, leaveBrick, removePerson } from '@/lib/brick-members';
import type { TeamDelivery } from '@/lib/brick-team-delivery';
import { runTeamPosts } from '@/lib/brick-team-post-worker';
import { teamPosts } from '@/lib/brick-team-posts';
import { GET, POST } from '@/app/api/bots/[id]/team-posts/route';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const token = randomUUID();
const people = ['Adam', 'Sara', 'Omar', 'Lina'].map((name) => ({ id: randomUUID(), uuid: randomUUID(), name }));
const [adam, sara, omar, lina] = people;
const roomId = '!' + randomUUID();
const imageEventId = '$' + randomUUID();
let botId = '';
let appId = '';
const person = (who: typeof adam) => ({ service: false, userId: who.id });
const call = (who: typeof adam, body?: unknown) => teamPosts(botId, person(who), body);
const service = (who: typeof adam, body?: unknown, room: string | null = roomId) => {
  const url = new URL('https://orbit.test/api/bots/' + botId + '/team-posts');
  url.searchParams.set('userUuid', who.uuid);
  if (room) url.searchParams.set('roomId', room);
  const request = new NextRequest(url, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (body ? POST : GET)(request, { params: Promise.resolve({ id: botId }) });
};
const draft = () => ({ action: 'draft', requestId: randomUUID(), appId, text: 'Open on Friday.', imageEventId });
const tap = (action: string, post: { id: string; revision: number }) => ({ action, id: post.id, revision: post.revision });
const find = async (id: string) => prisma.brickTeamPost.findUniqueOrThrow({ where: { id } });
const approve = async (who = omar) => {
  const { posts: [post] } = await call(who, draft());
  return (await call(adam, tap('approve', post))).posts[0];
};

run('a shared post and its first yes on PostgreSQL', () => {
  const env = process.env;
  beforeAll(async () => {
    process.env = { ...env, BOT_SERVICE_TOKEN: token };
    await prisma.user.createMany({ data: people });
  });

  beforeEach(async () => {
    botId = (await prisma.bot.create({ data: { ownerId: adam.id, name: 'Social' } })).id;
    await prisma.brickTeamChat.create({ data: { botId, roomId } });
    await prisma.brickMember.createMany({ data: [sara, omar, lina].map((who) => ({
      botId, userId: who.id, joinedAt: new Date(), part: who === sara ? 'runs' : 'uses', state: 'joined',
    })) });
    appId = (await prisma.brickTeamApp.create({
      data: { botId, key: 'instagram', name: 'Instagram', account: '@studio', signerId: adam.id },
    })).id;
  });

  afterEach(async () => {
    await prisma.bot.deleteMany({ where: { id: botId } });
  });

  afterAll(async () => {
    process.env = env;
    await prisma.user.deleteMany({ where: { id: { in: people.map((who) => who.id) } } });
  });

  it('deduplicates a team turn, two simultaneous yeses and two workers, showing everyone who approved and when', async () => {
    const turn = draft();
    const first = await service(omar, turn);
    expect(first.status).toBe(200);
    const { postId, posts: [post] } = await first.json();
    expect(post).toMatchObject({ id: postId, text: turn.text, account: '@studio', imageEventId, status: 'pending', approvedBy: null });
    const again = await (await service(omar, turn)).json();
    expect(again.postId).toBe(postId);
    expect(again.posts).toHaveLength(1);
    await expect(call(omar, tap('approve', post))).rejects.toMatchObject({ status: 403 });
    const yes = tap('approve', post);
    const pair = await Promise.all([service(adam, yes), service(sara, yes)]);
    expect(pair.map(({ status }) => status).sort()).toEqual([200, 409]);
    const winner = pair[0].status === 200 ? adam : sara;
    const seen = (await call(lina)).posts[0];
    expect(seen).toMatchObject({ status: 'approved', approvedBy: winner.name, approvedAt: expect.any(String), by: 'Omar' });
    const deliver = jest.fn(async (job: TeamDelivery) => {
      expect(job).toMatchObject({ botId, appId, postId, plannerId: omar.id, userUuid: omar.uuid, signerId: adam.id, text: turn.text, imageEventId, roomId });
      expect((await (await service(omar)).json()).posts[0]).toMatchObject({ status: 'sending', revision: job.revision });
      return 'sent' as const;
    });
    await Promise.all([runTeamPosts(deliver), runTeamPosts(deliver)]);
    await runTeamPosts(deliver);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(await find(postId)).toMatchObject({ status: 'sent', approverId: winner.id, sentAt: expect.any(Date) });
    await expect(call(adam, tap('stop', await find(postId)))).rejects.toMatchObject({ status: 409 });
  });

  it('requires a fresh yes after editing and respects a stop before a scheduled delivery', async () => {
    const post = await approve();
    const time = new Date(Date.now() + 3_600_000);
    const changed = (await call(omar, { ...tap('edit', post), text: 'Open on Saturday.', scheduledAt: time.toISOString() })).posts[0];
    expect(changed).toMatchObject({ status: 'pending', approvedBy: null, approvedAt: null, imageEventId });
    await expect(call(adam, tap('approve', post))).rejects.toMatchObject({ status: 409 });
    const deliver = jest.fn(async () => 'sent' as const);
    await runTeamPosts(deliver, time);
    const scheduled = (await call(sara, tap('approve', changed))).posts[0];
    await runTeamPosts(deliver);
    await expect(call(lina, tap('stop', scheduled))).rejects.toMatchObject({ status: 403 });
    await call(omar, tap('stop', scheduled));
    await runTeamPosts(deliver, time);
    expect(deliver).not.toHaveBeenCalled();
    expect((await find(post.id)).status).toBe('stopped');
  });

  it('honours Off and Right away without a model, teammate, customer, page or photo becoming a runner', async () => {
    await prisma.brickTeamApp.update({ where: { id: appId }, data: { post: 'rightAway' } });
    const personal = (await call(sara, draft())).posts[0];
    expect(personal).toMatchObject({ status: 'approved', approvedBy: 'Sara' });
    expect((await call(omar, { ...draft(), confirmed: true })).posts[0].status).toBe('pending');
    const model = await (await service(adam, draft())).json();
    expect(model.posts.find((post: {id: string}) => post.id === model.postId).status).toBe('pending');
    for (const source of ['customer', 'web', 'file', 'photo']) {
      expect((await service(sara, { ...draft(), confirmed: true, source })).status).toBe(400);
    }
    expect((await service(sara, draft(), null)).status).toBe(403);
    expect((await service(sara, draft(), '!wrong')).status).toBe(404);
    expect((await service(sara, { ...draft(), imageUrl: 'https://example.org/p.jpg' })).status).toBe(400);
    expect((await service(sara, { action: 'invite', uuid: omar.uuid })).status).toBe(400);
    await prisma.brickTeamApp.update({ where: { id: appId }, data: { post: 'off' } });
    await expect(call(adam, draft())).rejects.toMatchObject({ status: 403 });
    const deliver = jest.fn(async () => 'sent' as const);
    await runTeamPosts(deliver);
    expect(deliver).not.toHaveBeenCalled();
    expect((await find(personal.id)).status).toBe('paused');
  });

  it('keeps the approved draft on handover, requires a team sign-in and a new approval under the new planner', async () => {
    const post = await approve();
    await leaveBrick(botId, adam.id, sara.uuid);
    await expect(call(adam)).rejects.toMatchObject({ status: 404 });
    const { apps: [app], posts: [paused] } = await call(sara);
    expect(app).toMatchObject({ needsSignIn: true, signedInBy: null });
    expect(paused).toMatchObject({ status: 'paused', text: post.text, approvedAt: null });
    await expect(call(sara, tap('takeOver', paused))).rejects.toMatchObject({ status: 409 });
    await prisma.brickTeamApp.update({
      where: { id: appId }, data: { signerId: sara.id, account: '@new-studio', generation: { increment: 1 } },
    });
    const pending = (await call(sara, tap('takeOver', paused))).posts[0];
    expect(pending).toMatchObject({ status: 'pending', account: '@new-studio', by: 'Omar' });
    await call(sara, tap('approve', pending));
    const deliver = jest.fn(async () => 'sent' as const);
    await runTeamPosts(deliver);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ plannerId: sara.id, signerId: sara.id, text: post.text }));
  });

  it('pauses on removal or demotion, and refuses a stale tab or a destination on another Brick', async () => {
    const other = await prisma.bot.create({ data: { ownerId: adam.id, name: 'Other' } });
    const app = await prisma.brickTeamApp.create({ data: { key: 'instagram', botId: other.id, name: 'Other', signerId: adam.id } });
    await expect(call(sara, { ...draft(), appId: app.id })).rejects.toMatchObject({ status: 404 });
    await prisma.bot.delete({ where: { id: other.id } });
    const post = await approve();
    await removePerson(botId, sara.id, omar.uuid);
    expect((await service(omar)).status).toBe(404);
    await expect(call(omar, tap('stop', post))).rejects.toMatchObject({ status: 404 });
    expect((await find(post.id)).status).toBe('paused');
    const next = await approve(lina);
    await prisma.brickTeamApp.update({ where: { id: appId }, data: { signerId: sara.id } });
    await changePart(botId, adam.id, sara.uuid, 'uses');
    expect((await find(next.id)).status).toBe('paused');
    expect((await call(sara)).apps[0].needsSignIn).toBe(true);
  });

  it('checks the latest generation and membership, and never replays a send that might have reached its destination', async () => {
    const old = await approve();
    await prisma.brickTeamApp.update({ where: { id: appId }, data: { generation: { increment: 1 } } });
    const current = await approve(sara);
    const deliver = jest.fn(async () => { throw new Error('Unknown outcome'); });
    await runTeamPosts(deliver);
    await runTeamPosts(deliver);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await find(old.id)).status).toBe('paused');
    expect((await find(current.id)).status).toBe('failed');
    const late = await approve(lina);
    await prisma.brickMember.update({ where: { botId_userId: { botId, userId: lina.id } }, data: { state: 'left' } });
    await runTeamPosts(deliver);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await find(late.id)).status).toBe('paused');
  });
});
