/** Run on disposable migrated PostgreSQL with ROLES_DB_TEST=yes. Every delivery ends at the in-memory transport. */
import { randomUUID } from 'node:crypto';
import webpush from 'web-push';
import { prisma } from '@/lib/db';
import { orderedPair } from '@/lib/friends';
import { deliverFriendNotices, friendCameIn, friendWentLive, sendNextFriendNotice } from '@/lib/push-friends';
import { updatePushSettings } from '@/lib/push-settings';

jest.mock('web-push', () => ({
  __esModule: true,
  default: { sendNotification: jest.fn() },
  WebPushError: class extends Error {},
}));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const transport = webpush.sendNotification as jest.Mock;
const env = { ...process.env };
const slug = 'visit-' + randomUUID();
const slugs = { universe: slug, world: 'main', room: 'lobby' };
const actor = randomUUID(), owner = randomUUID(), roomId = randomUUID();
const visitor = () => friendCameIn(actor, roomId);
const live = () => friendWentLive(actor, slugs);
const pending = () => prisma.pushSend.findFirstOrThrow({ where: { userId: owner } });
const recover = () => prisma.pushSend.updateMany({ where: { userId: owner, dueAt: { not: null } }, data: { dueAt: new Date(0) } });
const device = (id: string) => prisma.pushDevice.create({
  data: { id, userId: owner, endpoint: 'https://push.example.test/' + id, p256dh: 'example', auth: 'example', label: 'Device' },
});
const first = randomUUID(), second = randomUUID();
const opts = { friendInRoom: true, friendLive: true };

run('durable friend notices', () => {
  beforeAll(async () => {
    process.env.VAPID_PUBLIC_KEY = 'B' + 'x'.repeat(86);
    process.env.VAPID_PRIVATE_KEY = 'example';
    process.env.VAPID_SUBJECT = 'mailto:test@example.test';
    await prisma.user.createMany({ data: [{ id: owner, uuid: owner, name: 'Noura' }, { id: actor, uuid: actor, name: 'Ali' }] });
    await prisma.friendship.create({ data: { ...orderedPair(actor, owner), status: 'accepted' } });
    const universe = await prisma.universe.create({ data: { ownerId: owner, slug, name: 'Example' } });
    const world = await prisma.world.create({ data: { universeId: universe.id, name: 'Main', slug: slugs.world } });
    await prisma.room.create({ data: { id: roomId, slug: slugs.room, name: 'Lobby', worldId: world.id } });
  });

  beforeEach(async () => {
    transport.mockReset().mockResolvedValue({ statusCode: 201 });
    await prisma.pushSend.deleteMany({ where: { userId: { in: [owner, actor] } } });
    await prisma.playerBlock.deleteMany({ where: { blockerId: { in: [owner, actor] } } });
    await prisma.pushDevice.deleteMany({ where: { userId: owner } });
    await device(first);
    await updatePushSettings(owner, opts);
  });

  afterAll(async () => {
    process.env = env;
    await prisma.universe.deleteMany({ where: { slug } });
    await prisma.user.deleteMany({ where: { id: { in: [owner, actor] } } });
    await prisma.$disconnect();
  });

  it.each([['friendInRoom', visitor, 3600], ['friendLive', live, 900]] as const)(
    '%s survives a stop before dispatch and two recovery workers compete for one lease',
    async (kind, queue, seconds) => {
      const queued = (await Promise.all([queue(), queue(), queue(), queue()])).flat();
      expect(queued).toHaveLength(1);
      expect((await pending()).sentAt).toBeNull();
      expect(transport).not.toHaveBeenCalled();
      expect(await sendNextFriendNotice()).toBe(false);
      await recover();
      const workers = await Promise.all([sendNextFriendNotice(), sendNextFriendNotice()]);
      expect(workers.filter(Boolean)).toHaveLength(1);
      expect(transport).toHaveBeenCalledTimes(1);
      const message = JSON.parse(transport.mock.calls[0][1]);
      expect(message.friend).toEqual({ id: queued[0].noticeId, kind, roomName: 'Lobby', expiresAt: queued[0].queuedAt.getTime() + seconds * 1000 });
      expect(transport.mock.calls[0][2].TTL).toBeLessThanOrEqual(seconds);
      expect(await pending()).toMatchObject({ sentAt: expect.any(Date), dueAt: null, claim: null, roomId: null, deviceIds: [] });
      await deliverFriendNotices(queued); // Old process woke up after the new one finished.
      expect(transport).toHaveBeenCalledTimes(1);
      expect(await queue()).toHaveLength(0);
    },
  );

  it('keeps the first receipt across a stop and retries only the original unconfirmed device', async () => {
    await device(second);
    const rows = await visitor();
    const id = rows[0].noticeId;
    transport.mockImplementation(async ({ endpoint }) => {
      if (endpoint.endsWith(second)) throw new Error('transport unavailable');
      return { statusCode: 201 };
    });
    await deliverFriendNotices(rows);
    expect(await pending()).toMatchObject({ acceptedBy: [first], noticeId: id, sentAt: expect.any(Date), dueAt: expect.any(Date) });
    await device(randomUUID());
    transport.mockReset().mockResolvedValue({ statusCode: 201 });
    await recover();
    expect(await sendNextFriendNotice()).toBe(true);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][0].endpoint).toContain(second);
    expect(JSON.parse(transport.mock.calls[0][1]).friend.id).toEqual(id);
    expect((await pending()).dueAt).toBeNull();
  });

  it('keeps a stable identity across a lost acceptance and a failed completion write', async () => {
    const rows = await live();
    const original = jest.spyOn(prisma.pushSend, 'updateMany').mockRejectedValueOnce(new Error('receipt')).mockRejectedValueOnce(new Error('completion'));
    try {
      await deliverFriendNotices(rows);
    } finally {
      original.mockRestore();
    }
    expect((await pending()).sentAt).toBeNull();
    await recover();
    await sendNextFriendNotice();
    expect(transport).toHaveBeenCalledTimes(2);
    expect(JSON.parse(transport.mock.calls[0][1]).friend).toEqual(JSON.parse(transport.mock.calls[1][1]).friend);
    expect(transport.mock.calls[0][2].topic).toBe(transport.mock.calls[1][2].topic);
    expect((await pending()).sentAt).toBeInstanceOf(Date);
  });

  it.each([['visit', visitor], ['live', live]] as const)(
    'holds the %s interval after a lost receipt even if recovery finds the recipient opted out',
    async (_, queue) => {
      const rows = await queue();
      const original = jest.spyOn(prisma.pushSend, 'updateMany')
        .mockRejectedValueOnce(new Error('receipt')).mockRejectedValueOnce(new Error('completion'));
      try {
        await deliverFriendNotices(rows);
      } finally {
        original.mockRestore();
      }
      expect(transport).toHaveBeenCalledTimes(1);
      expect((await pending()).sentAt).toBeNull();
      await updatePushSettings(owner, { friendInRoom: false, friendLive: false });
      await recover();
      expect(await sendNextFriendNotice()).toBe(true);
      await updatePushSettings(owner, opts);
      await prisma.pushSend.updateMany({ where: { userId: actor, tag: 'live-report' }, data: { queuedAt: new Date(0) } });
      expect(await queue()).toHaveLength(0);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(await pending()).toMatchObject({ sentAt: null, noticeId: null, deviceIds: [], dueAt: null });
    },
  );

  it('never resends if a stop happened after all receipts and before completion', async () => {
    const [row] = await visitor();
    await prisma.pushSend.updateMany({ where: { noticeId: row.noticeId }, data: { acceptedBy: [first], sentAt: new Date() } });
    await recover();
    await sendNextFriendNotice();
    expect(transport).not.toHaveBeenCalled();
    expect((await pending()).dueAt).toBeNull();
    expect(await visitor()).toHaveLength(0);
  });

  it.each([['recipient', owner, actor], ['sender', actor, owner]])('a new block by the %s stops both kinds during recovery', async (_, blockerId, blockedId) => {
    expect(await visitor()).toHaveLength(1);
    expect(await live()).toHaveLength(1);
    await prisma.playerBlock.create({ data: { blockerId, blockedId } });
    await recover();
    expect(await sendNextFriendNotice()).toBe(true);
    expect(await sendNextFriendNotice()).toBe(true);
    expect(transport).not.toHaveBeenCalled();
    expect(await prisma.pushSend.count({ where: { userId: owner } })).toBe(0);
  });

  it('honours a later opt-out and never queues either kind while off', async () => {
    expect(await visitor()).toHaveLength(1);
    expect(await live()).toHaveLength(1);
    await updatePushSettings(owner, { friendInRoom: false, friendLive: false });
    await recover();
    await sendNextFriendNotice();
    await sendNextFriendNotice();
    expect(transport).not.toHaveBeenCalled();
    await prisma.pushSend.deleteMany({ where: { userId: actor } });
    expect(await visitor()).toHaveLength(0);
    expect(await live()).toHaveLength(0);
  });

  it('expires both original lifetimes without a late push or a false receipt', async () => {
    await visitor();
    await live();
    await prisma.pushSend.updateMany({ where: { userId: owner }, data: { queuedAt: new Date(Date.now() - 60 * 60 * 1000), dueAt: new Date(0) } });
    await sendNextFriendNotice();
    await sendNextFriendNotice();
    expect(transport).not.toHaveBeenCalled();
    const slots = await prisma.pushSend.findMany({ where: { userId: owner } });
    expect(slots).toHaveLength(2);
    for (const slot of slots) expect(slot).toMatchObject({ sentAt: null, dueAt: null, deviceIds: [], actorId: null, roomId: null });
    expect(await visitor()).toHaveLength(0);
  });

  it.each([['visit', visitor, 24], ['broadcast', live, 1]] as const)('keeps the full %s interval even after a late receipt', async (_, queue, hours) => {
    await deliverFriendNotices(await queue());
    const old = new Date(Date.now() - hours * 60 * 60 * 1000 - 1);
    const ageReport = () => prisma.pushSend.updateMany({ where: { tag: 'live-report', userId: actor }, data: { queuedAt: new Date(0) } });
    await ageReport();
    await prisma.pushSend.updateMany({ where: { userId: owner }, data: { queuedAt: old } });
    expect(await queue()).toHaveLength(0);
    await ageReport();
    await prisma.pushSend.updateMany({ where: { userId: owner }, data: { sentAt: old } });
    const rows = await queue();
    expect(rows).toHaveLength(1);
    await deliverFriendNotices(rows);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(JSON.parse(transport.mock.calls[1][1]).friend.id).not.toBe(JSON.parse(transport.mock.calls[0][1]).friend.id);
  });

  it('omits a broadcast entirely if a block is in place before queueing', async () => {
    await prisma.playerBlock.create({ data: { blockerId: actor, blockedId: owner } });
    expect(await live()).toHaveLength(0);
    expect(await visitor()).toHaveLength(0);
    expect(transport).not.toHaveBeenCalled();
  });
});
