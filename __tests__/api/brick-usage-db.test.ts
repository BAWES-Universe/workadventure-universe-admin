/** Disposable PostgreSQL only. Identity, services, request locks, credit books, views and first chat all use the real store. */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { topicKey } from '@/lib/brick-offers';
import { memberUsage } from '@/lib/meter-usage';
import { askForMore } from '@/lib/meter-requests';
import { costsReport } from '@/lib/meter-costs';
import { personUsage } from '@/lib/meter-person';
import { POST as ask } from '@/app/api/bricks/[id]/usage/ask-for-more/route';
import { POST as facts } from '@/app/api/bricks/[id]/usage/facts/route';
import { POST as side } from '@/app/api/bricks/[id]/usage/side-by-side/route';
import { GET as apps } from '@/app/api/bricks/[id]/apps/offerable/route';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/meter-usage', () => ({ memberUsage: jest.fn() }));
jest.mock('@/lib/app-adapter', () => ({ getAdapter: () => null }));
jest.mock('@/lib/github/app', () => ({ getGitHubApp: async () => null }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const token = `fake-${tag}`;
const inspect = memberUsage as jest.Mock;
const session = getSessionUser as jest.Mock;
const out = { canAskForMore: true, availableMicros: 634223 };
const previous = process.env.BOT_SERVICE_TOKEN;
const person = (name: string, isGuest = false) => prisma.user.create({
  data: { name, uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, isGuest },
});
type Person = Awaited<ReturnType<typeof person>>;
let owner: Person, visitor: Person, guest: Person;
let brick: string, other: string, roomBot: string, guestBot: string, home: string, disabled: string, deleted: string;
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const post = async (handler: typeof ask, id: string, personId: string, input: object = {}, key = token) =>
  handler(new NextRequest('http://localhost/api/test', {
    method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ personId, ...input }),
  }), context(id));
const send = async (handler: typeof ask, ...args: [string, string, object?]) => {
  const answer = await post(handler, ...args);
  expect(answer.status).toBe(200);
  return answer.json();
};
const more = (id: string, category = 'computer') => send(ask, id, owner.uuid, { category });
const who = () => ({ personId: { in: [owner.id, visitor.id, guest.id] } });

run('Brick usage in Orbit', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = token;
    [owner, visitor, guest] = await Promise.all([person('Juniper'), person('Cedar'), person('Guest', true)]);
    brick = (await createBrick({ ownerId: owner.id, name: 'Papaya' })).id;
    other = (await createBrick({ ownerId: owner.id, name: 'Fig' })).id;
    disabled = (await prisma.bot.create({ data: { ownerId: owner.id, name: 'Off', enabled: false } })).id;
    deleted = (await prisma.bot.create({ data: { ownerId: owner.id, name: 'Gone', enabled: false, deletedAt: new Date(), goneAt: new Date(), enabledBeforeDelete: true } })).id;
    guestBot = (await prisma.bot.create({ data: { ownerId: guest.id, name: 'Guest' } })).id;
    home = (await prisma.universe.create({ data: { name: 'Room', slug: `room-${tag}`, ownerId: owner.id } })).id;
    const world = await prisma.world.create({ data: { universeId: home, slug: 'hq', name: 'HQ' } });
    const room = await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
    roomBot = (await prisma.bot.create({ data: { roomId: room.id, createdById: owner.id, name: 'Helper' } })).id;
  });
  beforeEach(async () => {
    await prisma.meterRequest.deleteMany({ where: who() });
    await prisma.bot.updateMany({ where: { id: { in: [brick, other] } }, data: { enabled: true, sideBySideToldAt: null } });
    inspect.mockReset().mockResolvedValue({ computer: out, apps: out });
    session.mockReset().mockResolvedValue({ id: owner.id });
  });
  afterAll(async () => {
    if (previous === undefined) delete process.env.BOT_SERVICE_TOKEN;
    else process.env.BOT_SERVICE_TOKEN = previous;
    await prisma.meterRequest.deleteMany({ where: who() });
    await prisma.meterGrant.deleteMany({ where: who() });
    await prisma.creditLot.deleteMany({ where: who() });
    await prisma.appCatalogEntry.deleteMany({ where: { key: { endsWith: tag } } });
    await prisma.universe.deleteMany({ where: { id: home } });
    await prisma.user.deleteMany({ where: { id: who().personId } });
    await prisma.$disconnect();
  });

  it('refuses another person, the guest Brick, a room bot even for its creator, disabled and deleted Bricks on every service', async () => {
    for (const [id, asker] of [[brick, visitor.uuid], [brick, owner.id], [guestBot, guest.uuid], ['guest', owner.uuid], [roomBot, owner.uuid], [disabled, owner.uuid], [deleted, owner.uuid]]) {
      expect(await send(ask, id, asker, { category: 'computer' })).toEqual({ status: 'not_owner' });
      expect(await send(facts, id, asker)).toEqual({ status: 'not_owner' });
      expect(await send(side, id, asker, { action: 'set' })).toEqual({ status: 'not_owner' });
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(await prisma.meterRequest.count({ where: who() })).toBe(0);
    expect(await prisma.bot.count({ where: { ownerId: who().personId, sideBySideToldAt: { not: null } } })).toBe(0);
    expect((await post(ask, brick, owner.uuid, { category: 'apps' }, 'wrong')).status).toBe(401);
  });

  it('deduplicates simultaneous asks per category, keeps the original Brick, and shows it in both team views', async () => {
    const same = await Promise.all([more(brick), more(brick)]);
    expect(same.map((r) => r.created).sort()).toEqual([false, true]);
    expect(same[0].askedAt).toEqual(same[1].askedAt);
    expect(await more(other)).toEqual({ status: 'asked', created: false, askedAt: same[0].askedAt });
    expect(await more(other, 'apps')).toEqual({ status: 'asked', created: true, askedAt: expect.any(String) });
    expect(await prisma.meterRequest.count({ where: who() })).toBe(2);
    expect(await prisma.meterGrant.count({ where: who() })).toBe(0);
    const report = await costsReport(new Date(), new Date());
    expect(report.asked.filter((entry) => entry.personId === owner.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: 'apps', askedByBrick: 'Fig' }),
      expect.objectContaining({ category: 'computer', askedByBrick: 'Papaya' }),
    ]));
    expect(await personUsage(owner.id)).toMatchObject({ asked: { askedByBrick: 'Papaya' }, appsAsked: { askedByBrick: 'Fig' } });
  });

  it('keeps a personal tap personal even if a Brick asks later', async () => {
    await askForMore(owner.id);
    expect(await more(brick)).toMatchObject({ status: 'asked', created: false });
    expect((await personUsage(owner.id)).asked).toEqual({ at: expect.any(String) });
  });

  it('rechecks ownership before writing and only withdraws a newly made request if room arrived', async () => {
    inspect.mockImplementationOnce(async () => {
      await prisma.bot.update({ where: { id: brick }, data: { enabled: false } });
      return { computer: out };
    });
    expect(await more(brick)).toEqual({ status: 'not_owner' });
    inspect.mockResolvedValueOnce({ apps: out }).mockResolvedValueOnce({ apps: { canAskForMore: false } });
    expect(await more(other, 'apps')).toEqual({ status: 'not_used_up' });
    expect(await prisma.meterRequest.count({ where: who() })).toBe(0);
  });

  it('denies a transferred Brick even when ownership changes between the check and the write', async () => {
    inspect.mockImplementationOnce(async () => {
      await prisma.bot.update({ where: { id: brick }, data: { ownerId: visitor.id } });
      return { computer: out };
    });
    try {
      expect(await more(brick)).toEqual({ status: 'not_owner' });
      expect(await prisma.meterRequest.count({ where: who() })).toBe(0);
    } finally {
      await prisma.bot.update({ where: { id: brick }, data: { ownerId: owner.id } });
    }
  });

  it('never attributes an open request to a Brick’s new owner or shows its new name', async () => {
    expect(await more(brick)).toMatchObject({ status: 'asked' });
    await prisma.bot.update({ where: { id: brick }, data: { ownerId: visitor.id, name: 'Private name' } });
    try {
      expect((await personUsage(owner.id)).asked).toEqual({ at: expect.any(String), askedByBrick: 'Brick' });
      expect((await personUsage(visitor.id)).asked).toBeNull();
    } finally {
      await prisma.bot.update({ where: { id: brick }, data: { ownerId: owner.id, name: 'Papaya' } });
    }
  });

  it('keeps the delivered mark on only that Brick across two callers and never advances it', async () => {
    const read = (id: string) => send(side, id, owner.uuid, { action: 'read' });
    const set = () => send(side, brick, owner.email!, { action: 'set' });
    expect(await read(brick)).toEqual({ status: 'ok', toldAt: null });
    const [one, two] = await Promise.all([set(), set()]);
    expect(one).toEqual({ status: 'ok', toldAt: expect.any(String) });
    expect(two).toEqual(one);
    expect(await read(brick)).toEqual(one);
    expect(await read(other)).toEqual({ status: 'ok', toldAt: null });
    const first = new Date('2026-12-10T12:04:05Z');
    await prisma.bot.update({ where: { id: brick }, data: { sideBySideToldAt: first } });
    expect((await set()).toldAt).toBe(first.toISOString());
    expect((await read(brick)).toldAt).toBe(first.toISOString());
  });

  it('keeps starting credit, gifts, outside agreements and verified purchase sources distinct, with no figures', async () => {
    const read = () => send(facts, brick, owner.uuid);
    const base = { status: 'ok', starting: false, extra: false, billing: false, purchase: false };
    const add = (personId: string, source: string, periodKey = 'once') => prisma.creditLot.create({
      data: { source, periodKey, personId, slotKey: `test:${randomUUID()}`, subjectKey: `person:${personId}`, fundingAccountId: 'funding-platform',
        settlement: source === 'manual_billing' ? 'to_bill' : 'free', amountMicros: BigInt(6210123), covers: ['computers'], startsAt: new Date(), note: 'private' },
    });
    await add(visitor.id, 'purchase');
    await add(owner.id, 'default', '2026-12');
    expect(await read()).toEqual(base);
    await add(owner.id, 'default');
    expect(await read()).toEqual({ ...base, starting: true });
    await add(owner.id, 'gift');
    expect(await read()).toEqual({ ...base, starting: true, extra: true });
    await add(owner.id, 'manual_billing');
    expect(await read()).toEqual({ ...base, starting: true, extra: true, billing: true });
    await add(owner.id, 'purchase');
    expect(await read()).toEqual({ ...base, starting: true, extra: true, billing: true, purchase: true });
    await prisma.creditLot.deleteMany({ where: who() });
    await add(owner.id, 'replacement');
    expect(await read()).toEqual({ ...base, extra: true });
    await prisma.creditLot.deleteMany({ where: who() });
  });

  it('counts gifts and separately agreed team billing even after expiry, excluding cancelled grants', async () => {
    const read = () => send(facts, brick, owner.uuid);
    const add = (settlement: string, cancelledAt: Date | null) => prisma.meterGrant.create({
      data: { personId: owner.id, givenById: visitor.id, grantKey: randomUUID(), multiplier: 2, settlement, cancelledAt,
        startsAt: new Date('2026-11-02'), endsAt: new Date('2026-11-03') },
    });
    await add('to_bill', new Date('2026-11-01'));
    await add('gift', null);
    expect(await read()).toEqual({ status: 'ok', starting: false, extra: true, billing: false, purchase: false });
    await add('to_bill', null);
    expect(await read()).toEqual({ status: 'ok', starting: false, extra: true, billing: true, purchase: false });
    await prisma.meterGrant.deleteMany({ where: who() });
  });

  it('returns only the signed-in account’s unoffered Apps without URLs, declined rows, grants or cross-account access', async () => {
    const get = (id: string, origin?: string) => apps(new NextRequest(`http://localhost/api/test?userId=${owner.uuid}`, { headers: origin ? { origin } : {} }), context(id));
    const key = (name: string) => `${name}-${tag}`;
    const url = 'https://example.test/apps';
    for (const name of ['mail', 'calendar', 'granted', 'off']) {
      await prisma.appCatalogEntry.create({ data: { name, key: key(name), blurb: 'Test', serverUrl: url, enabled: name !== 'off' } });
    }
    await prisma.brickOffer.create({ data: { userId: owner.id, answer: 'not_now', topic: topicKey(`app ${key('calendar')}`)! } });
    const connection = await prisma.appConnection.create({ data: { name: 'granted', ownerId: owner.id, source: 'listed', serverUrl: url, catalogKey: key('granted') } });
    await prisma.botMcpServer.create({ data: { name: 'Granted', botId: brick, serverUrl: url, connectionId: connection.id } });
    const response = await get(brick);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const offered = await response.json();
    expect(offered.hasApps).toBe(true);
    expect(offered.apps.filter((app: { key: string }) => app.key.endsWith(tag))).toEqual([
      { name: 'mail', key: key('mail'), blurb: 'Test', kind: 'listed', connectionId: null, connected: false, usable: false },
    ]);
    expect(JSON.stringify(offered)).not.toContain(url);
    await prisma.brickOffer.createMany({
      data: offered.apps.map((app: { key: string }) => ({ userId: owner.id, topic: topicKey(`app ${app.key}`)! })),
      skipDuplicates: true,
    });
    const noNew = await (await get(brick)).json();
    expect(noNew).toEqual({ apps: [], hasApps: true });
    await prisma.botMcpServer.updateMany({ where: { botId: brick, connectionId: connection.id }, data: { enabled: false } });
    expect(await (await get(brick)).json()).toEqual({ apps: [], hasApps: false });
    expect((await get(roomBot)).status).toBe(404);
    expect((await get(disabled)).status).toBe(404);
    expect((await get(deleted)).status).toBe(404);
    expect((await get(brick, 'https://other.example.test')).status).toBe(403);
    session.mockResolvedValue({ id: visitor.id });
    expect((await get(brick)).status).toBe(404);
    session.mockResolvedValue({ id: guest.id });
    expect((await get(guestBot)).status).toBe(403);
    session.mockResolvedValue(null);
    expect((await get(brick)).status).toBe(401);
  });

  it('does not count another owner’s connection when saying whether the Brick already has Apps', async () => {
    const get = () => apps(new NextRequest(`http://localhost/api/test?userId=${owner.uuid}`), context(brick));
    const url = 'https://example.test/apps';
    const entry = await prisma.appCatalogEntry.create({ data: { name: 'Elsewhere', key: `elsewhere-${tag}`, blurb: 'Test', serverUrl: url, enabled: true } });
    // Everything on offer was already offered to the owner, so the answer rests on the Apps this Brick already has
    const offered = (await (await get()).json()).apps as { key: string }[];
    await prisma.brickOffer.createMany({ data: offered.map((app) => ({ userId: owner.id, topic: topicKey(`app ${app.key}`)! })), skipDuplicates: true });
    await prisma.botMcpServer.updateMany({ where: { botId: brick }, data: { enabled: false } });
    expect(await (await get()).json()).toEqual({ apps: [], hasApps: false });
    // A working connection granted to this Brick that now belongs to someone else is not the owner's App
    const connection = await prisma.appConnection.create({ data: { name: 'Elsewhere', ownerId: owner.id, source: 'listed', serverUrl: url, catalogKey: entry.key } });
    const grant = await prisma.botMcpServer.create({ data: { name: 'Elsewhere', botId: brick, serverUrl: url, connectionId: connection.id } });
    expect(await (await get()).json()).toEqual({ apps: [], hasApps: true });
    await prisma.appConnection.update({ where: { id: connection.id }, data: { ownerId: visitor.id } });
    expect(await (await get()).json()).toEqual({ apps: [], hasApps: false });
    await prisma.botMcpServer.delete({ where: { id: grant.id } });
    await prisma.appConnection.delete({ where: { id: connection.id } });
  });
});
