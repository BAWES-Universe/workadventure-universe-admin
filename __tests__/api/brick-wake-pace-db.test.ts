/**
 * How a watch on an App is paced (approved 26 Dec 2026), against a real database and a FAKE adapter: polled events are taken,
 * the Brick picks a pace with no number typed, the App's own search narrows what wakes it, what the search left out is looked
 * for once a day, and the person can change any of it. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated
 * throwaway database. The real adapter is never called.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const mockUser: { current: { id: string } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@/lib/tool-signin', () => ({ syncToolSignInNotices: jest.fn(async () => undefined) }));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn(), captureException: jest.fn() }));
jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));

import { prisma } from '@/lib/db';
import { setAdapterForTests, type ReadyMadeAdapter } from '@/lib/app-adapter';
import { ensureDefaultBrick } from '@/lib/brick-default';
import { createConnection, grantToBrick } from '@/lib/app-connections';
import { changeItem, claimDueRuns, finishRun, runReportSchema } from '@/lib/brick-items';
import { saveServerLimits } from '@/lib/bot-limits';
import { saveMeterSettings } from '@/lib/meter';
import { saveReadyMadeApps, forgetOverrides } from '@/lib/app-adapter/settings';
import { forgetProviderRows } from '@/lib/provider-apps/resolve';
import { checkLeftOut, listenAgain } from '@/lib/brick-wake';
import { pickPace, type Room } from '@/lib/brick-wake-pace';
import { allowedDay } from '@/lib/brick-wake-run';
import { POLLED_EVENT_MICROS } from '@/lib/composio-rates';
import { APP_EVENTS_PATH } from '@/lib/app-events/secret';
import { POST as events } from '@/app/api/apps/events/route';
import { POST as makeWake } from '@/app/api/bricks/[id]/wake/route';
import { GET as paces, PATCH as changeWake } from '@/app/api/bricks/[id]/wake/[itemId]/route';
import { PATCH as botChangesWake } from '@/app/api/bots/[id]/wake/route';
import { POST as preview } from '@/app/api/bots/[id]/wake/preview/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const SECRET = `whsec-${tag}`;
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const EVENT = 'GMAIL_NEW_GMAIL_MESSAGE';
const people: string[] = [];
const envBefore = { url: process.env.NEXT_PUBLIC_API_URL, key: process.env.ENCRYPTION_KEY };

/** What "arrived": every id, and the ids a search finds. */
const inbox = { all: [] as string[], found: [] as string[] };
const asked: string[] = [];
const subscriptions = new Map<string, unknown>();
const triggers = {
  types: jest.fn(async (toolkit: string) => (toolkit === 'gmail' ? [{ slug: EVENT, name: 'New message', polled: true, searchable: true, needsSettings: false }] : [])),
  create: jest.fn(async (input: { event: string; person: string; providerAccountId: string; config?: Record<string, unknown> }) => {
    const triggerId = `ti_${input.providerAccountId}_${createHash('sha1').update(JSON.stringify(input.config ?? {})).digest('hex').slice(0, 8)}`;
    subscriptions.set(triggerId, input.config ?? {});
    return { triggerId, polled: true };
  }),
  remove: jest.fn(async (triggerId: string) => void subscriptions.delete(triggerId)),
  signingSecret: jest.fn(async () => ({ id: 'ws_1', secret: SECRET })),
};
const use = jest.fn(async (input: { arguments: Record<string, unknown> }) => {
  const query = String(input.arguments.query);
  asked.push(query);
  const ids = query.includes('(') ? inbox.found : inbox.all;
  return { ok: true, data: { messages: ids.map((id) => ({ messageId: id })), nextPageToken: null }, error: null, providerCallId: null };
});
const adapter = { triggers, use, connectionStatus: jest.fn(async () => 'active') } as unknown as ReadyMadeAdapter;

const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });
const json = (path: string, method: string, body?: unknown) =>
  new NextRequest(`https://orbit.example${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

interface Who {
  id: string;
  uuid: string;
  brickId: string;
  accountId: string;
  grantId: string;
}

async function person(name: string): Promise<Who> {
  const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
  people.push(user.id);
  await prisma.userPreference.create({ data: { userId: user.id, key: 'timeZone', value: 'Asia/Kuwait' } });
  const { brick } = await ensureDefaultBrick(user.id);
  const accountId = `ca_${name}_${tag}`;
  const made = await createConnection(user.id, { name: 'Gmail', serverUrl: 'https://ready.invalid/', authType: 'none', source: 'ready_made', providerToolkit: 'gmail', providerAccountId: accountId, connectKind: 'signIn' });
  await prisma.appConnection.update({ where: { id: made.id }, data: { providerConfirmedAt: new Date() } });
  const grant = (await grantToBrick(user.id, made.id, brick!.id))!;
  return { id: user.id, uuid: user.uuid, brickId: brick!.id, accountId, grantId: grant.id };
}

async function watch(who: Who, over: Record<string, unknown> = {}) {
  mockUser.current = { id: who.id };
  const body = { serverId: who.grantId, event: EVENT, words: 'When a customer emails about a refund, get a reply ready for me.', pace: 120, search: 'refund OR return', looksFor: 'Mentions refund or return', timeZone: 'Asia/Kuwait', ...over };
  const response = await makeWake(json(`/api/bricks/${who.brickId}/wake`, 'POST', body), params({ id: who.brickId }));
  return { status: response.status, body: await response.json() };
}

/** One delivery about the subscription this person's watch holds now. */
async function arrive(who: Who, itemId: string, id = `evt_${randomUUID()}`) {
  const { triggerId } = await prisma.brickWake.findUniqueOrThrow({ where: { itemId } });
  const payload = { id: `msg_${id}`, type: 'composio.trigger.message', metadata: { trigger_slug: EVENT, trigger_id: triggerId, connected_account_id: who.accountId, user_id: who.id }, data: {}, timestamp: new Date().toISOString() };
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify(payload);
  const signature = `v1,${createHmac('sha256', SECRET).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
  const headers = { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signature };
  const response = await events(new NextRequest(`https://orbit.example${APP_EVENTS_PATH}`, { method: 'POST', headers, body }));
  expect(response.status).toBe(204);
  return id;
}

const claim = async (itemId: string, now = new Date()) => {
  const runs = await claimDueRuns(now, 200);
  await listenAgain(runs, now);
  return runs.filter((one) => one.itemId === itemId);
};
const finish = (claimed: { runId: string; attempt: number }) => finishRun(claimed.runId, runReportSchema.parse({ attempt: claimed.attempt, state: 'done', outcome: 'spoke', result: 'Drafted a reply' }), new Date());
const itemOf = (id: string) => prisma.brickItem.findUniqueOrThrow({ where: { id }, include: { wake: true } });

run('how a watch is paced', () => {
  beforeAll(async () => {
    process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example';
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
    await prisma.appSetting.deleteMany({ where: { key: { in: ['server-limits', 'app-events'] } } });
  });
  beforeEach(async () => {
    setAdapterForTests(adapter);
    subscriptions.clear();
    asked.length = 0;
    inbox.all = [];
    inbox.found = [];
    jest.clearAllMocks();
    const boss = await prisma.user.upsert({ where: { uuid: `boss-${tag}` }, update: {}, create: { uuid: `boss-${tag}`, email: `boss-${tag}@example.test`, name: 'boss' } });
    if (!people.includes(boss.id)) people.push(boss.id);
    await saveMeterSettings({ appUseCeilingMicros: 1_000_000_000, appUseMemberCeilingMicros: 1_000_000_000 }, boss.id);
    await saveReadyMadeApps({ apps: { gmail: { name: 'Gmail', enabled: true } } }, boss.id);
  });
  afterAll(async () => {
    setAdapterForTests(undefined);
    await prisma.meterEvent.deleteMany({ where: { OR: [{ personId: { in: people } }, { eventId: { startsWith: 'wake:' } }] } });
    await saveReadyMadeApps({ apps: { gmail: null } }, people[0]);
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.appSetting.deleteMany({ where: { key: 'app-events' } });
    await prisma.appEventReceipt.deleteMany({});
    await prisma.appTriggerRemoval.deleteMany({});
    forgetOverrides();
    forgetProviderRows();
    process.env.NEXT_PUBLIC_API_URL = envBefore.url;
    process.env.ENCRYPTION_KEY = envBefore.key;
    await prisma.$disconnect();
  });

  it('picks the fastest pace there is room for, and names what each takes (the approved pictures)', () => {
    // 30 replies each 5 hours is 144 a day, of which goals and tasks may use 30%
    const room: Room = { kind: 'share', daily: 144, free: 43 };
    expect(pickPace(room, { perDay: 300, scheduled: false, cap: 24 })).toEqual({
      pace: 120,
      paces: [
        { pace: 0, use: 'more_than_tasks' },
        { pace: 60, use: 'more_than_tasks' },
        { pace: 120, use: 'quarter' },
        { pace: 1440, use: 'very_little' },
      ],
    });
    expect(pickPace(room, { perDay: 4 / 7, scheduled: false, cap: 24 })).toMatchObject({ pace: 0, paces: [{ pace: 0, use: 'a_little' }, {}, {}, {}] });
    // No count: as it comes, and no share of a day is claimed. An App that can't tell us has no "as it comes"
    expect(pickPace(room, { perDay: null, scheduled: false, cap: 24 })).toMatchObject({ pace: 0, paces: [{ use: 'each_time' }, {}, {}, {}] });
    expect(pickPace(room, { perDay: null, scheduled: true, cap: 24 })).toMatchObject({ pace: 120, paces: [{ pace: 60 }, { pace: 120 }, { pace: 1440 }] });
    // Nothing free: once a day, and it says the truth
    expect(pickPace({ kind: 'share', daily: 144, free: 0 }, { perDay: 300, scheduled: false, cap: 24 })).toMatchObject({ pace: 1440, paces: [{}, {}, {}, { use: 'more_than_tasks' }] });
    // A timer never looks more often than the shortest wait between two runs
    expect(pickPace(room, { perDay: null, scheduled: true, cap: 24, shortestRepeat: 90 }).paces.map((one) => one.pace)).toEqual([120, 1440]);
    expect(pickPace(room, { perDay: null, scheduled: true, cap: 24, shortestRepeat: 2000 })).toEqual({ pace: 1440, paces: [] });
    expect(pickPace({ kind: 'own_key' }, { perDay: 300, scheduled: false, cap: 24 })).toMatchObject({ pace: 0, paces: [{ use: 'own_key' }, {}, {}, {}] });
  });

  it('uses the previewed pace when no maximum is supplied and keeps a later choice on retry', async () => {
    const who = await person('automatic');
    const response = await preview(json(`/api/bots/${who.brickId}/wake/preview`, 'POST', { userId: who.uuid, serverId: who.grantId, event: EVENT, search: 'refund OR return' }), params({ id: who.brickId }));
    const { pace } = await response.json();
    const automatic = { pace: undefined, maxPerDay: null };
    const made = await watch(who, automatic);
    expect(made).toMatchObject({ status: 200, body: { item: { wake: { paceMinutes: pace, maxPerDay: null } } } });
    const id = made.body.item.id;
    const choice = pace === 60 ? 120 : 60;
    await watch(who, { pace: choice });
    expect((await watch(who, automatic)).body.item).toMatchObject({ id, wake: { paceMinutes: choice } });
  });

  it('offers a valid pace for an older watch and removes the old maximum only when one is chosen', async () => {
    const who = await person('older');
    const made = await watch(who, { pace: undefined, maxPerDay: 20 });
    const itemId = made.body.item.id;
    const path = `/api/bricks/${who.brickId}/wake/${itemId}`;
    const options = params({ id: who.brickId, itemId });
    const listed = await (await paces(json(path, 'GET'), options)).json();
    expect(listed.paces.map((one: { pace: number }) => one.pace)).toContain(listed.pace);
    expect((await itemOf(itemId)).wake).toMatchObject({ maxPerDay: 20, paceMinutes: null });
    const changed = await changeWake(json(path, 'PATCH', { pace: listed.pace }), options);
    expect((await changed.json()).item.wake).toMatchObject({ maxPerDay: null, paceMinutes: listed.pace });
  });

  it('picks a timer when omitted and keeps a later schedule including its zone on retry', async () => {
    const who = await person('timer');
    const types = triggers.types.getMockImplementation()!;
    triggers.types.mockImplementation(async () => []);
    try {
      const automatic = { event: null, pace: undefined, search: undefined, looksFor: undefined };
      const response = await preview(json(`/api/bots/${who.brickId}/wake/preview`, 'POST', { userId: who.uuid, serverId: who.grantId, event: null }), params({ id: who.brickId }));
      const { pace } = await response.json();
      const made = await watch(who, automatic);
      expect(made).toMatchObject({ status: 200, body: { item: { wake: { paceMinutes: pace } } } });
      const id = made.body.item.id;
      const choice = pace === 60 ? 120 : 60;
      await watch(who, { ...automatic, pace: choice, timeZone: 'Europe/London' });
      const { cadence, nextDueAt } = await itemOf(id);
      expect((await watch(who, automatic)).body.item.id).toBe(id);
      expect(await itemOf(id)).toMatchObject({ cadence, nextDueAt, timeZone: 'Europe/London', wake: { paceMinutes: choice } });
    } finally {
      triggers.types.mockImplementation(types);
    }
  });

  it('offers a valid pace if the minimum interval has changed without silently rewriting the timer', async () => {
    const who = await person('stale');
    const types = triggers.types.getMockImplementation()!;
    triggers.types.mockImplementation(async () => []);
    const boss = await prisma.user.findUniqueOrThrow({ where: { uuid: `boss-${tag}` } });
    try {
      const made = await watch(who, { event: null, pace: 60, search: undefined, looksFor: undefined });
      const itemId = made.body.item.id;
      await saveServerLimits({ bricks: { shortestRepeat: 90 } }, boss.id);
      const listed = await (await paces(json(`/api/bricks/${who.brickId}/wake/${itemId}`, 'GET'), params({ id: who.brickId, itemId }))).json();
      expect([120, 1440]).toContain(listed.pace);
      expect((await itemOf(itemId)).wake).toMatchObject({ paceMinutes: 60 });
    } finally {
      triggers.types.mockImplementation(types);
      await saveServerLimits({ bricks: { shortestRepeat: 30 } }, boss.id);
    }
  });

  it('takes a polled event with its search, needs no number, and looks no more often than its pace', async () => {
    const nora = await person('nora');
    const made = await watch(nora);
    expect(made).toMatchObject({ status: 200, body: { item: { wake: { atOnce: true, maxPerDay: null, paceMinutes: 120, search: 'refund OR return', looksFor: 'Mentions refund or return' } } } });
    const id = made.body.item.id as string;
    expect([...subscriptions.values()]).toEqual([{ query: 'refund OR return' }]);
    expect((await itemOf(id)).wake).toMatchObject({ polled: true });

    const delivery = await arrive(nora, id);
    const [line] = await prisma.meterEvent.findMany({ where: { eventId: `wake:${createHash('sha256').update(delivery).digest('hex')}` } });
    expect(Number(line.costMicros)).toBe(POLLED_EVENT_MICROS);
    const before = Date.now();
    const [claimed] = await claim(id);
    expect((claimed as unknown as { wake: Record<string, unknown> }).wake).toMatchObject({ search: 'refund OR return', looksFor: 'Mentions refund or return', maxPerDay: null, restsUntil: null });
    await finish(claimed);
    const { windowUntil } = (await itemOf(id)).wake!;
    expect(windowUntil!.getTime()).toBeGreaterThanOrEqual(before + 120 * MIN);
    // What comes next waits for that time
    await arrive(nora, id);
    expect((await itemOf(id)).nextDueAt).toEqual(windowUntil);
  });

  it('keeps no watch there is no room for at the price of an event the provider looks for', async () => {
    const who = await person('tight');
    const boss = await prisma.user.findUniqueOrThrow({ where: { uuid: `boss-${tag}` } });
    // Room for an event the App sends, not for one the provider has to look for
    await saveMeterSettings({ appUseCeilingMicros: 1_000_000_000, appUseMemberCeilingMicros: 4_000 }, boss.id);
    expect(await watch(who)).toMatchObject({ status: 422, body: { code: 'no_room' } });
    expect(await prisma.brickItem.count({ where: { ownerId: who.id } })).toBe(0);
    expect(subscriptions.size).toBe(0);
  });

  it('keeps to the person’s days: what arrives on another one waits for the next', async () => {
    const omar = await person('omar');
    const today = new Date(Date.now() + 3 * 60 * MIN).getUTCDay();
    const tomorrow = (today + 1) % 7;
    const made = await watch(omar, { pace: 0, days: [tomorrow] });
    const id = made.body.item.id as string;
    await arrive(omar, id);
    expect(await claim(id)).toEqual([]);
    const row = await itemOf(id);
    expect(row.nextDueAt).toBeNull();
    // Midnight in Kuwait, the next of their days
    expect(row.wake!.restingUntil!.toISOString().slice(11, 16)).toBe('21:00');
    expect(allowedDay([tomorrow], 'Asia/Kuwait', row.wake!.restingUntil!)).toBe(true);
    expect(allowedDay([tomorrow], 'Asia/Kuwait', new Date())).toBe(false);
  });

  it('says how much arrived last week, counted by ids, and only where looking needs no yes', async () => {
    const lina = await person('lina');
    inbox.all = Array.from({ length: 30 }, (_, n) => `m${n}`);
    inbox.found = ['m1', 'm2', 'm3', 'm4'];
    const ask = async () => {
      const response = await preview(json(`/api/bots/${lina.brickId}/wake/preview`, 'POST', { userId: lina.uuid, serverId: lina.grantId, event: EVENT, search: 'refund' }), params({ id: lina.brickId }));
      return { status: response.status, body: await response.json() };
    };
    expect(await ask()).toMatchObject({ status: 200, body: { delivery: 'direct', searchable: true, lastWeek: 4, more: false } });
    expect(asked).toEqual(['newer_than:7d (refund)']);
    // Its cost is in the books, and it is not one of the person's uses
    const lines = await prisma.meterEvent.findMany({ where: { personId: lina.id, kind: 'app_use' } });
    expect(lines.map((one) => Number(one.quantity))).toEqual([0]);
    await prisma.botMcpServer.update({ where: { id: lina.grantId }, data: { lookUpSetting: 'asksFirst' } });
    asked.length = 0;
    expect(await ask()).toMatchObject({ status: 200, body: { lastWeek: null } });
    expect(asked).toEqual([]);
  });

  it('checks once a day what the search left out, and wakes the Brick only when there is something', async () => {
    const sami = await person('sami');
    const id = (await watch(sami)).body.item.id as string;
    await prisma.brickWake.update({ where: { itemId: id }, data: { createdAt: new Date(Date.now() - DAY - MIN) } });
    inbox.all = ['a', 'b'];
    inbox.found = ['a', 'b'];
    await checkLeftOut(new Date());
    expect(asked).toEqual(['newer_than:1d', 'newer_than:1d (refund OR return)']);
    expect((await itemOf(id)).nextDueAt).toBeNull();
    // Not again the same day
    asked.length = 0;
    await checkLeftOut(new Date());
    expect(asked).toEqual([]);

    inbox.all = ['a', 'b', 'c'];
    inbox.found = ['a'];
    const nextDay = new Date(Date.now() + DAY + MIN);
    await checkLeftOut(nextDay);
    expect((await itemOf(id)).wake).toMatchObject({ leftOut: 2, catchUp: true });
    const [claimed] = await claim(id, nextDay);
    expect((claimed as unknown as { wake: Record<string, unknown> }).wake).toMatchObject({ leftOut: 2, arrivedAt: null });
    expect((await itemOf(id)).wake).toMatchObject({ leftOut: null });
  });

  it('lets the person pick another pace or widen the search, from a screen or by telling the Brick', async () => {
    const hala = await person('hala');
    const id = (await watch(hala)).body.item.id as string;
    mockUser.current = { id: hala.id };
    const listed = await (await paces(json(`/api/bricks/${hala.brickId}/wake/${id}`, 'GET'), params({ id: hala.brickId, itemId: id }))).json();
    expect(listed.pace).toBe(120);
    expect(listed.paces.map((one: { pace: number }) => one.pace)).toEqual([0, 60, 120, 1440]);
    const tapped = await changeWake(json(`/api/bricks/${hala.brickId}/wake/${id}`, 'PATCH', { pace: 1440 }), params({ id: hala.brickId, itemId: id }));
    expect(await tapped.json()).toMatchObject({ item: { wake: { paceMinutes: 1440, maxPerDay: null } } });

    const told = await botChangesWake(json(`/api/bots/${hala.brickId}/wake`, 'PATCH', { userId: hala.uuid, itemId: id, change: { search: 'refund OR return OR "money back"', looksFor: 'Mentions refund, return or money back' } }), params({ id: hala.brickId }));
    expect(told.status).toBe(200);
    expect([...subscriptions.values()]).toEqual([{ query: 'refund OR return OR "money back"' }]);
    expect((await itemOf(id)).wake).toMatchObject({ search: 'refund OR return OR "money back"', looksFor: 'Mentions refund, return or money back' });

    // Someone else's Brick is not there to them
    const other = await person('other');
    mockUser.current = { id: other.id };
    expect((await changeWake(json(`/api/bricks/${hala.brickId}/wake/${id}`, 'PATCH', { pace: 0 }), params({ id: hala.brickId, itemId: id }))).status).toBe(404);
  });

  it('takes days or a search said again without a pace, and says so when the old search could not be ended', async () => {
    const who = await person('asked-again');
    const id = (await watch(who)).body.item.id as string;
    await watch(who, { pace: undefined, maxPerDay: 20, days: [1, 2, 3], search: 'invoice', looksFor: 'Mentions an invoice' });
    expect((await itemOf(id)).wake).toMatchObject({ days: [1, 2, 3], search: 'invoice', looksFor: 'Mentions an invoice', paceMinutes: 120 });
    triggers.remove.mockRejectedValueOnce(new Error('provider down'));
    expect(await watch(who, { pace: undefined, maxPerDay: 20, search: 'receipt', looksFor: 'Mentions a receipt' })).toMatchObject({ status: 502, body: { code: 'try_again' } });
    expect((await itemOf(id)).wake).toMatchObject({ search: 'invoice' });
    await prisma.brickItem.deleteMany({ where: { ownerId: who.id } });
  });

  it('keeps a watch on a timer at its time when only the days change, and no more often than the shortest wait', async () => {
    const tamer = await person('tamer');
    const types = triggers.types.getMockImplementation()!;
    triggers.types.mockImplementation(async () => []);
    const boss = await prisma.user.findUniqueOrThrow({ where: { uuid: `boss-${tag}` } });
    try {
      const made = await watch(tamer, { event: null, pace: 1440, search: undefined, looksFor: undefined });
      expect(made.status).toBe(200);
      const id = made.body.item.id as string;
      await prisma.brickItem.update({ where: { id }, data: { cadence: { type: 'daily', time: '07:00', days: [0, 1, 2, 3, 4, 5, 6] } } });
      mockUser.current = { id: tamer.id };
      const change = async (body: unknown) => {
        const response = await changeWake(json(`/api/bricks/${tamer.brickId}/wake/${id}`, 'PATCH', body), params({ id: tamer.brickId, itemId: id }));
        return { status: response.status, body: await response.json() };
      };
      expect((await change({ days: [1, 3] })).status).toBe(200);
      expect((await itemOf(id)).cadence).toEqual({ type: 'daily', time: '07:00', days: [1, 3] });

      await saveServerLimits({ bricks: { shortestRepeat: 90 } }, boss.id);
      const listed = await (await paces(json(`/api/bricks/${tamer.brickId}/wake/${id}`, 'GET'), params({ id: tamer.brickId, itemId: id }))).json();
      expect(listed.paces.map((one: { pace: number }) => one.pace)).toEqual([120, 1440]);
      expect(await change({ pace: 60 })).toMatchObject({ status: 422, body: { code: 'too_often', limit: 90 } });
      expect((await itemOf(id)).wake).toMatchObject({ paceMinutes: 1440 });
    } finally {
      triggers.types.mockImplementation(types);
      await saveServerLimits({ bricks: { shortestRepeat: 30 } }, boss.id);
    }
  });

  it('takes a look that lapsed up again on one of the person’s days, as the same run', async () => {
    const majd = await person('majd');
    const id = (await watch(majd, { pace: 0 })).body.item.id as string;
    await arrive(majd, id);
    const [claimed] = await claim(id);
    // Its lease has run out by then, and that day is no longer one of theirs
    const later = new Date(Date.now() + 2 * 60 * MIN);
    const kuwaitDay = new Date(later.getTime() + 3 * 60 * MIN).getUTCDay();
    await prisma.brickWake.update({ where: { itemId: id }, data: { days: [(kuwaitDay + 1) % 7] } });
    expect(await claim(id, later)).toEqual([]);
    const held = await itemOf(id);
    expect(allowedDay([(kuwaitDay + 1) % 7], 'Asia/Kuwait', held.nextDueAt!)).toBe(true);
    expect((await prisma.brickItemRun.findUniqueOrThrow({ where: { id: claimed.runId } })).state).toBe('dropped');
    const [again] = await claim(id, new Date(held.nextDueAt!.getTime() + MIN));
    expect(again.runId).toBe(claimed.runId);
    expect((again as unknown as { wake: { arrivedAt: string } }).wake.arrivedAt).toEqual((claimed as unknown as { wake: { arrivedAt: string } }).wake.arrivedAt);
  });

  it('books a delivery that comes after its watch was paused at the price of an event the provider looked for', async () => {
    const who = await person('late-polled');
    const id = (await watch(who)).body.item.id as string;
    const { triggerId } = await prisma.brickWake.findUniqueOrThrow({ where: { itemId: id } });
    const { botId } = await itemOf(id);
    expect((await changeItem(botId, id, { userId: who.uuid, action: 'pause' })).ok).toBe(true);
    await listenAgain([{ itemId: id, wake: {} }]);
    // The watch holds it no longer: the delivery is one on its way from before
    await prisma.brickWake.update({ where: { itemId: id }, data: { triggerId: null, accountId: null } });
    const delivery = `evt_${randomUUID()}`;
    const payload = { id: `msg_${delivery}`, type: 'composio.trigger.message', metadata: { trigger_slug: EVENT, trigger_id: triggerId, connected_account_id: who.accountId, user_id: who.id }, data: {}, timestamp: new Date().toISOString() };
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify(payload);
    const headers = { 'content-type': 'application/json', 'webhook-id': delivery, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${createHmac('sha256', SECRET).update(`${delivery}.${timestamp}.${body}`).digest('base64')}` };
    expect((await events(new NextRequest(`https://orbit.example${APP_EVENTS_PATH}`, { method: 'POST', headers, body }))).status).toBe(204);
    const line = await prisma.meterEvent.findUniqueOrThrow({ where: { eventId: `wake:${createHash('sha256').update(delivery).digest('hex')}` } });
    expect(Number(line.costMicros)).toBe(6000);
    await prisma.brickItem.deleteMany({ where: { ownerId: who.id } });
  });
});
