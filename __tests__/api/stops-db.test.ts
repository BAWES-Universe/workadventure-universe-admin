/**
 * The Status page's list of what stopped and what an admin's own Brick tells them, against a real database. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const mockUser: { current: { id: string; email?: string | null } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));

import { prisma } from '@/lib/db';
import { setAdapterForTests } from '@/lib/app-adapter';
import type { ReadyMadeAdapter } from '@/lib/app-adapter/types';
import { tellPerson, tellingState } from '@/lib/brick-tell';
import { instantListedPrices } from '@/lib/instant/values';
import { createBrick } from '@/lib/brick-create';
import { getInstantPause, pauseInstant, resumeInstant, saveInstantLimits } from '@/lib/instant/state';
import { readStops } from '@/lib/stops';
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
const envBefore = { service: process.env.BOT_SERVICE_TOKEN, admins: process.env.SUPER_ADMINS };

const clean = async () => {
  await prisma.appSetting.deleteMany({ where: { key: { in: ['instant-limits', 'instant-state', 'code-job-state', 'stops-told', 'apps-pause', 'computer-pause', 'computer-wind-down'] } } });
  await prisma.brickTelling.deleteMany({});
  await prisma.stopSeen.deleteMany({});
};
const tellings = () => prisma.brickTelling.findMany({ where: { userId: boss }, orderBy: [{ createdAt: 'asc' }, { key: 'asc' }] });

run('what stopped, and what an admin’s Brick tells them', () => {
  let quiet: jest.SpyInstance[] = [];
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = TOKEN;
    process.env.SUPER_ADMINS = bossEmail;
    boss = (await prisma.user.create({ data: { uuid: `boss-${tag}`, email: bossEmail, name: 'Boss', matrixChatId: `@boss-${tag}:example.test` } })).id;
    brick = (await createBrick({ ownerId: boss, name: 'Scout' })).id;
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
    await prisma.user.deleteMany({ where: { id: boss } });
    if (envBefore.service === undefined) delete process.env.BOT_SERVICE_TOKEN; else process.env.BOT_SERVICE_TOKEN = envBefore.service;
    if (envBefore.admins === undefined) delete process.env.SUPER_ADMINS; else process.env.SUPER_ADMINS = envBefore.admins;
    await prisma.$disconnect();
  });

  it('says what broke, who it reaches, what fixes it and when it is next tried, with one link to the fix', async () => {
    await pauseInstant('provider_empty');
    await noteStopped('instant', 'person-a', later(1));
    await noteStopped('instant', 'person-b', later(1));
    await noteStopped('instant', 'person-a', later(5));
    const [stop] = await readStops();
    expect(stop).toMatchObject({ key: 'instant', title: 'Instant Apps are resting', people: 2, action: 'try-again', fix: 'Add credit at that service.', after: 'It tries again every 5 minutes and starts by itself.', link: { href: 'https://dashboard.composio.dev' } });
    expect(stop.retryAt).not.toBeNull();
  });

  it('a person’s Brick is told once when it stops, with the fix and Try again, and once when it is working again', async () => {
    await pauseInstant('provider_empty');
    await noteStopped('instant', 'person-a', later(1));
    await announceStops();
    await announceStops();
    let rows = await tellings();
    expect(rows).toHaveLength(1);
    expect(rows[0].text).toContain('out of credit');
    expect(rows[0].text).toContain(' 1 person noticed.');
    expect(rows[0].card).toMatchObject({ buttons: [{ href: 'https://dashboard.composio.dev' }, { label: 'Try again now', href: '#status' }] });

    // Lifted, but nothing has run yet: not called working, so an empty balance that stops it again says nothing new
    await resumeInstant();
    await announceStops();
    await pauseInstant('provider_empty');
    await announceStops();
    expect(await tellings()).toHaveLength(1);

    await resumeInstant();
    await announceStops(later(25 * 60));
    rows = await tellings();
    expect(rows.map((row) => row.text).pop()).toBe('Instant Apps are working again.');
    // What was not said yet is no longer true, so it is not said
    expect(rows[0].failedWhy).toBe('stale');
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
    expect((await readStops(later(4)))[0].title).toBe('Instant Apps are resting');
    const [tried] = await readStops(later(6));
    expect(tried).toMatchObject({ title: 'Instant Apps are being tried again', since: began });
    // Still empty: the run that tried it stops it again, and it is the same stop
    await pauseInstant('provider_empty');
    expect((await readStops())[0]).toMatchObject({ title: 'Instant Apps are resting', since: began });
    // A quiet day after a try, it is no longer said
    await resumeInstant();
    expect(await readStops(later(25 * 60))).toEqual([]);
  });

  it('a stop that changes its reason is told again, and what was not yet said of the old one is dropped', async () => {
    await pauseInstant('provider_empty');
    await announceStops();
    await pauseInstant('price_drift');
    await announceStops();
    await announceStops();
    const rows = await tellings();
    expect(rows.map((row) => row.failedWhy)).toEqual(['stale', null]);
    expect(rows[1].text).toContain('prices went above');
  });

  it('Start again on a stop made by hand reads the prices first, and stays stopped as a price stop when one does not check out', async () => {
    let higher = true;
    setAdapterForTests({ instant: { tool: async (tool: string) => ({ instantSupported: true, priceWords: higher ? '$999 per call' : instantListedPrices().find((row) => row.tool === tool)!.listed }) } } as unknown as ReadyMadeAdapter);
    const start = async () => (await (await stopsPost(request('/api/admin/stops', { method: 'POST', body: { key: 'instant', action: 'start-again' } }))).json()) as { said: string };
    try {
      await pauseInstant('manual');
      expect((await start()).said).toBe('A price does not check out, so it stays stopped until it does.');
      expect(await getInstantPause()).toMatchObject({ paused: true, reason: 'price_drift' });
      await resumeInstant();
      await pauseInstant('manual');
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

  it('code jobs that stopped themselves try again by themselves, waiting twice as long the next time', async () => {
    await pauseCodeJobs('provider_ran_tools');
    expect((await codeJobPauseNow(later(29))).paused).toBe(true);
    expect((await codeJobPauseNow(later(31))).paused).toBe(false);
    await pauseCodeJobs('provider_ran_tools');
    expect((await codeJobPauseNow(later(59))).paused).toBe(true);
    expect((await codeJobPauseNow(later(61))).paused).toBe(false);
    await pauseCodeJobs('manual');
    expect((await codeJobPauseNow(later(100_000))).paused).toBe(true);
    expect((await getCodeJobPause()).reason).toBe('manual');
  });
});
