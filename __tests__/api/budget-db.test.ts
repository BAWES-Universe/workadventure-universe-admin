/**
 * @jest-environment node
 *
 * The Budget page and its warnings, against a real database: a warning opens once, again at the urgent line, and closes when there is room
 * again; only super admins see the page or are told; a balance that cannot be read is "Unknown", never zero; the month's total is its rows;
 * a lost acknowledgement never makes a second message; every saved limit change is written down.
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database. It clears the meter's books and the budget's own tables.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { GET, PATCH, PUT } from '@/app/api/admin/budget/route';
import { POST as chatRoute } from '@/app/api/bricks/budget-warnings/route';
import { checkBudget, settleShares, superAdmins, tellOnHome } from '@/lib/budget/check';
import { claimMessages, LEASE_MS, messageSent } from '@/lib/budget/chat';
import { encryptApiKey } from '@/lib/encryption';
import { recentChanges } from '@/lib/budget/changes';
import { readBudgetState, sharedLimits, type ShareRow } from '@/lib/budget/state';
import { accountOf, balanceFrom, servicesInUse, type Service } from '@/lib/budget/providers';
import { getLimitsOverview } from '@/lib/limits-overview';
import { sharedState } from '@/lib/limits-overview-view';
import { LANGUAGE_KEY } from '@/lib/user-preferences';
import { warningBody, type WarningFacts } from '@/lib/budget/values';

jest.mock('@sentry/nextjs', () => ({ ...jest.requireActual('@sentry/nextjs'), captureException: jest.fn() }));

const mockUser: { current: { id: string; email: string } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('the Budget page and its warnings', () => {
  const day = 24 * 60 * 60 * 1000;
  const now = new Date('2031-03-15T10:00:00.000Z');
  const at = (days: number) => new Date(now.getTime() + days * day);
  const envBefore = { admins: process.env.SUPER_ADMINS, service: process.env.BOT_SERVICE_TOKEN, url: process.env.NEXT_PUBLIC_API_URL, key: process.env.ENCRYPTION_KEY };
  const tag = randomUUID().slice(0, 8);
  const people: Record<'boss' | 'quiet' | 'other', { id: string; email: string; matrix: string | null }> = {
    boss: { id: '', email: `boss-${tag}@example.test`, matrix: `@boss-${tag}:example.test` },
    quiet: { id: '', email: `quiet-${tag}@example.test`, matrix: null },
    other: { id: '', email: `other-${tag}@example.test`, matrix: `@other-${tag}:example.test` },
  };
  let bossBrick = '';
  const fetchBefore = global.fetch;
  const offline = async () => new Response('offline', { status: 503 });
  const fetchSpy = jest.fn(offline);

  /** A service that says what is left, as dollars. */
  let left = 25;
  const service: Service = { item: 'machines', source: 'agent37', key: () => 'secret-key', base: 'https://api.agent37.com', kind: 'balance' };
  const fetchImpl = async () => new Response(JSON.stringify({ balance_usd: left }), { status: 200 });
  const check = (when: Date) => checkBudget({ now: when, force: true, read: (options) => readBudgetState({ ...options, services: [service], fetchImpl }) });
  const reading = (when: Date, dollars: number) => prisma.budgetReading.create({ data: { source: 'agent37', account: accountOf(service), readAt: when, ok: true, unit: 'usd', remaining: BigInt(Math.round(dollars * 1_000_000)) } });
  const notices = (userId: string) => prisma.userNotice.findMany({ where: { userId, kind: 'budget' }, orderBy: { createdAt: 'asc' } });
  const openNotices = async (userId: string) => (await notices(userId)).filter((notice) => !notice.dismissedAt);

  const clear = async () => {
    await prisma.userNotice.deleteMany({ where: { kind: 'budget' } });
    await prisma.budgetWarningMessage.deleteMany();
    await prisma.budgetWarning.deleteMany();
    await prisma.budgetReading.deleteMany();
    await prisma.meterEvent.deleteMany();
    await prisma.decisionMonth.deleteMany();
    await prisma.guestBrickReply.deleteMany({ where: { guestKey: tag } });
    await prisma.meterReservation.deleteMany();
    await prisma.appSetting.deleteMany({ where: { key: { in: ['meter', 'budget-check', 'budget-settled', 'budget-soniox-key'] } } });
    await prisma.creditIssueSkip.deleteMany();
    await prisma.grantProgram.deleteMany({ where: { label: 'budget-test' } });
    await prisma.creditLot.deleteMany({ where: { slotKey: { startsWith: 'gift:budget-test' } } });
    await prisma.appSetting.upsert({ where: { key: 'budget-warnings' }, create: { key: 'budget-warnings', value: { warnDays: 7, urgentDays: 2 } }, update: { value: { warnDays: 7, urgentDays: 2 } } });
    await prisma.budgetChange.deleteMany();
  };

  beforeAll(async () => {
    // The real GET and save routes discover configured services. All their requests stay local to this suite.
    global.fetch = fetchSpy;
    process.env.SUPER_ADMINS = `${people.boss.email.toUpperCase()}, ${people.quiet.email}`;
    process.env.BOT_SERVICE_TOKEN = 'service-token';
    process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example.test/';
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const person of Object.values(people)) person.id = (await prisma.user.create({ data: { uuid: randomUUID(), email: person.email, name: person.email.split('-')[0], matrixChatId: person.matrix } })).id;
    bossBrick = (await prisma.bot.create({ data: { ownerId: people.boss.id, createdById: people.boss.id, name: 'Brick', behaviorConfig: {} } })).id;
    await prisma.bot.create({ data: { ownerId: people.other.id, createdById: people.other.id, name: 'Brick', behaviorConfig: {} } });
  });
  beforeEach(async () => {
    fetchSpy.mockReset().mockImplementation(offline);
    left = 25;
    mockUser.current = null;
    await clear();
  });
  afterAll(async () => {
    global.fetch = fetchBefore;
    await clear();
    await prisma.bot.deleteMany({ where: { ownerId: { in: [people.boss.id, people.other.id] } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(people).map((person) => person.id) } } });
    for (const [name, value] of [['SUPER_ADMINS', envBefore.admins], ['BOT_SERVICE_TOKEN', envBefore.service], ['NEXT_PUBLIC_API_URL', envBefore.url], ['ENCRYPTION_KEY', envBefore.key]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await prisma.$disconnect();
  });

  it('warns once when something is running out, once more when urgent, and clears when there is room again', async () => {
    // 5 dollars a day over three days, 25 left: about 5 days
    await reading(at(-3), 40);
    await check(now);
    await check(at(0.01));
    let boss = await openNotices(people.boss.id);
    expect(boss).toHaveLength(1);
    expect(boss[0].title).toBe('Computer machines: about 5 days left');
    expect(boss[0].body).toContain('Tap to top up.');
    expect(boss[0].href).toBe('/admin/ai-providers/costs');
    expect(await openNotices(people.quiet.id)).toHaveLength(1);
    expect(await openNotices(people.other.id)).toHaveLength(0);

    // Dismissed stays dismissed while it is the same step
    await prisma.userNotice.updateMany({ where: { userId: people.boss.id }, data: { dismissedAt: now } });
    await check(at(0.02));
    expect(await openNotices(people.boss.id)).toHaveLength(0);

    left = 6;
    await check(at(1));
    await check(at(1.01));
    boss = await openNotices(people.boss.id);
    expect(boss).toHaveLength(1);
    expect(boss[0].dedupeKey.endsWith(':urgent')).toBe(true);
    // The first warning of the other admin, never dismissed, gives way to the urgent one
    expect((await openNotices(people.quiet.id)).map((notice) => notice.dedupeKey.split(':')[2])).toEqual(['urgent']);
    expect(await prisma.budgetWarning.count()).toBe(1);

    // A top-up: the pace is unchanged, the room is far past the line
    left = 500;
    await check(at(2));
    expect(await openNotices(people.boss.id)).toHaveLength(0);
    expect(await openNotices(people.quiet.id)).toHaveLength(0);
    expect((await prisma.budgetWarning.findFirstOrThrow()).closedAt).not.toBeNull();
  });

  it('ends a first warning on a top-up that lands just above the line, and says the next shortage again', async () => {
    // $25 at $5 a day is about 5 days. A top-up to $40 is about 8: past the line, but not by the margin a slower pace would need
    await reading(at(-3), 40);
    await check(now);
    expect(await openWarnings()).toEqual(['machines:soon']);
    expect(await say(now)).toHaveLength(1);
    left = 40;
    await check(at(0.1));
    expect(await openWarnings()).toEqual([]);
    left = 25;
    await check(at(0.2));
    expect(await openWarnings()).toEqual(['machines:soon']);
    expect((await say(at(0.2)))[0]).toContain('Computer machines: about');
  });

  it('says nothing and closes nothing when the balance cannot be read, and never calls it zero', async () => {
    await reading(at(-3), 40);
    await check(now);
    const failing = async () => new Response('no', { status: 500 });
    const later = at(1);
    const state = await readBudgetState({ now: later, services: [service], fetchImpl: failing });
    expect(state.services[0]).toMatchObject({ state: 'unknown', remaining: null, percentLeft: null });
    await checkBudget({ now: later, force: true, read: (options) => readBudgetState({ ...options, services: [service], fetchImpl: failing }) });
    expect((await prisma.budgetWarning.findFirstOrThrow()).closedAt).toBeNull();
    expect(await openNotices(people.boss.id)).toHaveLength(1);
  });

  it('says "not enough data" rather than guessing from too little history', async () => {
    left = 1;
    const state = await readBudgetState({ now, services: [service], fetchImpl });
    expect(state.services[0].outlook).toMatchObject({ days: null, why: 'not_enough' });
    await check(at(0.1));
    expect(await prisma.budgetWarning.count()).toBe(0);
  });

  it('gives the chat message only to a super admin with a chat address, from their own Brick, and never twice', async () => {
    await reading(at(-3), 40);
    await check(now);
    const [message, ...rest] = await claimMessages(now);
    expect(rest).toEqual([]);
    expect(message.botId).toBe(bossBrick);
    expect(message.address).toBe(people.boss.matrix);
    expect(message.text).toContain('**Computer machines: about 5 days left.**');
    expect(message.text).toContain('أجهزة الكمبيوتر السحابية');
    expect(message.text).toContain('](https://orbit.example.test/admin/ai-providers/costs)');
    expect(message.text).not.toContain('secret-key');
    // Held by whoever claimed it
    expect(await claimMessages(at(0))).toEqual([]);
    // The acknowledgement was lost: the same key comes back, so the bot server knows it said it
    const again = await claimMessages(new Date(now.getTime() + LEASE_MS + 1));
    expect(again.map((entry) => entry.key)).toEqual([message.key]);
    expect(await messageSent(message.key, now)).toBe(true);
    expect(await claimMessages(at(1))).toEqual([]);

    // The urgent step is one more message, with its own key
    left = 6;
    await check(at(1));
    const urgent = await claimMessages(at(1));
    expect(urgent).toHaveLength(1);
    expect(urgent[0].key).not.toBe(message.key);
  });

  it('keeps the chat route for the bot server alone', async () => {
    const ask = (token: string | null, body: unknown) =>
      chatRoute(new NextRequest('https://orbit.example.test/api/bricks/budget-warnings', { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body) }));
    expect((await ask(null, { action: 'claim' })).status).toBe(401);
    expect((await ask('wrong', { action: 'claim' })).status).toBe(401);
    const answer = await ask('service-token', { action: 'claim' });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ messages: [] });
  });

  it('tells only super admins', async () => {
    expect((await superAdmins()).map((user) => user.id).sort()).toEqual([people.boss.id, people.quiet.id].sort());
  });

  it('uses each super admin’s language for the same warning on their home page', async () => {
    const preference = await prisma.userPreference.create({ data: { userId: people.quiet.id, key: LANGUAGE_KEY, value: 'ar-SA' } });
    try {
      await reading(at(-3), 40);
      await check(now);
      expect(await openNotices(people.boss.id)).toMatchObject([{ title: 'Computer machines: about 5 days left', body: expect.stringContaining('Tap to top up.') }]);
      expect(await openNotices(people.quiet.id)).toMatchObject([{ title: expect.stringContaining('أجهزة الكمبيوتر السحابية'), body: expect.stringContaining('اضغط لإضافة رصيد.') }]);
    } finally {
      await prisma.userPreference.delete({ where: { id: preference.id } });
    }
  });

  it('gives the page to super admins only, and never gives a key back', async () => {
    const request = (method: string, body?: unknown) => new NextRequest('https://orbit.example.test/api/admin/budget', { method, ...(body ? { body: JSON.stringify(body) } : {}) });
    for (const user of [null, { id: people.other.id, email: people.other.email }]) {
      mockUser.current = user;
      expect((await GET(request('GET'))).status).toBe(403);
      expect((await PATCH(request('PATCH', { warnDays: 3, urgentDays: 1 }))).status).toBe(403);
      expect((await PUT(request('PUT', { listeningKey: 'org-key-1234567890' }))).status).toBe(403);
    }
    mockUser.current = { id: people.boss.id, email: people.boss.email };
    fetchSpy.mockImplementation(async () => new Response('{}', { status: 401 }));
    try {
      const turnedDown = await PUT(request('PUT', { listeningKey: 'org-key-1234567890' }));
      expect(turnedDown.status).toBe(400);
      expect(await prisma.appSetting.findUnique({ where: { key: 'budget-soniox-key' } })).toBeNull();
      // No answer from the service: nothing is saved and the page is told so
      fetchSpy.mockImplementation(async () => new Response('down', { status: 503 }));
      const unchecked = await PUT(request('PUT', { listeningKey: 'org-key-1234567890' }));
      expect(unchecked.status).toBe(502);
      expect((await unchecked.json()).error).toContain('not saved');
      expect(await prisma.appSetting.findUnique({ where: { key: 'budget-soniox-key' } })).toBeNull();
      fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ available_balance_usd: 12 }), { status: 200 }));
      const saved = await PUT(request('PUT', { listeningKey: 'org-key-1234567890' }));
      expect(saved.status).toBe(200);
      const text = await saved.text();
      expect(text).not.toContain('org-key-1234567890');
      expect(JSON.parse(text).listeningKey).toEqual({ last4: '7890' });
      const stored = await prisma.appSetting.findUniqueOrThrow({ where: { key: 'budget-soniox-key' } });
      expect(JSON.stringify(stored.value)).not.toContain('org-key-1234567890');
    } finally {
      fetchSpy.mockImplementation(offline);
    }
    expect((await PATCH(request('PATCH', { warnDays: 2, urgentDays: 5 }))).status).toBe(400);
    const changed = await PATCH(request('PATCH', { warnDays: 10, urgentDays: 3 }));
    expect(changed.status).toBe(200);
    expect((await changed.json()).warn).toEqual({ warnDays: 10, urgentDays: 3 });
  });

  it('adds up the month to the sum of its rows, and says where it ends only with enough history', async () => {
    const event = (kind: string, pool: string, route: string | null, costMicros: number, when: Date) =>
      prisma.meterEvent.create({
        data: {
          eventId: randomUUID(), kind, pool, occurredAt: when, personKey: `person:${people.other.id}`, personId: people.other.id, botId: 'brick-1', brick: true,
          payerKind: 'universe', route, quantity: 60, unit: kind === 'speech' ? 'second' : 'use', costMicros, basis: kind === 'model_call' ? 'measured' : 'estimated', detail: {},
        },
      });
    await event('model_call', 'chat', 'key', 1_000_000, at(-1));
    let state = await readBudgetState({ now, services: [] });
    expect(state.month.forecastMicros).toBeNull();
    await event('app_use', 'chat', 'app', 2_000_000, at(-4));
    await event('app_use', 'chat', 'instant', 500_000, at(-2));
    await event('speech', 'chat', null, 700_000, at(-1));
    await event('computer_time', 'computer', null, 3_000_000, at(-1));
    state = await readBudgetState({ now, services: [] });
    const rows = Object.fromEntries(state.month.areas.map((area) => [area.key, area.micros]));
    expect(rows).toEqual({ chat: 1_000_000, computers: 3_000_000, apps: 2_000_000, instant: 500_000, speech: 700_000, files: 0 });
    expect(state.month.spentMicros).toBe(7_200_000);
    expect(state.month.forecastMicros).toBeGreaterThan(state.month.spentMicros as number);
  });

  it('writes down every saved limit change, with who made it, whatever saved it', async () => {
    const save = (value: object) => prisma.appSetting.upsert({ where: { key: 'meter' }, create: { key: 'meter', value, updatedById: people.boss.id }, update: { value, updatedById: people.boss.id } });
    await save({ poolCeilingMicros: 25_000_000 });
    await save({ poolCeilingMicros: 30_000_000 });
    // Saving the same thing again is not a change
    await save({ poolCeilingMicros: 30_000_000 });
    // Other settings are not limits
    await prisma.appSetting.upsert({ where: { key: 'budget-check' }, create: { key: 'budget-check', value: { at: 'x' } }, update: { value: { at: 'y' } } });
    const changes = await recentChanges();
    expect(changes).toHaveLength(2);
    expect(changes[0]).toMatchObject({ setting: 'meter', by: 'boss', before: { poolCeilingMicros: 25_000_000 }, after: { poolCeilingMicros: 30_000_000 } });
  });

  // ---------- From the independent money read (23 Dec): each of these once said or did the wrong thing ----------

  const meter = (value: object) => prisma.appSetting.upsert({ where: { key: 'meter' }, create: { key: 'meter', value }, update: { value } });
  const used = (kind: string, pool: string, route: string | null, costMicros: number | null, when: Date, more: Record<string, unknown> = {}) =>
    prisma.meterEvent.create({
      data: {
        eventId: randomUUID(), kind, pool, occurredAt: when, personKey: `person:${people.other.id}`, personId: people.other.id, botId: 'brick-1', brick: true,
        payerKind: 'universe', route, quantity: 60, unit: kind === 'speech' ? 'second' : 'use', costMicros, basis: costMicros === null ? 'unknown' : 'measured', detail: {}, ...more,
      } as never,
    });
  const look = (when: Date, services: Service[] = []) => checkBudget({ now: when, force: true, read: (options) => readBudgetState({ ...options, services }) });
  const openWarnings = async () => (await prisma.budgetWarning.findMany({ where: { closedAt: null, NOT: { item: { startsWith: 'share_' } } } })).map((warning) => `${warning.item}:${warning.urgentAt ? 'urgent' : 'soon'}`);
  const say = async (when: Date) => {
    const messages = await claimMessages(when);
    for (const message of messages) await messageSent(message.key, when);
    return messages.map((message) => message.text.split('\n')[0]).filter((line) => !line.includes('monthly'));
  };

  it('keeps checking when a balance has barely moved and would last longer than a date can say', async () => {
    await reading(at(-7), 100.000006);
    left = 100;
    await expect(check(now)).resolves.toBe(true);
    expect(await openWarnings()).toEqual([]);
  });

  it('ends a warning when another account with more in it takes its place, and keeps it for the same money under a new key', async () => {
    await reading(at(-3), 25);
    await reading(at(-0.1), 1.5);
    left = 1;
    await check(now);
    expect(await openWarnings()).toEqual(['machines:urgent']);
    const otherKey = (value: string): Service => ({ ...service, key: () => value });
    const with_ = (key: string, when: Date) => checkBudget({ now: when, force: true, read: (options) => readBudgetState({ ...options, services: [otherKey(key)], fetchImpl }) });
    // The same dollar under a new key: nothing was added, so it is still running out
    await with_('rotated-key', at(0.1));
    expect(await openWarnings()).toEqual(['machines:urgent']);
    // A cent more under a new key is the same money
    left = 1.01;
    await with_('rotated-again', at(0.15));
    expect(await openWarnings()).toEqual(['machines:urgent']);
    left = 100;
    await with_('another-account', at(0.2));
    expect(await openWarnings()).toEqual([]);
    expect(await openNotices(people.boss.id)).toEqual([]);
    // No report or message carries the mark the warning keeps
    mockUser.current = { id: people.boss.id, email: people.boss.email };
    expect(JSON.stringify(await (await GET(new NextRequest('https://orbit.example.test/api/admin/budget'))).json())).not.toMatch(/"accounts?"/);
  });

  it('clears the earlier step at a later look when clearing it failed once', async () => {
    await reading(at(-3), 25);
    await reading(at(-0.1), 1.5);
    left = 1;
    await check(now);
    const [urgent] = await openNotices(people.boss.id);
    const soonKey = urgent.dedupeKey!.replace(/:urgent$/, ':soon');
    await prisma.userNotice.create({ data: { userId: people.boss.id, kind: 'budget', dedupeKey: soonKey, title: 'Earlier step', body: 'Earlier step', href: urgent.href } });
    await check(at(0.01));
    expect((await openNotices(people.boss.id)).map((notice) => notice.dedupeKey)).toEqual([urgent.dedupeKey]);
  });

  it('keeps a warning open until its notices can be taken down with it', async () => {
    await reading(at(-3), 25);
    await reading(at(-0.1), 1.5);
    left = 1;
    await check(now);
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION budget_test_refuse() RETURNS trigger AS $$ BEGIN IF NEW.kind = 'budget' AND NEW.dismissed_at IS NOT NULL THEN RAISE EXCEPTION 'no'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER budget_test_refuse BEFORE UPDATE ON user_notices FOR EACH ROW EXECUTE FUNCTION budget_test_refuse()`);
    left = 500;
    try {
      await expect(check(at(0.1))).rejects.toThrow();
      expect(await openWarnings()).toEqual(['machines:urgent']);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER budget_test_refuse ON user_notices`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION budget_test_refuse()`);
    }
    await check(at(0.2));
    expect(await openWarnings()).toEqual([]);
    expect(await openNotices(people.boss.id)).toEqual([]);
  });

  it('does not let a slow check that read before a newer one open the warning again', async () => {
    await meter({ poolCeilingMicros: 40_000_000 });
    await used('computer_time', 'computer', null, 40_000_000, at(-0.05));
    let release = () => {};
    let readNow = () => {};
    const reading_ = new Promise<void>((resolve) => (readNow = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    // Reads the limit as full, then is held up before it writes
    const slow = checkBudget({
      now,
      force: true,
      read: async (options) => {
        const state = await readBudgetState({ ...options, services: [] });
        readNow();
        await held;
        return state;
      },
    });
    await reading_;
    await meter({ poolCeilingMicros: 400_000_000 });
    await look(at(0.001));
    release();
    await slow;
    expect(await prisma.budgetWarning.count({ where: { closedAt: null } })).toBe(0);
    expect(await openNotices(people.boss.id)).toEqual([]);
  });

  it('counts what the automatic checks cost, and does not call a voice check unpriced', async () => {
    await meter({ poolCeilingMicros: 40_000_000 });
    await used('model_call', 'chat', 'universe-ai', 1_000_000, at(-0.05));
    await used('model_call', 'chat', 'voice-check', null, at(-0.05));
    await prisma.decisionMonth.upsert({ where: { id: 'all' }, create: { id: 'all', period: '2031-03', committedMicros: BigInt(2_000_000) }, update: { period: '2031-03', committedMicros: BigInt(2_000_000) } });
    const { month } = await readBudgetState({ now, services: [] });
    expect(month.areas.find((area) => area.key === 'chat')).toMatchObject({ micros: 1_000_000, sure: 'Measured', unpriced: 0 });
    expect(month.areas.find((area) => area.key === 'checks')).toMatchObject({ micros: 2_000_000, sure: 'Estimated' });
    expect(month).toMatchObject({ spentMicros: 3_000_000, incomplete: false, estimated: true });
    // Another month's sum is not this month's
    await prisma.decisionMonth.update({ where: { id: 'all' }, data: { period: '2031-02' } });
    expect((await readBudgetState({ now, services: [] })).month.areas.map((area) => area.key)).not.toContain('checks');
  });

  it('says where the month ends when the automatic checks are the only cost', async () => {
    await prisma.decisionMonth.create({ data: { id: 'all', period: '2031-03', committedMicros: BigInt(2_000_000) } });
    const { month } = await readBudgetState({ now, services: [] });
    expect(month.forecastMicros).toBeGreaterThan(2_000_000);
    expect(month.forecastPartial).toBe(false);
    // Other use with too few days to average still holds it back
    await used('model_call', 'chat', 'universe-ai', 1_000_000, at(-1));
    expect((await readBudgetState({ now, services: [] })).month.forecastMicros).toBeNull();
  });

  it('does not let a slow check reopen what a newer one closed before it failed halfway', async () => {
    await reading(at(-3), 25);
    await reading(at(-0.1), 1.5);
    left = 1;
    await check(now);
    expect(await openWarnings()).toEqual(['machines:urgent']);
    let release = () => {};
    let readNow = () => {};
    const hasRead = new Promise<void>((resolve) => (readNow = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow = checkBudget({
      now: at(0.01),
      force: true,
      read: async (options) => {
        const state = await readBudgetState({ ...options, services: [service], fetchImpl });
        readNow();
        await held;
        return state;
      },
    });
    await hasRead;
    left = 100;
    // Closes the warning, then breaks before the rest is settled
    const halfway = checkBudget({
      now: at(0.1),
      force: true,
      read: async (options) => Object.defineProperty({ ...(await readBudgetState({ ...options, services: [service], fetchImpl })) }, 'shares', {
        get: () => {
          throw new Error('halfway');
        },
      }),
    });
    await expect(halfway).rejects.toThrow('halfway');
    expect(await openWarnings()).toEqual([]);
    release();
    await slow;
    expect(await openWarnings()).toEqual([]);
    expect(await openNotices(people.boss.id)).toEqual([]);
  });

  it('writes again after a database clock that was ahead is put right', async () => {
    await prisma.appSetting.create({ data: { key: 'budget-settled', value: { began: '2999-01-01T00:00:00.000000' } } });
    await reading(at(-3), 25);
    await reading(at(-0.1), 1.5);
    left = 1;
    await check(now);
    expect(await openWarnings()).toEqual(['machines:urgent']);
  });

  it('says it again when a topped-up service runs short again', async () => {
    await reading(at(-3), 25);
    await reading(at(-0.1), 10.5);
    left = 10;
    await check(now);
    expect(await openWarnings()).toEqual(['machines:urgent']);
    expect(await say(now)).toHaveLength(1);
    // About 8 days: past the line, so nothing is running out and nothing is left open
    left = 40;
    await check(at(0.1));
    expect(await openWarnings()).toEqual([]);
    const said: string[] = [];
    for (let day = 1; day <= 7; day++) {
      left = 40 - day * 5;
      await check(at(0.1 + day));
      said.push(...(await say(at(0.1 + day))));
    }
    expect(said.length).toBeGreaterThanOrEqual(2);
  });

  it('does not say anything again when only the pace slowed', async () => {
    await reading(at(-3), 25);
    await reading(at(-0.1), 10.5);
    left = 10;
    await check(now);
    await say(now);
    // The same money, days later with no use: the days left rise, but nothing was added
    await check(at(3));
    expect(await openWarnings()).toEqual(['machines:urgent']);
    expect(await say(at(3))).toEqual([]);
  });

  it('starts a limit afresh each month', async () => {
    const april = new Date('2031-04-01T06:00:00.000Z');
    const from = (days: number) => new Date(april.getTime() + days * day);
    await meter({ poolCeilingMicros: 30_000_000, memberAllowanceMicros: 5_000_000 });
    for (let index = -10; index < 0; index++) await used('computer_time', 'computer', null, 3_000_000, from(index));
    await look(from(-0.4));
    expect(await openWarnings()).toEqual(['limit_computers:urgent']);
    // Used up, so the 100% warning is the one that says it
    expect(await sayAll(from(-0.4))).toEqual(['Computers: monthly budget used up.']);
    await look(april);
    expect(await openWarnings()).toEqual([]);
    const said: string[] = [];
    for (let index = 0; index < 10; index++) {
      await used('computer_time', 'computer', null, 3_000_000, from(index + 0.4));
      await look(from(index + 0.5));
      said.push(...(await say(from(index + 0.5))));
    }
    expect(said.length).toBeGreaterThanOrEqual(1);
    expect((await openWarnings()).join()).toContain('limit_computers');
  });

  it('calls a month with no prices unknown, and closes nothing on it', async () => {
    await meter({ poolCeilingMicros: 30_000_000 });
    await used('computer_time', 'computer', null, null, at(-4));
    let state = await readBudgetState({ now, services: [] });
    expect(state.month).toMatchObject({ spentMicros: null, forecastMicros: null, incomplete: true });
    expect(state.limits[0].outlook).toMatchObject({ days: null, why: 'unpriced' });
    const facts: WarningFacts = { item: 'limit_computers', fix: 'limit', days: 5, out: false, percentLeft: null, remaining: null, unit: null, renewsAt: null, runsOutAt: null, resetsAt: null };
    await prisma.budgetWarning.create({ data: { item: 'limit_computers', openedAt: at(-1), facts: facts as object } });
    await look(now);
    expect(await openWarnings()).toEqual(['limit_computers:soon']);
    // With some of it priced, both figures are the least they can be
    await used('model_call', 'chat', 'key', 1_000_000, at(-4));
    state = await readBudgetState({ now, services: [] });
    expect(state.month).toMatchObject({ spentMicros: 1_000_000, incomplete: true, forecastPartial: true });
  });

  it('paces the Apps limit on the same uses it counts', async () => {
    await meter({ appUseCeilingMicros: 20_000_000, appUseMemberCeilingMicros: 5_000_000 });
    for (let index = -6; index < 0; index++) {
      await used('app_use', 'chat', 'app', 100_000, at(index));
      await used('app_use', 'chat', 'app', 4_000_000, at(index), { detail: { capExempt: true } });
    }
    const state = await readBudgetState({ now, services: [] });
    expect(state.limits[1]).toMatchObject({ counted: 600_000, outlook: { lasts: 'resets' } });
    await look(now);
    expect(await openWarnings()).toEqual([]);
  });

  it.each([0, 1_000_000])('an explicit zero App price ends both warnings while keeping paid history, with ceiling %i', async (ceiling) => {
    const limits = { appUseCeilingMicros: 1_000_000, appUseMemberCeilingMicros: 1_000_000 };
    await meter(limits);
    await used('app_use', 'chat', 'app', 1_000_000, at(-1));
    await look(now);
    expect(await openWarnings()).toEqual(['limit_apps:urgent']);
    expect(await prisma.budgetWarning.count({ where: { item: 'share_apps', closedAt: null } })).toBe(1);

    await meter({ ...limits, appUseMicros: 0, appUseCeilingMicros: ceiling });
    const state = await readBudgetState({ now, services: [] });
    expect(state.limits.find((row) => row.item === 'limit_apps')).toMatchObject({ used: 1_000_000, counted: 1_000_000, ceiling, outlook: { out: false, why: 'free' } });
    expect(state.month.areas.find((row) => row.key === 'apps')?.micros).toBe(1_000_000);
    expect(state.shares?.some((row) => row.item === 'share_apps')).toBe(false);
    if (ceiling) expect((await sharedLimits(now)).find((row) => row.item === 'share_apps')?.used).toBe(1_000_000);
    await look(now);
    expect(await prisma.budgetWarning.count({ where: { closedAt: null } })).toBe(0);
    expect(await openNotices(people.boss.id)).toEqual([]);
    expect(await claimMessages(now)).toEqual([]);
  });

  it('counts unpriced guest replies in the month and pace, excludes failures and keeps priced replies', async () => {
    const reply = (costMicros: number | null, failed = false) => prisma.guestBrickReply.create({
      data: { guestKey: tag, universeKey: 'outside', turnId: randomUUID(), createdAt: at(-4), costMicros, failed },
    });
    await reply(null);
    await reply(null, true);
    await reply(1_000_000, true);
    const first = await readBudgetState({ now, services: [] });
    expect(first.month.areas.find((row) => row.key === 'chat')).toMatchObject({ micros: null, sure: 'Unknown', unpriced: 1 });
    expect(first.month).toMatchObject({ spentMicros: null, forecastMicros: null, incomplete: true, forecastPartial: true });
    await reply(500_000);
    const next = await readBudgetState({ now, services: [] });
    expect(next.month.areas.find((row) => row.key === 'chat')).toMatchObject({ micros: 500_000, sure: 'Estimated', unpriced: 1 });
    expect(next.month).toMatchObject({ spentMicros: 500_000, incomplete: true, forecastPartial: true });
  });

  it('uses the computer envelope’s exact storage rounding for large disks', async () => {
    await meter({ storageMicrosPerGbMonth: 1_000_000 });
    await used('stored_bytes', 'computer', null, 0, at(-1), { quantity: BigInt('10000000000000001'), unit: 'byte' });
    const state = await readBudgetState({ now, services: [] });
    expect(state.month.areas.find((row) => row.key === 'files')?.micros).toBe(10_000_000_000_001);
    expect(state.computers.setAsideMicros).toBe(10_000_000_000_001);
  });

  it('keeps a billing block apart from what is left, so it is not counted as use', async () => {
    for (let index = 7; index > 0; index--) await reading(at(-index), 60 + index * 0.1);
    let body: object = { balance_usd: 60, past_due: true };
    const answer = async () => new Response(JSON.stringify(body), { status: 200 });
    const read = (when: Date) => checkBudget({ now: when, force: true, read: (options) => readBudgetState({ ...options, services: [service], fetchImpl: answer }) });
    await read(at(-0.2));
    const blocked = await prisma.budgetWarning.findFirstOrThrow({ where: { closedAt: null } });
    expect(warningBody(blocked.facts as unknown as WarningFacts)).toContain('refusing work');
    body = { balance_usd: 60 };
    await read(now);
    const state = await readBudgetState({ now: at(0.01), services: [service], fetchImpl: answer });
    expect(state.services[0].outlook.days).toBeGreaterThan(100);
    expect(await openWarnings()).toEqual([]);
  });

  it('reads each provider answer without inventing or hiding a zero', () => {
    const deepseek = (infos: object[], available = true) => balanceFrom('deepseek', { is_available: available, balance_infos: infos });
    expect(deepseek([{ currency: 'CNY', total_balance: '500.00' }, { currency: 'USD', total_balance: '0.00' }])).toMatchObject({ unit: 'cny', remaining: 500_000_000 });
    expect(deepseek([{ currency: 'CNY', total_balance: '5' }, { currency: 'USD', total_balance: '5' }])).toEqual({ ok: false });
    expect(deepseek([{ currency: 'USD', total_balance: '0.00' }])).toEqual({ ok: false });
    expect(deepseek([{ currency: 'USD', total_balance: '0.01' }], false)).toMatchObject({ remaining: 10_000, blocked: true });
    expect(balanceFrom('soniox', { available_balance_usd: null, invoice_billing_enabled: true })).toMatchObject({ remaining: null, refills: true, blocked: false });
    expect(balanceFrom('soniox', { available_balance_usd: 0, balance_exhausted: true, autopay_enabled: true, has_payment_method: true })).toMatchObject({ refills: false, blocked: true });
    expect(balanceFrom('elevenlabs', { character_count: 100_000, character_limit: 100_000, max_credit_limit_extension: 1000 })).toMatchObject({ remaining: 1000, capacity: 101_000, refills: false });
    expect(balanceFrom('elevenlabs', { character_count: 100_000, character_limit: 100_000, max_credit_limit_extension: 'unlimited' })).toMatchObject({ refills: true });
    const facts: WarningFacts = { item: 'speaking', fix: 'topup', days: 1, out: false, percentLeft: 0, remaining: 500, unit: 'characters', renewsAt: null, runsOutAt: null, resetsAt: null };
    expect(warningBody(facts)).toContain('Less than 1%');
  });

  it('shows nothing old as current: a key that cannot be opened, or a reading hours old', async () => {
    await reading(at(-3), 40);
    const broken: Service = { ...service, key: () => { throw new Error('cannot open'); } };
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await readBudgetState({ now, services: [broken], fetchImpl })).services[0]).toMatchObject({ state: 'unknown', remaining: null });
    // Another account's readings are not this one's
    const other: Service = { ...service, key: () => 'another-key' };
    expect((await readBudgetState({ now, services: [other], fetchImpl })).services[0].outlook).toMatchObject({ why: 'not_enough' });
  });

  it('says used up when there is no room for one more use, and not because a running job holds the room', async () => {
    await meter({ poolCeilingMicros: 30_000_000 });
    await used('computer_time', 'computer', null, 29_990_000, at(-8));
    expect((await readBudgetState({ now, services: [] })).limits[0].outlook).toMatchObject({ out: true });
    await prisma.meterEvent.deleteMany();
    await prisma.decisionMonth.deleteMany();
    for (let index = -8; index < 0; index++) await used('computer_time', 'computer', null, 500_000, at(index));
    await prisma.meterReservation.create({ data: { reservationKey: randomUUID(), personKey: `person:${people.other.id}`, personId: people.other.id, botId: 'brick-1', amountMicros: 26_000_000, state: 'held', expiresAt: at(0.01) } as never });
    const state = await readBudgetState({ now, services: [] });
    expect(state.limits[0].outlook.out).toBe(false);
    await look(now);
    expect(await openWarnings()).toEqual([]);
  });

  it('takes the notice off a removed super admin, and closes a warning whose limit was emptied', async () => {
    await meter({ poolCeilingMicros: 30_000_000 });
    for (let index = -8; index < 0; index++) await used('computer_time', 'computer', null, 3_000_000, at(index));
    await look(now);
    // Days left, and 75% of the budget used
    expect(await openNotices(people.quiet.id)).toHaveLength(2);
    const admins = process.env.SUPER_ADMINS;
    try {
      process.env.SUPER_ADMINS = people.boss.email;
      await look(at(0.05));
      expect(await openNotices(people.quiet.id)).toHaveLength(0);
      expect(await openNotices(people.boss.id)).toHaveLength(2);
    } finally {
      process.env.SUPER_ADMINS = admins;
    }
    await meter({ poolCeilingMicros: null });
    await look(at(0.1));
    expect(await openWarnings()).toEqual([]);
    expect(await openNotices(people.boss.id)).toHaveLength(0);
  });

  it('closes the Listening warning when its key is taken away', async () => {
    await prisma.budgetWarning.create({ data: { item: 'listening', openedAt: at(-1), facts: {} } });
    await look(now, [{ item: 'listening', source: 'soniox', key: null, base: 'https://api.soniox.com', kind: 'needs_key' }]);
    expect(await openWarnings()).toEqual([]);
  });

  it('gives another switched-on voice service a row of its own', async () => {
    const voice = (name: string, adapter: string, more: object) =>
      prisma.voiceProvider.create({ data: { name: `${name}-${tag}`, adapter, enabled: true, ownerId: null, speech: true, recognition: false, apiKeyEncrypted: null, ...more } as never });
    const made = await Promise.all([voice('default', 'elevenlabs', { defaultSpeech: true }), voice('second', 'soniox', {})]);
    try {
      const rows = (await servicesInUse({} as NodeJS.ProcessEnv)).filter((entry) => entry.source === 'soniox' || entry.source === 'elevenlabs');
      expect(rows.map((entry) => [entry.item.split(':')[0], entry.source, entry.kind])).toEqual([['speaking', 'elevenlabs', 'unknown'], ['speaking_other', 'soniox', 'needs_key']]);
    } finally {
      await prisma.voiceProvider.deleteMany({ where: { id: { in: made.map((provider) => provider.id) } } });
    }
  });

  it('shows the balance of the provider Universe AI runs on, and another paid account on a row of its own', async () => {
    const made = await Promise.all(
      [
        { name: `a-${tag}`, type: 'openai', endpoint: 'https://api.openai.com/v1', isDefault: true, apiKeyEncrypted: null },
        { name: `b-${tag}`, type: 'openai', endpoint: 'https://api.deepseek.com/v1', isDefault: false, apiKeyEncrypted: 'x:y:z' },
      ].map((data) => prisma.botsAiProvider.create({ data: { ...data, providerId: data.name, enabled: true, ownerId: null } as never })),
    );
    try {
      const rows = (await servicesInUse({} as NodeJS.ProcessEnv)).filter((entry) => entry.item.startsWith('chat_ai'));
      expect(rows.map((entry) => [entry.item.split(':')[0], entry.source])).toEqual([['chat_ai', null], ['chat_ai_other', 'deepseek']]);
    } finally {
      await prisma.botsAiProvider.deleteMany({ where: { providerId: { in: made.map((provider) => provider.providerId) } } });
    }
  });

  // ---------- From the second money read ----------

  const answering = (body: () => object | null) => async () => {
    const answer = body();
    return answer ? new Response(JSON.stringify(answer), { status: 200 }) : new Response('no', { status: 500 });
  };
  const lookAt = (when: Date, services: Service[], from: () => Promise<Response>) => checkBudget({ now: when, force: true, read: (options) => readBudgetState({ ...options, services, fetchImpl: from }) });

  it('says "stopped" once however often a read fails in between', async () => {
    const said: string[] = [];
    for (let turn = 0; turn < 6; turn++) {
      const when = at(turn * 0.05);
      await lookAt(when, [service], answering(() => (turn % 2 ? null : { balance_usd: 60, past_due: true })));
      said.push(...(await say(when)));
    }
    expect(said).toEqual(['**Computer machines: stopped.**']);
    expect(await openWarnings()).toEqual(['machines:urgent']);
  });

  it('still warns when one use has no price, and says it is the most that can be left', async () => {
    await meter({ poolCeilingMicros: 30_000_000 });
    for (let index = -8; index < 0; index++) await used('computer_time', 'computer', null, 3_000_000, at(index + 0.01));
    await used('model_call', 'computer', 'universe-ai', null, at(-1));
    const state = await readBudgetState({ now, services: [] });
    expect(state.limits[0].outlook).toMatchObject({ atMost: true });
    expect(state.limits[0].outlook.days).toBeLessThan(7);
    await look(now);
    expect((await openWarnings())[0]).toContain('limit_computers');
    expect((await say(now))[0]).toContain('Computers: at most about');
    // A slower pace alone never closes it while some use has no price
    await look(at(3));
    expect(await openWarnings()).toHaveLength(1);
    expect(await say(at(3))).toEqual([]);
  });

  it('ends the warning when room is really added, whatever the prices, and says the next shortage', async () => {
    await meter({ poolCeilingMicros: 30_000_000 });
    for (let index = -8; index < 0; index++) await used('computer_time', 'computer', null, 3_000_000, at(index + 0.01));
    await used('model_call', 'computer', 'universe-ai', null, at(-1));
    await look(now);
    expect(await openWarnings()).toEqual(['limit_computers:urgent']);
    await say(now);
    await meter({ poolCeilingMicros: 48_000_000 });
    await look(at(0.1));
    expect(await openWarnings()).toEqual([]);
    await used('computer_time', 'computer', null, 18_000_000, at(0.15));
    await look(at(0.2));
    expect((await say(at(0.2)))[0]).toContain('Computers: at most about');
  });

  it('ends a first warning too when the limit is raised and one use has no price', async () => {
    await meter({ poolCeilingMicros: 42_000_000 });
    for (let index = -8; index < 0; index++) await used('computer_time', 'computer', null, 3_000_000, at(index + 0.01));
    await used('model_call', 'computer', 'universe-ai', null, at(-1));
    await look(now);
    expect(await openWarnings()).toEqual(['limit_computers:soon']);
    await meter({ poolCeilingMicros: 300_000_000 });
    await look(at(0.1));
    expect(await openWarnings()).toEqual([]);
  });

  it('shows a service whose key cannot be opened once, not again as another', async () => {
    const voice = await prisma.voiceProvider.create({ data: { name: `broken-${tag}`, adapter: 'elevenlabs', enabled: true, ownerId: null, speech: true, recognition: false, defaultSpeech: true, apiKeyEncrypted: 'not-a-key' } as never });
    const account = await prisma.botsAiProvider.create({ data: { providerId: `broken-${tag}`, name: `broken-${tag}`, type: 'openai', endpoint: 'https://api.deepseek.com', enabled: true, ownerId: null, isDefault: true, apiKeyEncrypted: 'not-a-key' } as never });
    try {
      const rows = (await servicesInUse({} as NodeJS.ProcessEnv)).filter((entry) => entry.source);
      expect(rows.map((entry) => entry.item)).toEqual(['speaking', 'chat_ai']);
    } finally {
      await prisma.voiceProvider.delete({ where: { id: voice.id } });
      await prisma.botsAiProvider.delete({ where: { providerId: account.providerId } });
    }
  });

  it('keeps no figure for a service billed by invoice, and calls an empty account used up', async () => {
    expect(balanceFrom('soniox', { available_balance_usd: '0.00', invoice_billing_enabled: true, balance_exhausted: false })).toMatchObject({ remaining: null, refills: true, blocked: false });
    const chat: Service = { item: 'chat_ai', source: 'deepseek', key: () => 'k', base: 'https://api.deepseek.com', kind: 'balance' };
    const empty = answering(() => ({ is_available: false, balance_infos: [{ currency: 'USD', total_balance: '0.00' }] }));
    await lookAt(now, [chat], empty);
    expect((await say(now))[0]).toBe('**Chat and computer AI: used up.**');
  });

  it('shows the account an automatic check runs on, once the check uses it', async () => {
    const connection = await prisma.decisionConnection.create({ data: { company: 'deepseek', model: `checks-${tag}`, name: 'Checks', url: 'https://api.deepseek.com/chat/completions', apiKeyEncrypted: encryptApiKey('key-checks'), keyLast4: 'ecks', priceIn: 1, priceOut: 1, termsSeen: '2026-12-23' } });
    const rows = async () => (await servicesInUse({} as NodeJS.ProcessEnv)).filter((entry) => entry.item.startsWith('checks_other:'));
    const slot = await prisma.decisionSlot.findUnique({ where: { slot: 'voice-check' } });
    const revision = await prisma.decisionRevision.create({ data: { slot: 'voice-check', number: 9_001, state: 'Live', providerId: connection.id, protocol: 'structured-chat', model: connection.model, policyVersion: 'test' } });
    try {
      // Added and not used: nothing runs dry that anyone would miss
      expect(await rows()).toEqual([]);
      await prisma.decisionSlot.upsert({ where: { slot: 'voice-check' }, create: { slot: 'voice-check', liveRevisionId: revision.id }, update: { liveRevisionId: revision.id } });
      expect((await rows()).map((entry) => [entry.source, entry.kind, entry.nth])).toEqual([['deepseek', 'balance', 1]]);
    } finally {
      if (slot) await prisma.decisionSlot.update({ where: { slot: 'voice-check' }, data: { liveRevisionId: slot.liveRevisionId } });
      else await prisma.decisionSlot.deleteMany({ where: { slot: 'voice-check' } });
      await prisma.decisionRevision.delete({ where: { id: revision.id } });
      await prisma.decisionConnection.delete({ where: { id: connection.id } });
    }
  });

  it('gives every other paid account a row and a warning of its own, named by what it does', async () => {
    const voice = (name: string, speech: boolean, recognition: boolean, more: object = {}) =>
      prisma.voiceProvider.create({ data: { name: `${name}-${tag}`, adapter: 'elevenlabs', enabled: true, ownerId: null, speech, recognition, apiKeyEncrypted: encryptApiKey(`key-${name}`), ...more } as never });
    const made = [
      await voice('a', true, true, { defaultSpeech: true, defaultRecognition: true }),
      await voice('b', false, true),
      await voice('c', false, true),
      await voice('d', true, false),
    ];
    const account = (name: string, more: object) => prisma.botsAiProvider.create({ data: { providerId: `${name}-${tag}`, name: `${name}-${tag}`, type: 'openai', endpoint: 'https://api.deepseek.com', enabled: true, ownerId: null, apiKeyEncrypted: encryptApiKey(`key-${name}`), ...more } as never });
    const accounts = [await account('main', { isDefault: true }), await account('second', {})];
    try {
      const rows = (await servicesInUse({} as NodeJS.ProcessEnv)).filter((entry) => entry.source);
      expect(rows.map((entry) => `${entry.item.split(':')[0]} ${entry.nth ?? ''}`.trim())).toEqual(['voice', 'chat_ai', 'chat_ai_other 1', 'listening_other 1', 'listening_other 2', 'speaking_other 1']);
      expect(new Set(rows.map((entry) => entry.item)).size).toBe(rows.length);
      const nothingLeft = answering(() => ({ character_count: 100, character_limit: 100, max_credit_limit_extension: 0 }));
      await lookAt(now, rows.filter((entry) => entry.item.startsWith('listening_other')), nothingLeft);
      expect((await say(now)).sort()).toEqual(['**Other listening service 2: used up.**', '**Other listening service: used up.**']);
    } finally {
      await prisma.voiceProvider.deleteMany({ where: { id: { in: made.map((provider) => provider.id) } } });
      await prisma.botsAiProvider.deleteMany({ where: { providerId: { in: accounts.map((provider) => provider.providerId) } } });
    }
  });

  // ---------- "You're told at 50%, 75% and 100%." (the Limits page, 25 Dec) ----------

  const openShares = async () =>
    (await prisma.budgetWarning.findMany({ where: { closedAt: null, item: { startsWith: 'share_' } }, orderBy: { item: 'asc' } })).map((warning) => `${warning.item}:${(warning.facts as unknown as WarningFacts).share}`);
  const sayAll = async (when: Date) => {
    const messages = await claimMessages(when);
    for (const message of messages) await messageSent(message.key, when);
    return messages.map((message) => message.text.split('\n')[0].replaceAll('**', '')).sort();
  };
  const homeTitles = async () => (await openNotices(people.boss.id)).map((notice) => notice.title).sort();
  /** Computer work of an hour ago, so there is no pace yet and no days-left warning beside it. */
  const spend = (dollars: number, when = at(-0.05)) => used('computer_time', 'computer', null, dollars * 1_000_000, when);

  it.each([
    ['first', '2031-03-26T00:00:00.000Z', 62_800_000, 'limit_computers:soon'],
    ['urgent', '2031-03-30T12:00:00.000Z', 56_300_000, 'limit_computers:urgent'],
  ])('does not repeat a warning for a small rise in room near the month’s end (%s)', async (_step, when, ceiling, open) => {
    // A kept disk that shrinks gives a little room back and can make the limit last until the reset: that is not money added
    const end = new Date(when);
    const from = (days: number) => new Date(end.getTime() + days * day);
    const disk = (gigabytes: number, time: Date) => used('stored_bytes', 'computer', null, 0, time, { quantity: gigabytes * 1e9, unit: 'byte' });
    await meter({ poolCeilingMicros: ceiling, storageMicrosPerGbMonth: 100_000 });
    await disk(10, from(-0.1));
    await spend(43, new Date('2031-03-02T00:00:00.000Z'));
    for (let index = -6; index < 0; index++) await used('computer_time', 'computer', null, 1_691_700, from(index + 0.01));
    await look(end);
    expect(await openWarnings()).toEqual([open]);
    await say(end);
    for (let round = 1; round <= 4; round++) {
      const time = from(round * 0.005);
      await disk(round % 2 ? 9 : 10.6, time);
      await look(time);
      expect(await say(time)).toEqual([]);
    }
  });

  it('tells 50%, 75% and 100% of a shared limit once each, and replaces the step before', async () => {
    await meter({ poolCeilingMicros: 40_000_000 });
    await spend(19);
    await look(now);
    expect(await openShares()).toEqual([]);
    expect(await sayAll(now)).toEqual([]);

    await spend(2);
    await look(at(0.01));
    await look(at(0.02));
    expect(await openShares()).toEqual(['share_computers:50']);
    expect(await homeTitles()).toEqual(['Computers: 50% of the monthly budget used or set aside']);
    const [notice] = await openNotices(people.boss.id);
    expect(notice.body).toBe('$21.00 of $40.00 used or set aside this month. Tap to change the limit.');
    expect(notice.href).toBe('/admin/limits');
    expect(await openNotices(people.other.id)).toHaveLength(0);
    const first = await claimMessages(at(0.02));
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ botId: bossBrick, address: people.boss.matrix });
    expect(first[0].text).toContain('**Computers: 50% of the monthly budget used or set aside.**');
    expect(first[0].text).toContain('أجهزة الكمبيوتر: استُخدم أو حُجز 50% من ميزانية الشهر');
    expect(first[0].text).toContain('[Open Limits · افتح الحدود](https://orbit.example.test/admin/limits)');
    await messageSent(first[0].key, at(0.02));

    await spend(10);
    await look(at(0.03));
    expect(await homeTitles()).toEqual(['Computers: 75% of the monthly budget used or set aside']);
    expect(await sayAll(at(0.03))).toEqual(['Computers: 75% of the monthly budget used or set aside.']);

    // Used up: said once, by the 100% warning, and not again by the days-left one
    await spend(9);
    await look(at(0.04));
    await look(at(0.05));
    expect(await openWarnings()).toEqual(['limit_computers:urgent']);
    expect(await homeTitles()).toEqual(['Computers: monthly budget used up']);
    expect((await openNotices(people.boss.id))[0].body).toContain('New computer work waits until you raise it, or until 1 April.');
    expect(await sayAll(at(0.05))).toEqual(['Computers: monthly budget used up.']);
    expect(await sayAll(at(1))).toEqual([]);
  });

  it('says one message for the highest step when use jumps past two', async () => {
    await meter({ poolCeilingMicros: 40_000_000 });
    await spend(32);
    await look(now);
    expect(await openShares()).toEqual(['share_computers:75']);
    expect(await sayAll(now)).toEqual(['Computers: 75% of the monthly budget used or set aside.']);
  });

  it('starts again under a raised limit, without repeating a step already passed there', async () => {
    await meter({ poolCeilingMicros: 40_000_000 });
    await spend(36);
    await look(now);
    await sayAll(now);
    // 36 of 60 is past 50% already: nothing is said, and the old notice goes
    await meter({ poolCeilingMicros: 60_000_000 });
    await look(at(0.01));
    await look(at(0.02));
    expect(await openShares()).toEqual(['share_computers:50']);
    expect(await homeTitles()).toEqual([]);
    expect(await sayAll(at(0.02))).toEqual([]);
    // The next step under the new number is news
    await spend(10);
    await look(at(0.03));
    expect(await sayAll(at(0.03))).toEqual(['Computers: 75% of the monthly budget used or set aside.']);
    // Raised far enough that nothing is half used: gone, and 50% is said again when it is reached
    await meter({ poolCeilingMicros: 200_000_000 });
    await look(at(0.04));
    expect(await openShares()).toEqual([]);
    await spend(60);
    await look(at(0.05));
    expect(await sayAll(at(0.05))).toEqual(['Computers: 50% of the monthly budget used or set aside.']);
  });

  it('never says a step twice when use only dips, and starts again each month', async () => {
    const row = (used: number): ShareRow => ({ item: 'share_apps', used: used * 1_000_000, ceiling: 100_000_000, measure: 'usd', percent: used, reached: used >= 100 ? 100 : used >= 75 ? 75 : used >= 50 ? 50 : 0 });
    const step = async (value: number, when: Date) => {
      await settleShares([row(value)], when);
      await tellOnHome();
      return sayAll(when);
    };
    expect(await step(80, now)).toEqual(['Apps: 75% of the monthly limit used.']);
    expect(await step(70, at(0.01))).toEqual([]);
    expect(await step(40, at(0.02))).toEqual([]);
    // The notice still says the figure it was told with
    expect((await openNotices(people.boss.id))[0].body).toContain('$80.00 of $100.00 used this month.');
    expect(await step(80, at(0.03))).toEqual([]);
    expect(await step(60, new Date('2031-04-02T00:00:00.000Z'))).toEqual(['Apps: 50% of the monthly limit used.']);
    // A limit that was emptied leaves nothing to say
    await settleShares([], new Date('2031-04-02T01:00:00.000Z'));
    expect(await openShares()).toEqual([]);
    expect(await homeTitles()).toEqual([]);
  });

  it('reads every shared limit the Limits page lists: Apps, computers, voice, gifts and extra', async () => {
    await meter({ poolCeilingMicros: 40_000_000, appUseCeilingMicros: 20_000_000, appUseMemberCeilingMicros: 20_000_000, speechCeilingSeconds: 600, rolloutBudgetMicros: 10_000_000 });
    await spend(10);
    await used('app_use', 'chat', 'app', 11_000_000, at(-0.05));
    await used('speech', 'chat', 'universe-ai', 100_000, at(-0.05), { quantity: 480 });
    await prisma.creditLot.create({ data: { slotKey: `gift:budget-test-${tag}`, subjectKey: `person:${people.other.id}`, periodKey: 'gift', fundingAccountId: 'funding-platform', personId: people.other.id, source: 'gift', amountMicros: BigInt(5_000_000), covers: ['computer'], startsAt: now, issuedAt: at(-0.05) } });
    const rows = await sharedLimits(now);
    expect(rows.map((row) => `${row.item} ${row.percent} ${row.reached}`)).toEqual(['share_computers 25 0', 'share_apps 55 50', 'share_speech 80 75', 'share_gifts 50 50']);
    await look(now);
    expect(await sayAll(now)).toEqual([
      'Apps: 50% of the monthly limit used.',
      'Gifts and extra: 50% of the monthly limit used.',
      'Voice: 75% of the monthly limit used.',
    ]);
    const bodies = (await openNotices(people.boss.id)).map((notice) => notice.body).sort();
    expect(bodies).toEqual([
      '$11.00 of $20.00 used this month. Tap to change the limit.',
      '$5.00 of $10.00 given this month. Tap to change the limit.',
      '8 of 10 minutes used this month. Tap to change the limit.',
    ]);
  });

  it('counts gifts and extra as full while what is left is less than a grant someone went without', async () => {
    await meter({ rolloutBudgetMicros: 10_000_000 });
    await prisma.creditLot.create({ data: { slotKey: `gift:budget-test-${tag}`, subjectKey: `person:${people.other.id}`, periodKey: 'gift', fundingAccountId: 'funding-platform', personId: people.other.id, source: 'gift', amountMicros: BigInt(9_000_000), covers: ['computer'], startsAt: now, issuedAt: at(-0.05) } });
    const gifts = async () => (await sharedLimits(now)).find((row) => row.item === 'share_gifts');
    expect(await gifts()).toMatchObject({ percent: 90, reached: 75 });
    // A $2 pool shared by several people could not be made: $1 is left
    const category = await prisma.creditCategory.findFirstOrThrow();
    const program = await prisma.grantProgram.create({ data: { categoryId: category.id, kind: 'gift', label: 'budget-test', createdById: people.boss.id } });
    await prisma.grantRule.create({ data: { programId: program.id, version: 1, fundingAccountId: 'funding-platform', covers: ['computer'], benefitKind: 'add_credit', amount: BigInt(2_000_000), schedule: 'once', share: 'shared', recipientType: 'all', claimStartsAt: at(-1), createdById: people.boss.id } });
    await prisma.creditIssueSkip.create({ data: { personId: people.quiet.id, programId: program.id, monthKey: '2031-03', reason: 'over_budget' } });
    // A rule a later one will replace still gives until the replacement starts
    await prisma.grantRule.updateMany({ where: { programId: program.id }, data: { state: 'superseded', supersededAt: at(5) } });
    expect(await gifts()).toMatchObject({ percent: 100, reached: 100 });
    await prisma.grantRule.updateMany({ where: { programId: program.id }, data: { supersededAt: at(-0.5) } });
    expect(await gifts()).toMatchObject({ percent: 90, reached: 75 });
    await prisma.grantRule.updateMany({ where: { programId: program.id }, data: { state: 'current', supersededAt: null } });
    expect(await gifts()).toMatchObject({ percent: 100, reached: 100 });
    await look(now);
    expect(await homeTitles()).toEqual(['Gifts and extra: monthly limit reached']);
    expect((await openNotices(people.boss.id))[0].body).toContain('$9.00 of $10.00 given this month. Someone due credit cannot be given it until you raise it, or until 1 April.');
    // A grant whose claim period has ended is due to nobody, so what is left is not short for anyone
    await prisma.grantRule.updateMany({ where: { programId: program.id }, data: { claimEndsAt: at(-0.5) } });
    expect(await gifts()).toMatchObject({ percent: 90, reached: 75 });
    await look(at(0.01));
    expect(await homeTitles()).toEqual([]);
    await prisma.grantRule.updateMany({ where: { programId: program.id }, data: { claimEndsAt: at(5) } });
    expect(await gifts()).toMatchObject({ reached: 100 });
    // A program that now draws on a different account cannot exhaust the platform's budget.
    const account = await prisma.fundingAccount.create({ data: { kind: 'person', ownerKey: people.other.id, name: 'Other' } });
    try {
      await prisma.grantRule.updateMany({ where: { programId: program.id }, data: { fundingAccountId: account.id } });
      expect(await gifts()).toMatchObject({ percent: 90, reached: 75 });
    } finally {
      await prisma.grantRule.updateMany({ where: { programId: program.id }, data: { fundingAccountId: 'funding-platform' } });
      await prisma.fundingAccount.delete({ where: { id: account.id } });
    }
    // A raised budget leaves enough for it
    await meter({ rolloutBudgetMicros: 20_000_000 });
    expect(await gifts()).toMatchObject({ percent: 45, reached: 0 });
  });

  it('does not send a message about a month that has ended, even before the check has closed its warning', async () => {
    await settleShares([{ item: 'share_apps', used: 120_000_000, ceiling: 100_000_000, measure: 'usd', percent: 100, reached: 100 }], now);
    expect(await claimMessages(new Date('2031-04-01T00:05:00.000Z'))).toEqual([]);
    expect((await claimMessages(at(0.01))).length).toBeGreaterThan(0);
  });

  it('says computers money is used or set aside, since a step can be reached with nothing spent', async () => {
    await meter({ poolCeilingMicros: 2_000_000, reserveMicros: 1_200_000 });
    await look(now);
    expect(await homeTitles()).toContain('Computers: 50% of the monthly budget used or set aside');
    expect((await openNotices(people.boss.id)).map((notice) => notice.body).join(' ')).toContain('$1.20 of $2.00 used or set aside this month.');
  });

  it('keeps the other warnings working when the shared limits cannot be read', async () => {
    await meter({ rolloutBudgetMicros: 10_000_000 });
    await settleShares([{ item: 'share_apps', used: 80_000_000, ceiling: 100_000_000, measure: 'usd', percent: 80, reached: 75 }], now);
    const skips = jest.spyOn(prisma.creditIssueSkip, 'findMany').mockRejectedValue(new Error('no database'));
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await readBudgetState({ now, services: [] })).shares).toBeNull();
      await expect(look(at(0.01))).resolves.toBe(true);
      expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), { tags: { area: 'budget' } });
    } finally {
      skips.mockRestore();
      log.mockRestore();
    }
    expect(await openShares()).toHaveLength(1);
  });

  // ---------- From the fifth money read (25 Dec): each of these once said something false ----------

  it('stops saying "used up" as soon as a raise or a top-up leaves something, however little history there is', async () => {
    await meter({ poolCeilingMicros: 40_000_000 });
    await spend(40);
    await look(now);
    expect(await sayAll(now)).toEqual(['Computers: monthly budget used up.']);
    await meter({ poolCeilingMicros: 80_000_000 });
    await look(at(0.01));
    expect(await homeTitles()).toEqual([]);
    expect(await sayAll(at(0.01))).toEqual([]);
    expect(await openWarnings()).toEqual([]);
    // A service topped up from nothing is the same
    left = 0;
    await check(at(0.02));
    expect(await homeTitles()).toEqual(['Computer machines: used up']);
    // A balance is read again after most of an hour
    left = 60;
    await check(at(0.1));
    expect(await homeTitles()).toEqual([]);
  });

  it('ends "used up" when room comes back without a raise, and says it again when it is used up again', async () => {
    await meter({ poolCeilingMicros: 40_000_000, reserveMicros: 20_000_000 });
    await spend(20);
    await look(now);
    expect(await sayAll(now)).toEqual(['Computers: monthly budget used up.']);
    await meter({ poolCeilingMicros: 40_000_000, reserveMicros: 0 });
    await look(at(0.01));
    expect(await openShares()).toEqual(['share_computers:50']);
    expect(await homeTitles()).toEqual([]);
    expect(await sayAll(at(0.01))).toEqual([]);
    await spend(20);
    await look(at(0.02));
    expect(await sayAll(at(0.02))).toEqual(['Computers: monthly budget used up.']);
  });

  it('says "at least" when some of the month has no price', async () => {
    await meter({ poolCeilingMicros: 40_000_000 });
    await spend(21);
    await used('model_call', 'computer', 'universe-ai', null, at(-0.05));
    await look(now);
    const bodies = (await openNotices(people.boss.id)).map((notice) => notice.body);
    expect(bodies).toContain('At least $21.00 of $40.00 used or set aside this month. Tap to change the limit.');
  });

  it('shows on the Limits page the figures the warnings are read from', async () => {
    await meter({ poolCeilingMicros: 40_000_000, appUseCeilingMicros: 20_000_000 });
    await spend(14);
    await prisma.meterReservation.create({ data: { reservationKey: randomUUID(), personKey: `person:${people.other.id}`, personId: people.other.id, botId: 'brick-1', amountMicros: 18_000_000, state: 'held', expiresAt: at(0.01) } as never });
    await used('app_use', 'chat', 'app', 9_920_000, at(-0.05));
    const together = (await getLimitsOverview(now)).together;
    expect(together.filter((row) => row.key === 'apps' || row.key === 'computers').map((row) => sharedState(row).words)).toEqual(['49% used', '35% used']);
    await meter({ poolCeilingMicros: 14_000_000 });
    const full = (await getLimitsOverview(now)).together.find((row) => row.key === 'computers')!;
    expect(sharedState(full).words).toBe('100% used');
  });

  it('says chat only to someone who can be told there', async () => {
    const view = async (who: 'boss' | 'quiet') => {
      mockUser.current = { id: people[who].id, email: people[who].email };
      return (await (await GET(new NextRequest('https://orbit.example.test/api/admin/budget'))).json()).inChat;
    };
    expect(await view('boss')).toBe(true);
    // No chat address and no Brick of their own
    expect(await view('quiet')).toBe(false);
  });
});
