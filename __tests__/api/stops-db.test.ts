/**
 * The Status page's list of what stopped and what an admin's own Brick tells them, against a real database. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const mockUser: { current: { id: string; email?: string | null } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));
// Computer work is only there with a computer service; these stand in for one that is failing or not
const mockRoutes: { current: { route: string; failedPeople: number; paused: boolean }[] | null } = { current: null };
jest.mock('@/lib/computer-provider', () => {
  const real = jest.requireActual('@/lib/computer-provider');
  return { ...real, getComputerProvider: () => (mockRoutes.current ? {} : real.getComputerProvider()) };
});
jest.mock('@/lib/computer-fault-ops', () => {
  const real = jest.requireActual('@/lib/computer-fault-ops');
  return { ...real, giveBackOverview: (now?: Date) => (mockRoutes.current ? Promise.resolve({ routes: mockRoutes.current }) : real.giveBackOverview(now)) };
});

import { prisma } from '@/lib/db';
import { setAdapterForTests } from '@/lib/app-adapter';
import type { ReadyMadeAdapter } from '@/lib/app-adapter/types';
import { tellPerson, tellingState, tellingsToSay } from '@/lib/brick-tell';
import { clearInstantHold, heldInstantTools, holdInstantTool } from '@/lib/instant/held';
import { INSTANT_PRICE_VERSION, instantCallFeeMicros, instantListedPrices } from '@/lib/instant/values';
import { createBrick } from '@/lib/brick-create';
import { claimInstantRetry, getInstantPause, pauseInstant, resumeInstant, saveInstantLimits } from '@/lib/instant/state';
import { evaluatePause } from '@/lib/instant/executor';
import { readOverview, readStops, readWorking } from '@/lib/stops';
import { announceStops } from '@/lib/stops/announce';
import { noteStopped } from '@/lib/stops/noticed';
import { codeJobPauseNow, getCodeJobPause, pauseCodeJobs } from '@/lib/workbench/state';
import { GET as stopsGet, POST as stopsPost } from '@/app/api/admin/stops/route';
import { GET as tellingsGet, POST as tellingsPost } from '@/app/api/brick-tellings/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const TOKEN = `service-${tag}`;
const bossEmail = `boss-${tag}@example.test`;
const MINUTE = 60_000;
const later = (minutes: number) => new Date(Date.now() + minutes * MINUTE);

const request = (path: string, init: { method?: string; body?: unknown; token?: string } = {}) =>
  new NextRequest(`http://localhost${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });

let boss = '';
let brick = '';
let people: string[] = [];
const envBefore = { service: process.env.BOT_SERVICE_TOKEN, admins: process.env.SUPER_ADMINS };

const clean = async () => {
  await prisma.appSetting.deleteMany({ where: { key: { in: ['instant-limits', 'instant-state', 'code-job-state', 'stops-told', 'apps-pause', 'computer-pause', 'computer-wind-down', 'instant-held-tools', 'status-checked-at'] } } });
  mockRoutes.current = null;
  await prisma.instantRun.deleteMany({ where: { personId: boss } });
  await prisma.brickTelling.deleteMany({});
  await prisma.stopSeen.deleteMany({});
};
const success = (finishedAt = new Date()) => prisma.instantRun.create({ data: {
  runKey: randomUUID(), botId: brick, personId: boss, toolSlug: 'EXA_SEARCH', toolkit: 'exa', argsHash: 'x', priceVersion: INSTANT_PRICE_VERSION,
  topMicros: 7_600, holdMicros: 7_600, providerUserId: boss, state: 'succeeded', sentAt: finishedAt, finishedAt,
} });
const action = async (key: string, name: string, ar = false) =>
  (await stopsPost(request(ar ? '/api/admin/stops?lang=ar-SA' : '/api/admin/stops', { method: 'POST', body: { key, action: name } }))).json();
const tellings = () => prisma.brickTelling.findMany({ where: { userId: boss }, orderBy: [{ createdAt: 'asc' }, { key: 'asc' }] });

run('what stopped, and what an admin’s Brick tells them', () => {
  let quiet: jest.SpyInstance[] = [];
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = TOKEN;
    process.env.SUPER_ADMINS = bossEmail;
    boss = (await prisma.user.create({ data: { uuid: `boss-${tag}`, email: bossEmail, name: 'Boss', matrixChatId: `@boss-${tag}:example.test` } })).id;
    brick = (await createBrick({ ownerId: boss, name: 'Scout' })).id;
    people = await Promise.all(['a', 'b'].map(async (one) => (await prisma.user.create({ data: { uuid: `person-${one}-${tag}`, email: `person-${one}-${tag}@example.test`, name: one } })).id));
  });
  beforeEach(async () => {
    quiet = [jest.spyOn(console, 'error').mockImplementation(() => undefined), jest.spyOn(console, 'warn').mockImplementation(() => undefined)];
    await clean();
    await saveInstantLimits({ pauseWindowMinutes: 30 }, 'admin');
    mockUser.current = { id: boss, email: bossEmail };
  });
  afterEach(() => quiet.forEach((spy) => spy.mockRestore()));
  afterAll(async () => {
    await clean();
    await prisma.user.deleteMany({ where: { id: { in: [boss, ...people] } } });
    if (envBefore.service === undefined) delete process.env.BOT_SERVICE_TOKEN; else process.env.BOT_SERVICE_TOKEN = envBefore.service;
    if (envBefore.admins === undefined) delete process.env.SUPER_ADMINS; else process.env.SUPER_ADMINS = envBefore.admins;
    await prisma.$disconnect();
  });

  it('says what broke, who it reaches, what fixes it and when it is next tried, with one link to the fix', async () => {
    await pauseInstant('provider_empty');
    await noteStopped('instant', people[0], later(1));
    await noteStopped('instant', people[1], later(1));
    await noteStopped('instant', people[0], later(5));
    const [stop] = await readStops();
    expect(stop).toMatchObject({ key: 'instant', title: 'Instant Apps are resting', people: 2, action: 'try-again', fix: 'Add credit at that service.', after: 'It tries again every 5 minutes and starts by itself.', link: { href: 'https://dashboard.composio.dev' } });
    expect(stop.retryAt).not.toBeNull();
  });

  it('a person’s Brick is told once when it stops, with the fix and Try again, and once when it is working again', async () => {
    await pauseInstant('provider_empty');
    await noteStopped('instant', people[0], later(1));
    await announceStops();
    await announceStops();
    let rows = await tellings();
    expect(rows).toHaveLength(1);
    expect(rows[0].text).toContain('out of credit');
    expect(rows[0].text).toContain(' 1 person noticed.');
    expect(rows[0].card).toMatchObject({ buttons: [{ href: 'https://dashboard.composio.dev' }, { label: 'Try again now', href: '#status' }] });

    // Lifted, but nothing has run yet: not called working, so an empty balance that stops it again says nothing new
    await resumeInstant(boss);
    await announceStops();
    await pauseInstant('provider_empty');
    await announceStops();
    expect(await tellings()).toHaveLength(1);

    await resumeInstant(boss);
    await announceStops(later(25 * 60));
    expect(await tellings()).toHaveLength(1);
    await success();
    await announceStops();
    rows = await tellings();
    expect(rows.map((row) => row.text).pop()).toBe('Instant Apps are working again.');
    // What was not said yet is no longer true, so it is not said
    expect(rows[0].failedWhy).toBe('stale');
  });

  it('uses the recipient’s Arabic preference and withdraws a queued recovery on a new stop', async () => {
    const preference = await prisma.userPreference.create({ data: { userId: boss, key: 'language', value: 'ar-SA' } });
    try {
      await pauseInstant('provider_empty');
      await announceStops();
      const [message] = await tellings();
      expect(message.text).toMatch(/[ا-ي]/);
      expect(message.text).not.toContain('out of credit');
      expect(message.card).toMatchObject({ buttons: [{ label: 'افتح صفحة الحساب' }, { label: 'حاول مجددًا الآن', href: '#status' }] });
      await resumeInstant(boss);
      await success();
      await announceStops();
      expect((await tellings()).some((row) => row.text === 'عادت التطبيقات الفورية للعمل.' && !row.failedWhy)).toBe(true);
      await pauseInstant('failure_rate');
      await announceStops();
      expect((await tellings()).find((row) => row.text === 'عادت التطبيقات الفورية للعمل.')?.failedWhy).toBe('stale');
    } finally {
      await prisma.userPreference.delete({ where: { id: preference.id } });
    }
  });

  it('the bot server reads them with the person’s chat and Bricks, and says which were said', async () => {
    expect((await tellingsGet(request('/api/brick-tellings'))).status).toBe(401);
    await tellPerson({ userId: boss, key: 'extra:1', text: 'You have extra usage.' });
    await tellPerson({ userId: boss, key: 'extra:1', text: 'Said twice is kept once.' });
    await tellPerson({ userId: boss, key: 'old', text: 'Too late.', expiresAt: new Date(Date.now() - MINUTE) });
    const listed = (await (await tellingsGet(request('/api/brick-tellings', { token: TOKEN }))).json()).tellings;
    expect(listed).toEqual([{ id: expect.any(String), matrixUserId: `@boss-${tag}:example.test`, botIds: [brick], text: 'You have extra usage.', card: null }]);
    expect(await tellingState(boss, 'extra:1')).toBe('waiting');
    expect(await tellingState(boss, 'old')).toBe('could-not');
    expect((await tellingsPost(request('/api/brick-tellings', { method: 'POST', token: TOKEN, body: { id: listed[0].id, outcome: 'said' } }))).status).toBe(200);
    expect(await tellingState(boss, 'extra:1')).toBe('said');
    expect((await (await tellingsGet(request('/api/brick-tellings', { token: TOKEN }))).json()).tellings).toEqual([]);
  });

  it('asking the Brick to explain puts the same words in the admin’s chat', async () => {
    await pauseInstant('failure_rate');
    const answer = await (await stopsPost(request('/api/admin/stops', { method: 'POST', body: { key: 'instant', action: 'explain' } }))).json();
    expect(answer.said).toBe('Your Brick is telling you in your chat.');
    expect((await tellings())[0].text).toContain('Instant Apps are resting.');
  });

  it('an empty balance is tried again after 5 minutes, and stays on the page, with when it began, until a run works', async () => {
    await pauseInstant('provider_empty');
    const began = (await getInstantPause()).at;
    expect((await readStops(later(4)))[0]).toMatchObject({ title: 'Instant Apps are resting', action: 'try-again' });
    await success(later(-1));
    const [tried] = await readStops(later(6));
    expect(tried).toMatchObject({ title: 'Instant Apps are being tried again', since: began });
    // Still empty: the run that tried it stops it again, and it is the same stop
    await pauseInstant('provider_empty');
    expect((await readStops())[0]).toMatchObject({ title: 'Instant Apps are resting', since: began });
    await resumeInstant(boss);
    expect(await readStops(later(25 * 60))).toMatchObject([{ since: began, action: null }]);
    await success();
    expect(await readStops()).toEqual([]);
  });

  it('a stop that changes its reason is told again, and what was not yet said of the old one is dropped', async () => {
    await pauseInstant('provider_empty');
    await announceStops();
    await resumeInstant(boss);
    await pauseInstant('price_drift');
    await announceStops();
    await announceStops();
    const rows = await tellings();
    expect(rows.map((row) => row.failedWhy)).toEqual(['stale', null]);
    expect(rows[1].text).toContain('prices went above');
  });

  it('Start again on a stop made by hand reads the prices first, and retains the stop when one does not check out', async () => {
    let higher = true;
    setAdapterForTests({ instant: { tool: async (tool: string) => ({ instantSupported: true, priceWords: higher ? '$999 per call' : instantListedPrices().find((row) => row.tool === tool)!.listed }) } } as unknown as ReadyMadeAdapter);
    const start = async () => (await (await stopsPost(request('/api/admin/stops', { method: 'POST', body: { key: 'instant', action: 'start-again' } }))).json()) as { said: string };
    try {
      await pauseInstant('manual');
      expect((await start()).said).toBe('A price does not check out, so it stays stopped until it does.');
      expect(await getInstantPause()).toMatchObject({ paused: true, reason: 'manual' });
      higher = false;
      expect((await start()).said).toBe('Started again.');
      expect((await getInstantPause()).paused).toBe(false);
    } finally {
      setAdapterForTests(undefined);
    }
  });

  it('Try again now starts what stopped itself, and leaves what a person stopped', async () => {
    await pauseInstant('provider_empty');
    const answer = await (await stopsPost(request('/api/admin/stops', { method: 'POST', body: { key: 'instant', action: 'try-again' } }))).json();
    expect((await getInstantPause()).paused).toBe(false);
    // Tried, but nothing has run yet: not called working
    expect(answer.stops).toMatchObject([{ key: 'instant', title: 'Instant Apps are being tried again', action: null }]);
    await pauseInstant('manual');
    const held = await (await stopsPost(request('/api/admin/stops', { method: 'POST', body: { key: 'instant', action: 'try-again' } }))).json();
    expect(held.stops).toMatchObject([{ key: 'instant', action: 'start-again' }]);
    mockUser.current = null;
    expect((await stopsGet(request('/api/admin/stops'))).status).toBe(403);
  });

  it('code jobs that stopped themselves try again by themselves, waiting twice as long the next time, and one stopped by hand waits', async () => {
    await pauseCodeJobs('provider_ran_tools');
    expect((await codeJobPauseNow(later(29))).paused).toBe(true);
    expect((await codeJobPauseNow(later(31))).paused).toBe(false);
    await pauseCodeJobs('provider_ran_tools');
    expect((await codeJobPauseNow(later(59))).paused).toBe(true);
    expect((await codeJobPauseNow(later(61))).paused).toBe(false);
    const manual = await pauseCodeJobs('manual');
    expect((await codeJobPauseNow(later(100_000))).paused).toBe(true);
    await action('code-jobs', 'try-again');
    expect(await getCodeJobPause()).toEqual(manual);
    await action('code-jobs', 'start-again');
    expect((await getCodeJobPause()).paused).toBe(false);
  });

  it('a super admin can ask a code job stop to be tried now, and an action for another kind of stop does nothing', async () => {
    const first = await pauseCodeJobs('provider_ran_tools');
    expect(await readStops()).toMatchObject([{ key: 'code-jobs', action: 'try-again', retryAt: expect.any(String) }]);
    await action('code-jobs', 'start-again');
    expect(await getCodeJobPause()).toMatchObject({ paused: true, reason: first.reason, at: first.at });
    await action('code-jobs', 'try-again');
    expect((await getCodeJobPause()).paused).toBe(false);
  });

  it('computer work at its failure limit is announced once and requires a later answer from Universe AI', async () => {
    const failing = [{ route: 'chat', failedPeople: 3, paused: true }];
    for (let turn = 0; turn < 3; turn += 1) {
      mockRoutes.current = failing;
      await announceStops(later(turn * 10));
      mockRoutes.current = [];
      await announceStops(later(turn * 10 + 5));
    }
    expect((await tellings()).map((row) => row.text)).toHaveLength(1);
    await announceStops(later(25 + 24 * 60 - 1));
    expect(await tellings()).toHaveLength(1);
    await announceStops(later(25 + 24 * 60 + 1));
    expect(await tellings()).toHaveLength(1);
    const job = await prisma.computerJob.create({ data: { botId: brick, personId: boss, title: 'Example' } });
    try {
      const answer = (source: string, at: Date) => prisma.computerJobFault.create({ data: {
        jobId: job.id, kind: 'answered', source, at, reason: 'relay_reached', callId: randomUUID(),
      } });
      await answer('universe-ai', later(-5));
      await answer('own-key', later(26));
      await announceStops(later(28));
      expect(await tellings()).toHaveLength(1);
      await answer('universe-ai', later(29));
      // The call reached the relay, which says nothing about how it went: not yet
      await announceStops(later(30));
      expect(await tellings()).toHaveLength(1);
      await prisma.computerJob.update({ where: { id: job.id }, data: { status: 'done', endedAt: later(30) } });
      await announceStops(later(31));
      expect((await tellings()).map((row) => row.text).pop()).toBe('Computer work is going again.');
    } finally {
      await prisma.computerJob.delete({ where: { id: job.id } });
    }
  });

  it('counts a run that went out and did not work, without calling it working', async () => {
    setAdapterForTests({ instant: { tool: async () => null } } as unknown as ReadyMadeAdapter);
    await prisma.instantRun.deleteMany({});
    try {
      const row = async () => (await readWorking([])).find((one) => one.key === 'instant');
      expect(await row()).toMatchObject({ detail: 'No runs in the last 24 hours', proven: false });
      const run = { runKey: `run-${tag}`, botId: brick, personId: boss, toolSlug: 'EXA_SEARCH', toolkit: 'exa', argsHash: 'x', priceVersion: INSTANT_PRICE_VERSION, topMicros: 7_600, holdMicros: 7_600, providerUserId: `u-${tag}` };
      await prisma.instantRun.create({ data: { ...run, state: 'failed', sentAt: new Date(), finishedAt: new Date() } });
      expect(await row()).toMatchObject({ detail: '1 run in the last 24 hours', proven: false });
      await prisma.instantRun.create({ data: { ...run, runKey: `run2-${tag}`, state: 'succeeded', sentAt: new Date(), finishedAt: new Date() } });
      expect(await row()).toMatchObject({ detail: '2 runs in the last 24 hours', proven: true });
    } finally {
      await prisma.instantRun.deleteMany({});
      setAdapterForTests(undefined);
    }
  });

  it('calls nothing working that it does not check', async () => {
    const keys = (await readWorking(await readStops())).map((row) => row.key);
    expect(keys).not.toContain('ai');
    expect(keys).not.toContain('apps');
  });

  it('names a check that could not be read, and when every check last answered', async () => {
    const before = later(-10);
    expect(await readOverview(before)).toMatchObject({ missing: [], lastFullAt: before.toISOString() });
    mockRoutes.current = null;
    const broken = jest.spyOn(prisma.computerJob, 'count').mockRejectedValue(new Error('down'));
    await pauseInstant('provider_empty');
    await prisma.appSetting.upsert({ where: { key: 'computer-pause' }, create: { key: 'computer-pause', value: { paused: true, reason: 'manual', at: new Date().toISOString() } }, update: {} });
    const overview = await readOverview();
    broken.mockRestore();
    expect(overview).toMatchObject({ missing: ['Brick computers'], lastFullAt: before.toISOString() });
    // What was read is still shown
    expect(overview.stops.map((stop) => stop.key)).toContain('instant');
  });

  it('two asks at once tell a stop with no time of its own once', async () => {
    mockRoutes.current = [{ route: 'chat', failedPeople: 3, paused: true }];
    await Promise.all([announceStops(), announceStops(later(1))]);
    expect(await tellings()).toHaveLength(1);
  });

  it.each(['price_over_top', 'price_drift'])('a %s fault stops all of Instant until every available price checks out, asked for or by itself', async (why) => {
    let higher = true;
    const tool = jest.fn(async (slug: string) => ({ instantSupported: true, priceWords: higher ? '$999 per call' : instantListedPrices().find((row) => row.tool === slug)!.listed }));
    setAdapterForTests({ instant: { tool } } as unknown as ReadyMadeAdapter);
    try {
      await pauseInstant(why);
      const overview = await readOverview();
      expect(overview.stops).toMatchObject([{ key: 'instant', why, action: 'try-again', retryAt: expect.any(String) }]);
      expect(overview.working.map((one) => one.key)).not.toContain('instant');
      await action('instant', 'start-again');
      expect(tool).not.toHaveBeenCalled();
      expect((await action('instant', 'try-again')).stops).toMatchObject([{ key: 'instant', why }]);
      expect(tool).toHaveBeenCalledTimes(instantListedPrices().length);
      higher = false;
      expect(await readStops(later(31))).toEqual([]);
      expect(tool).toHaveBeenCalledTimes(instantListedPrices().length * 2);
      expect((await getInstantPause()).paused).toBe(false);
    } finally {
      setAdapterForTests(undefined);
    }
  });

  it('a run before the restart does not prove a restarted service works', async () => {
    setAdapterForTests({ instant: { tool: async () => null } } as unknown as ReadyMadeAdapter);
    try {
      await success(later(-2));
      await pauseInstant('failure_rate');
      const after = await action('instant', 'try-again');
      expect(after.working).toContainEqual(expect.objectContaining({ key: 'instant', proven: false }));
      await success();
      expect(await readWorking([])).toContainEqual(expect.objectContaining({ key: 'instant', proven: true }));
    } finally {
      setAdapterForTests(undefined);
    }
  });

  it('returns Arabic checks, explanations, buttons and action responses in Arabic', async () => {
    mockRoutes.current = [];
    await pauseInstant('provider_empty');
    const overview = await (await stopsGet(request('/api/admin/stops?lang=ar-SA'))).json();
    expect(overview.checked).toEqual(expect.arrayContaining(['التطبيقات الفورية', 'أجهزة Brick']));
    expect(overview.stops).toMatchObject([{ title: 'التطبيقات الفورية متوقفة مؤقتًا', fix: 'أضف رصيدًا لدى تلك الخدمة.', link: { label: 'افتح صفحة الحساب لدى الخدمة' } }]);
    expect(overview.working).toContainEqual(expect.objectContaining({ name: 'أجهزة Brick', detail: expect.stringMatching(/[ا-ي]/) }));
    expect((await action('instant', 'explain', true)).said).toContain('سيشرح');
    const [telling] = await tellings();
    expect(telling.text).toContain('رصيد');
    expect(telling.card).toMatchObject({ buttons: [{ label: 'افتح صفحة الحساب' }, { label: 'حاول مجددًا الآن' }] });
    const after = await action('instant', 'try-again', true);
    expect(after.said).toContain('بدأ التشغيل');
    expect(after.stops).toMatchObject([{ title: 'بانتظار تجربة التطبيقات الفورية من جديد' }]);
  });

  it('forbids unauthenticated and ordinary users from reading or restarting and refuses a pause command', async () => {
    const stop = await pauseInstant('failure_rate');
    const post = (name: string) => stopsPost(request('/api/admin/stops', { method: 'POST', body: { key: 'instant', action: name } }));
    expect((await post('pause')).status).toBe(400);
    for (const user of [null, { id: people[0], email: 'person@example.test' }]) {
      mockUser.current = user;
      expect((await stopsGet(request('/api/admin/stops'))).status).toBe(403);
      expect((await post('try-again')).status).toBe(403);
    }
    expect(await getInstantPause()).toMatchObject(stop);
  });

  it('only Start again lifts old Apps and computer stops', async () => {
    for (const key of ['apps-pause', 'computer-pause']) {
      await prisma.appSetting.create({ data: { key, value: { paused: true, reason: 'manual', at: new Date().toISOString() } } });
    }
    for (const key of ['apps', 'computers']) {
      expect((await action(key, 'try-again')).stops).toContainEqual(expect.objectContaining({ key, action: 'start-again' }));
      expect((await action(key, 'start-again')).stops.map((row: { key: string }) => row.key)).not.toContain(key);
    }
  });

  const overran = (toolSlug: string, sentAt = new Date(), at = sentAt, charged = 900_000_000) =>
    prisma.$transaction((tx) => holdInstantTool(tx, { toolSlug, topMicros: 8_600, priceVersion: INSTANT_PRICE_VERSION, units: 1, sentAt }, charged, at));
  const resting = async (at = new Date()) => Object.keys(await heldInstantTools(at, priceList.adapter));
  const priceList = {
    higher: false,
    adapter: { instant: { tool: async (tool: string) => ({ instantSupported: true, priceWords: priceList.higher ? '$999 per call' : instantListedPrices().find((row) => row.tool === tool)!.listed }) } } as unknown as ReadyMadeAdapter,
  };
  const DAY = 24 * 60;
  beforeEach(() => {
    priceList.higher = false;
  });

  it('only the action that cost too much rests, and it says what happens next', async () => {
    expect(await overran('TAVILY_SEARCH')).toBe(false);
    expect((await getInstantPause()).paused).toBe(false);
    await noteStopped('instant-price', people[0]);
    const [stop] = await readStops();
    expect(stop).toMatchObject({
      key: 'instant-price',
      title: 'Tavily search is resting',
      cause: 'It cost more than expected, so Universe stopped it. All other Apps still work.',
      who: '1 person. Their Brick uses something else for now.',
      fix: 'Nothing for you to do. Universe checks the price by itself.',
      after: 'It tries again tomorrow. Still too much? Then after 7 days, then 30.',
      retryAt: null,
      action: null,
    });
    expect(stop.tomorrowAt).toBeDefined();
  });

  it('it is offered again after a day with a clean price read, then waits a week, then 30 days, until a run stays within its price', async () => {
    const start = new Date();
    await overran('TAVILY_SEARCH', start);
    expect(await resting(later(DAY - 1))).toEqual(['TAVILY_SEARCH']);
    expect(await resting(later(DAY + 1))).toEqual([]);
    // It costs too much again: a week
    await overran('TAVILY_SEARCH', later(DAY + 2));
    expect((await readStops(later(DAY + 3)))[0].after).toBe('It tries again after 7 days. Still too much? Then after 30.');
    // One that went out before that wait began is the same fault
    await overran('TAVILY_SEARCH', later(DAY + 1), later(DAY + 4));
    expect(await resting(later(8 * DAY))).toEqual(['TAVILY_SEARCH']);
    expect(await resting(later(8 * DAY + 3))).toEqual([]);
    await overran('TAVILY_SEARCH', later(8 * DAY + 4));
    expect((await readStops(later(8 * DAY + 5)))[0].after).toBe('It tries again after 30 days.');
    expect(await resting(later(38 * DAY))).toEqual(['TAVILY_SEARCH']);
    expect(await resting(later(38 * DAY + 5))).toEqual([]);
    // A run within its price, sent after the wait began, starts the count over
    await prisma.$transaction((tx) => clearInstantHold(tx, { toolSlug: 'TAVILY_SEARCH', sentAt: later(38 * DAY + 6) }));
    await overran('TAVILY_SEARCH', later(39 * DAY));
    expect((await readStops(later(39 * DAY + 1)))[0].after).toBe('It tries again tomorrow. Still too much? Then after 7 days, then 30.');
  });

  it('the price is read before it is offered again: a rise keeps it resting and rests every action', async () => {
    await overran('TAVILY_SEARCH');
    priceList.higher = true;
    expect(await resting(later(DAY + 1))).toEqual(['TAVILY_SEARCH']);
    expect(await getInstantPause()).toMatchObject({ paused: true, reason: 'price_drift' });
  });

  it('a second action costing too much says to rest every one, and none is then called working', async () => {
    await overran('TAVILY_SEARCH');
    expect(await overran('EXA_SEARCH')).toBe(true);
    await pauseInstant('price_over_top');
    const stops = await readStops();
    expect(stops.map((stop) => stop.key)).toEqual(['instant', 'instant-price']);
    expect(stops[0].cause).toBe('A second App action cost more than expected.');
    expect(stops[1]).toMatchObject({ title: 'Exa search and Tavily search are resting', cause: 'They cost more than expected, so Universe stopped them.' });
    expect(stops[1].who).toBeUndefined();
  });

  it('a charge our price covers holds nothing', async () => {
    expect(await overran('TAVILY_SEARCH', new Date(), new Date(), 1)).toBe(false);
    expect(await heldInstantTools()).toEqual({});
  });

  it('a resting page reader is compared page for page, and the latest try says what it costs', async () => {
    const hold = (pages: number, charged: number, at = new Date(), priceVersion = INSTANT_PRICE_VERSION, units: number | null = pages) =>
      prisma.$transaction((tx) => holdInstantTool(tx, { toolSlug: 'EXA_GET_CONTENTS_ACTION', topMicros: pages * 1_000 + instantCallFeeMicros(), priceVersion, units, sentAt: at }, charged, at));
    const tenPages = 10_000 + instantCallFeeMicros();
    // Ten pages within today's price for ten pages: not held, though far above the price of one
    await hold(10, tenPages);
    expect(await heldInstantTools()).toEqual({});
    await hold(10, tenPages + 1);
    expect(Object.keys(await heldInstantTools())).toEqual(['EXA_GET_CONTENTS_ACTION']);
    await prisma.appSetting.deleteMany({ where: { key: 'instant-held-tools' } });
    await hold(1, 43_000, later(-30 * 24 * 60));
    await hold(1, 8_601);
    expect((await heldInstantTools()).EXA_GET_CONTENTS_ACTION).toMatchObject({ chargedMicros: 8_601, units: 1 });
    await prisma.appSetting.deleteMany({ where: { key: 'instant-held-tools' } });
    // A run sent before the table was changed still holds when today's price for its pages does not cover it
    await hold(1, 43_000, new Date(), 'an-older-table');
    expect(Object.keys(await heldInstantTools())).toEqual(['EXA_GET_CONTENTS_ACTION']);
    await prisma.appSetting.deleteMany({ where: { key: 'instant-held-tools' } });
    // One saved before units were kept, under another table: its pages are not guessed
    await hold(1, 43_000, new Date(), 'an-older-table', null);
    expect(await heldInstantTools()).toEqual({});
  });

  it('a resting action is announced once, and said to be offered again only after its price checked out', async () => {
    await overran('TAVILY_SEARCH');
    await announceStops();
    await announceStops();
    expect((await tellings()).map((row) => row.text)).toEqual([expect.stringContaining('Tavily search is resting.')]);
    await prisma.$transaction((tx) => clearInstantHold(tx, { toolSlug: 'TAVILY_SEARCH', sentAt: later(1) }));
    await announceStops();
    expect((await tellings()).map((row) => row.text).pop()).toBe('The App action that was resting is offered again.');
  });

  it('a rest begins when it is saved, so a run that went out before that never ends it', async () => {
    // The sweep's own time is from when it began: minutes before the rest is written
    await overran('TAVILY_SEARCH', later(-10), later(-5));
    await prisma.$transaction((tx) => clearInstantHold(tx, { toolSlug: 'TAVILY_SEARCH', sentAt: later(-1) }));
    expect(await resting()).toEqual(['TAVILY_SEARCH']);
  });

  it('an old look never ends a newer, longer rest', async () => {
    await overran('TAVILY_SEARCH');
    const real = prisma.appSetting.findUnique.bind(prisma.appSetting);
    let renewed = false;
    // Between this look reading the rest and claiming it (it reads the limits there), another run costs too much: a week's wait begins
    const slow = jest.spyOn(prisma.appSetting, 'findUnique').mockImplementation(((args: Parameters<typeof real>[0]) => {
      if (args.where.key !== 'instant-limits' || renewed) return real(args);
      renewed = true;
      return overran('TAVILY_SEARCH', later(DAY + 2)).then(() => real(args));
    }) as unknown as typeof prisma.appSetting.findUnique);
    try {
      await resting(later(DAY + 1));
    } finally {
      slow.mockRestore();
    }
    expect(renewed).toBe(true);
    expect(await resting(later(DAY + 3))).toEqual(['TAVILY_SEARCH']);
  });

  it.each([['manual'], ['failure_rate']])('only a stop that comes back by itself has a next try (%s)', async (reason) => {
    await pauseInstant(reason);
    const { GET } = await import('@/app/api/admin/instant/route');
    const answer = await (await GET(request('/api/admin/instant'))).json();
    expect(answer.pause.retryAt === null).toBe(reason === 'manual');
  });

  it('an empty reason for not saying a notice is kept as refused', async () => {
    await tellPerson({ userId: boss, key: 'empty-why', text: 'Hello.' });
    const [row] = await tellings();
    await tellingsPost(request('/api/brick-tellings', { method: 'POST', token: TOKEN, body: { id: row.id, outcome: 'undeliverable', why: '' } }));
    expect(await tellingState(boss, 'empty-why')).toBe('could-not');
    expect((await tellings())[0].failedWhy).toBe('refused');
  });

  it.each([['not yet said', false], ['already said', true]])('the same rest again is told once: %s', async (_name, said) => {
    const waiting = async () => (await tellings()).filter((row) => !row.saidAt && !row.failedWhy).map((row) => row.text);
    await overran('TAVILY_SEARCH');
    await announceStops();
    if (said) await prisma.brickTelling.updateMany({ where: { userId: boss }, data: { saidAt: new Date() } });
    // A second action rests, then proves itself: the stop is the first one again
    await overran('EXA_SEARCH');
    await announceStops();
    await prisma.$transaction((tx) => clearInstantHold(tx, { toolSlug: 'EXA_SEARCH', sentAt: later(1) }));
    await announceStops();
    expect(await waiting()).toEqual(said ? [] : [expect.stringContaining('Tavily search is resting.')]);
  });

  it('a failure stop’s card counts the runs that caused it', async () => {
    await saveInstantLimits({ pauseFailureRateBps: 5_000, pauseMinRuns: 2 }, 'admin');
    const ran = (state: 'succeeded' | 'failed', finishedAt: Date, detail?: { old: true }) => prisma.instantRun.create({ data: {
      runKey: randomUUID(), botId: brick, personId: boss, toolSlug: 'EXA_SEARCH', toolkit: 'exa', argsHash: 'x', priceVersion: INSTANT_PRICE_VERSION,
      topMicros: 7_600, holdMicros: 7_600, providerUserId: boss, state, sentAt: finishedAt, finishedAt, detail,
    } });
    // Failed before the last restart: looked at already
    await ran('failed', later(-5));
    await pauseInstant('provider_empty');
    await resumeInstant(boss);
    await ran('succeeded', new Date());
    await ran('failed', new Date());
    await ran('failed', new Date());
    // Closed for its age: not one of today's runs
    await ran('failed', new Date(), { old: true });
    expect(await evaluatePause(later(1))).toBe(true);
    const cause = '2 of 3 runs failed, most of them Exa. Universe stopped sending work.';
    expect((await readStops())[0].cause).toBe(cause);
    // A try that does not lift it keeps the counts
    await claimInstantRetry(await getInstantPause(), new Date(), 30);
    expect((await readStops())[0].cause).toBe(cause);
  });

  it('a stop that cannot be read is named as missing, and its card stays', async () => {
    const before = later(-10);
    await readOverview(before);
    const real = prisma.appSetting.findUnique.bind(prisma.appSetting);
    const broken = jest.spyOn(prisma.appSetting, 'findUnique').mockImplementation(((args: Parameters<typeof real>[0]) =>
      args.where.key === 'instant-state' ? Promise.reject(new Error('down')) : real(args)) as unknown as typeof prisma.appSetting.findUnique);
    let overview;
    try {
      overview = await readOverview();
    } finally {
      broken.mockRestore();
    }
    expect(overview).toMatchObject({ missing: ['Instant Apps'], lastFullAt: before.toISOString() });
    expect(overview.stops).toMatchObject([{ key: 'instant', why: 'unreadable' }]);
  });

  it('withdraws what was not said when only the check had failed, and claims no recovery', async () => {
    const real = prisma.appSetting.findUnique.bind(prisma.appSetting);
    const broken = jest.spyOn(prisma.appSetting, 'findUnique').mockImplementation(((args: Parameters<typeof real>[0]) =>
      args.where.key === 'apps-pause' ? Promise.reject(new Error('down')) : real(args)) as unknown as typeof prisma.appSetting.findUnique);
    await announceStops();
    broken.mockRestore();
    await announceStops();
    expect((await tellings()).map((row) => row.failedWhy)).toEqual(['stale']);
  });

  it('counts a person who meets a new stop within a minute of an older one', async () => {
    await noteStopped('computers', people[0], later(-0.5));
    await prisma.appSetting.create({ data: { key: 'computer-wind-down', value: { on: true, since: new Date().toISOString() } } });
    await noteStopped('computers', people[0], later(0.1));
    expect(await readStops()).toMatchObject([{ key: 'computers', people: 1 }]);
  });

  it('counts who met a stop from when it began, never people from earlier stops', async () => {
    await noteStopped('computers', people[0], later(-3 * 24 * 60));
    await noteStopped('computers', people[1], later(1));
    await prisma.appSetting.create({ data: { key: 'computer-wind-down', value: { on: true, since: new Date().toISOString() } } });
    expect(await readStops()).toMatchObject([{ key: 'computers', people: 1 }]);
    await prisma.appSetting.update({ where: { key: 'computer-wind-down' }, data: { value: { on: true } } });
    expect(await readStops()).toMatchObject([{ key: 'computers', people: 0 }]);
  });

  it('who met a stop goes with their account, and old notices are cleared', async () => {
    const person = await prisma.user.create({ data: { uuid: `gone-${tag}`, email: `gone-${tag}@example.test`, name: 'Gone' } });
    await noteStopped('instant', person.id);
    expect(await prisma.stopSeen.count()).toBe(1);
    await prisma.user.delete({ where: { id: person.id } });
    expect(await prisma.stopSeen.count()).toBe(0);
    await tellPerson({ userId: boss, key: 'long-ago', text: 'Old.' });
    await tellPerson({ userId: boss, key: 'long-waiting', text: 'Still to be said.' });
    await prisma.brickTelling.updateMany({ data: { createdAt: later(-91 * 24 * 60) } });
    await prisma.brickTelling.updateMany({ where: { key: 'long-ago' }, data: { saidAt: new Date() } });
    await tellingsToSay();
    expect((await tellings()).map((row) => row.key)).toEqual(['long-waiting']);
  });
  it('a telling with nobody to say it does not crowd out one that has somebody', async () => {
    await prisma.brickTelling.deleteMany({});
    const none = await prisma.user.create({ data: { uuid: `nobrick-${tag}`, email: `nobrick-${tag}@example.test`, name: 'None', matrixChatId: `@nobrick-${tag}:example.test` } });
    for (const key of ['one', 'two', 'three']) await tellPerson({ userId: none.id, key, text: 'Waits for a Brick.' });
    await prisma.brickTelling.updateMany({ data: { createdAt: later(-60) } });
    await tellPerson({ userId: boss, key: 'deliverable', text: 'Said.' });
    expect((await tellingsToSay(new Date(), 2)).map((one) => one.text)).toEqual(['Said.']);
    await prisma.user.delete({ where: { id: none.id } });
  });
});
