/**
 * Every App the provider lists (lib/provider-apps), against a real database and a FAKE adapter: the cached list and its guard against a
 * short answer, the directory (search, groups, paging), asks, connecting with a key (nothing kept), a super admin's sign-in setup (no
 * secret anywhere), pricing and the spending stop for own-key Apps. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated
 * throwaway database. The real provider is never called.
 */
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import sample from '../fixtures/provider-apps-sample.json';
import details from '../fixtures/provider-app-details.json';

const mockUser: { current: { id: string; email?: string | null; isGuest?: boolean } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: (email: string | null) => email === 'boss@example.test' }));

const mockLinkTest = jest.fn();
jest.mock('@/lib/mcp/test-connection', () => ({ ...jest.requireActual('@/lib/mcp/test-connection'), testMcpConnection: (...args: unknown[]) => mockLinkTest(...args) }));
// The outbound guard as it is, unless a test sets its own answer
const mockOutbound: { check: ((url: string) => Promise<{ allowed: boolean }>) | null } = { check: null };
jest.mock('@/lib/mcp/outbound-guard', () => {
  const actual = jest.requireActual('@/lib/mcp/outbound-guard');
  return { ...actual, checkOutboundUrl: (url: string) => (mockOutbound.check ? mockOutbound.check(url) : actual.checkOutboundUrl(url)) };
});

import { prisma } from '@/lib/db';
import { AdapterError, setAdapterForTests, type ReadyMadeAdapter } from '@/lib/app-adapter';
import { readAppDetail } from '@/lib/app-adapter/composio';
import { saveReadyMadeApps, changeReadyMadeApps, forgetOverrides, keepOverridesForTests, readOverrides, setupNowIn } from '@/lib/app-adapter/settings';
import { directoryPage, connectableForPerson } from '@/lib/provider-apps/directory';
import { askedReport, askForSetup } from '@/lib/provider-apps/asks';
import { resolveApp } from '@/lib/provider-apps/resolve';
import { refreshProviderApps, SHRINK_BELIEVED_AFTER_MS, SHRINK_BELIEVED_READS } from '@/lib/provider-apps/refresh';
import { saveSetup } from '@/lib/provider-apps/setup';
import { forgetProviderRows, keepProviderRowsForTests, resolveOnApp } from '@/lib/provider-apps/resolve';
import { forgetNames, keepNamesForTests } from '@/lib/provider-apps/directory';
import { forgetDetails, detailTimesForTests, providerDetail } from '@/lib/provider-apps/detail';
import { readyMadeToOffer } from '@/lib/provider-apps/offers';
import { logoOf, logoResult, forgetLogos, keepLogosForTests, LOGO_MAX_BYTES } from '@/lib/provider-apps/logo';
import { recordAppAsk } from '@/lib/app-demand';
import { nameKeyOf } from '@/lib/provider-apps/values';
import { GET as directory } from '@/app/api/me/apps/directory/route';
import { GET as groups } from '@/app/api/me/apps/directory/groups/route';
import { POST as claimRoute } from '@/app/api/bots/[id]/apps/ready-asks/claim/route';
import { POST as releaseRoute } from '@/app/api/bots/[id]/apps/ready-asks/release/route';
import { POST as confirmRoute } from '@/app/api/bots/[id]/apps/ready-asks/confirm/route';
import { GET as detailRoute } from '@/app/api/me/apps/directory/[key]/route';
import { POST as askRoute } from '@/app/api/me/apps/directory/[key]/ask/route';
import { GET as myAsksRoute, POST as askByNameRoute } from '@/app/api/me/apps/asks/route';
import { GET as myAppsRoute, POST as addAppRoute } from '@/app/api/me/apps/route';
import { NOT_AN_MCP_SERVER } from '@/lib/mcp/test-connection';
import { isAllowedServerUrl } from '@/lib/mcp/outbound-guard';
import { GET as listReadyMade, POST as connectReadyMadeApp } from '@/app/api/me/apps/ready-made/route';
import { GET as adminAsks } from '@/app/api/admin/app-asks/route';
import { GET as setupInfoRoute, POST as setupRoute } from '@/app/api/admin/provider-apps/[key]/setup/route';
import { POST as refreshRoute, GET as refreshState } from '@/app/api/admin/provider-apps/refresh/route';
import { PUT as adminPut } from '@/app/api/admin/ready-made-apps/route';
import { POST as runApp } from '@/app/api/ready-made/use/route';
import { POST as linkApp } from '@/app/api/ready-made/link/route';
import { grantToBrick } from '@/lib/app-connections';
import { saveMeterSettings } from '@/lib/meter';
import { createBrick } from '@/lib/brick-create';
import { refreshAppActions } from '@/lib/app-actions/catalog';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const SERVICE_TOKEN = `service-${tag}`;
const SECRET = `sk-live-${tag}-do-not-keep`;
const CLIENT_SECRET = `client-secret-${tag}-do-not-keep`;
const request = (path: string, init: { method?: string; body?: unknown } = {}) =>
  new NextRequest(`http://localhost${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json' },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });
const serviceRequest = (path: string, body: unknown) =>
  new NextRequest(`http://localhost${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${SERVICE_TOKEN}` }, body: JSON.stringify(body) });

let sara = '';
let omar = '';
let boss = '';
let saraBrick = '';
const envBefore = { service: process.env.BOT_SERVICE_TOKEN, key: process.env.ENCRYPTION_KEY };
const keyOf = (item: unknown) => (item as { slug: string }).slug;
// What the provider sends, and what Orbit keeps of it (the provider's own App about itself is not one for people)
const everything = sample as unknown[];
const items = everything.filter((item) => keyOf(item) !== 'composio');

const fake = (list: unknown[] = everything) => {
  const adapter = {
    providerApps: jest.fn(async (): Promise<unknown[]> => list),
    providerAppDetail: jest.fn(async (toolkit: string) => (toolkit === 'serpapi' || toolkit === 'buffer' || toolkit === 'twitter' ? readAppDetail((details as unknown as Record<string, Record<string, unknown>>)[toolkit]) : null)),
    connectWithKey: jest.fn(async (_input: { person: string; toolkit: string; scheme: string; fields: Record<string, string> }) => ({ providerAccountId: `ca_${tag}`, active: true })),
    makeOAuthConfig: jest.fn(async (_input: { toolkit: string; clientId: string; clientSecret: string; extra?: Record<string, string> }) => ({ authConfigId: `ac_${tag}` })),
    authConfigIsOn: jest.fn(async (): Promise<boolean> => true),
    dropAuthConfig: jest.fn(async () => undefined),
    dropConnectedAccount: jest.fn(async (_providerAccountId: string) => undefined),
    startConnect: jest.fn(async () => ({ redirectUrl: 'https://connect.example/sign-in', providerAccountId: `ca_${tag}`, expiresAt: null })),
    connectionStatus: jest.fn(async (): Promise<'active' | 'pending' | 'failed'> => 'active'),
    appLink: jest.fn(async () => ({ url: `https://mcp.example/${tag}/mcp` })),
    callLink: jest.fn(async () => ({ status: 200, contentType: 'application/json', sessionId: null, body: '{}' })),
    use: jest.fn(async () => ({ ok: true, data: { fine: true }, error: null, providerCallId: 'log_1' })),
    // Hacker News (an App that needs no sign-in) lists two actions; any other App none
    actions: jest.fn(async (toolkit: string): Promise<{ slug: string; description: string | null; tags: string[]; version: string | null }[]> =>
      toolkit === 'hackernews' ? ['HACKERNEWS_GET_ITEM', 'HACKERNEWS_GET_USER'].map((slug) => ({ slug, description: null, tags: ['readOnlyHint'], version: null })) : []),
  } satisfies ReadyMadeAdapter;
  return adapter;
};

const forget = () => {
  forgetOverrides();
  forgetProviderRows();
  forgetNames();
  forgetDetails();
  forgetLogos();
};

run('every App the provider lists, in a real database', () => {
  // Settings shared with every other suite on this database: put back as they were once this one ends
  const SHARED_SETTINGS = ['meter', 'ready-made-apps'];
  let settingsBefore: { key: string; value: Prisma.InputJsonValue; updatedById: string | null }[] = [];
  beforeAll(async () => {
    settingsBefore = (await prisma.appSetting.findMany({ where: { key: { in: SHARED_SETTINGS } } })).map((row) => ({ key: row.key, value: row.value as Prisma.InputJsonValue, updatedById: row.updatedById }));
    process.env.BOT_SERVICE_TOKEN = SERVICE_TOKEN;
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
    const person = (name: string, email?: string) => prisma.user.create({ data: { uuid: `${name}-${tag}`, email: email ?? `${name}-${tag}@example.test`, name } });
    sara = (await person('sara')).id;
    omar = (await person('omar')).id;
    boss = (await person('boss', 'boss@example.test')).id;
    saraBrick = (await createBrick({ ownerId: sara, name: 'Brick' })).id;
  });
  beforeEach(async () => {
    forget();
    await prisma.providerApp.deleteMany({});
    await prisma.providerAppSync.deleteMany({});
    await saveMeterSettings({ appUseCeilingMicros: 1_000_000_000, appUseMemberCeilingMicros: 1_000_000_000 }, boss);
  });
  // Every console spy of a test is put back after it, whether its assertions passed or not
  const spied: jest.SpyInstance[] = [];
  const quiet = (levels: readonly ('log' | 'error' | 'warn' | 'info')[] = ['error']) => levels.map((level) => { const spy = jest.spyOn(console, level).mockImplementation(() => undefined); spied.push(spy); return spy; });
  afterEach(async () => {
    while (spied.length) spied.pop()!.mockRestore();
    setAdapterForTests(undefined);
    mockUser.current = null;
    await prisma.meterEvent.deleteMany({ where: { personId: { in: [sara, omar] } } });
    await prisma.appConnection.deleteMany({ where: { ownerId: { in: [sara, omar] } } });
    await prisma.appSetupAsk.deleteMany({ where: { personId: { in: [sara, omar] } } });
    await prisma.appSetupAudit.deleteMany({ where: { userId: boss } });
    await prisma.appAsk.deleteMany({ where: { name: { startsWith: `zz${tag}` } } });
    await prisma.appSetting.deleteMany({ where: { key: { in: ['ready-made-apps', 'composio-billing', 'composio-invoices'] } } });
    await prisma.appAction.deleteMany({ where: { toolkit: { in: ['stripe', 'twitter', 'serpapi', 'hackernews'] } } });
    await prisma.appActionCatalog.deleteMany({ where: { toolkit: { in: ['stripe', 'twitter', 'serpapi', 'hackernews'] } } });
  });
  afterAll(async () => {
    if (envBefore.service === undefined) delete process.env.BOT_SERVICE_TOKEN; else process.env.BOT_SERVICE_TOKEN = envBefore.service;
    if (envBefore.key === undefined) delete process.env.ENCRYPTION_KEY; else process.env.ENCRYPTION_KEY = envBefore.key;
    await prisma.providerApp.deleteMany({});
    await prisma.providerAppSync.deleteMany({});
    await prisma.appSetting.deleteMany({ where: { key: { in: SHARED_SETTINGS } } });
    // updatedById names a person of this suite, about to be removed: the value is what is put back
    for (const row of settingsBefore) await prisma.appSetting.create({ data: { key: row.key, value: row.value, updatedById: [sara, omar, boss].includes(row.updatedById ?? '') ? null : row.updatedById } });
    await prisma.user.deleteMany({ where: { id: { in: [sara, omar, boss] } } });
    await prisma.$disconnect();
  });

  const asSara = () => (mockUser.current = { id: sara, email: `sara-${tag}@example.test` });
  const asBoss = () => (mockUser.current = { id: boss, email: 'boss@example.test' });
  const load = async (adapter = fake()) => {
    setAdapterForTests(adapter);
    const outcome = await refreshProviderApps(true);
    forget();
    return { adapter, outcome };
  };
  const dir = async (query = '') => (await directory(request(`/api/me/apps/directory${query}`))).json();

  describe('the cached list', () => {
    it('keeps every App with how it connects, its groups and a cleaned name, and shows one for one name', async () => {
      const { outcome } = await load();
      expect(outcome).toMatchObject({ status: 'refreshed', count: items.length });
      const rows = await prisma.providerApp.findMany();
      expect(rows).toHaveLength(items.length);
      const by = (key: string) => rows.find((row) => row.key === key)!;
      expect(by('gmail')).toMatchObject({ name: 'Gmail', connect: 'signIn', groups: ['email-chat'], logoUrl: 'https://logos.composio.dev/api/gmail', missingSince: null, duplicateOf: null });
      expect(by('buffer')).toMatchObject({ connect: 'setup', groups: expect.arrayContaining(['social']) });
      expect(by('serpapi').connect).toBe('key');
      expect(by('hackernews').connect).toBe('none');
      // The provider's own App about itself is not one for people, and is not kept
      expect(rows.some((row) => row.key === 'composio')).toBe(false);
      expect(outcome).toMatchObject({ count: items.length });
      expect(by('_1password')).toMatchObject({ key: '_1password', connect: 'key' });
      expect(by('metricool_mcp').name).toBe('Metricool');
      expect(by('github_mcp').duplicateOf).toBe('github');
      expect(by('notion_mcp').duplicateOf).toBe('notion');
      expect(by('github_mcp').key).toBe('github_mcp');
      expect(by('gmail').actionsCount).toBeGreaterThan(0);
    });

    it('an adapter whose read fails leaves the list exactly as it was (a failing later page is the adapter’s own test: composio-apps)', async () => {
      await load();
      const before = await prisma.providerApp.findMany({ orderBy: { key: 'asc' } });
      const broken = fake();
      broken.providerApps.mockRejectedValue(new AdapterError('provider', 'Provider answered 500', 500));
      setAdapterForTests(broken);
      expect((await refreshProviderApps(true)).status).toBe('failed');
      expect(await prisma.providerApp.findMany({ orderBy: { key: 'asc' } })).toEqual(before);
      // And the next ordinary read waits (it does not ask the provider at every request)
      expect((await refreshProviderApps(false)).status).toBe('busy');
    });

    it('holds back a list much shorter than the one kept: nothing is deleted or marked, and it is logged', async () => {
      await load();
      const [log] = quiet();
      const { outcome } = await load(fake(items.slice(0, 10)));
      expect(outcome).toMatchObject({ status: 'held_back', count: 10, kept: items.length });
      expect(await prisma.providerApp.count()).toBe(items.length);
      expect(await prisma.providerApp.count({ where: { missingSince: { not: null } } })).toBe(0);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('kept as it was'));
      // An empty answer is held back too
      await prisma.providerAppSync.update({ where: { id: 'main' }, data: { retryAfter: null } });
      expect((await load(fake([]))).outcome.status).toBe('held_back');
      expect(await prisma.providerApp.count({ where: { missingSince: { not: null } } })).toBe(0);
    });

    it('saves nothing from a first read that lists no App, and reads again soon (never a day later)', async () => {
      const [log] = quiet();
      const { outcome } = await load(fake([]));
      expect(outcome.status).toBe('failed');
      expect(await prisma.providerApp.count()).toBe(0);
      const sync = await prisma.providerAppSync.findUniqueOrThrow({ where: { id: 'main' } });
      expect(sync.refreshedAt).toBeNull();
      expect(sync.claimedUntil).toBeNull();
      expect(sync.retryAfter!.getTime() - Date.now()).toBeLessThanOrEqual(5 * 60_000);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('read again soon'));
      // Once the wait is over, a real answer is saved
      await prisma.providerAppSync.update({ where: { id: 'main' }, data: { retryAfter: null } });
      expect((await load()).outcome).toMatchObject({ status: 'refreshed', count: items.length });
    });

    it('gives the claim back when something fails once the list is claimed, so the next refresh does not wait for it to run out', async () => {
      const [log] = quiet();
      const count = jest.spyOn(prisma.providerApp, 'count').mockRejectedValueOnce(new Error('the database went away'));
      try {
        expect((await load()).outcome.status).toBe('failed');
      } finally {
        count.mockRestore();
      }
      const sync = await prisma.providerAppSync.findUniqueOrThrow({ where: { id: 'main' } });
      expect(sync.claimedUntil).toBeNull();
      expect(sync.retryAfter).not.toBeNull();
      expect(log).toHaveBeenCalledWith('[ProviderApps] The refresh stopped:', 'the database went away');
      // Once the wait is over the next refresh goes ahead at once
      await prisma.providerAppSync.update({ where: { id: 'main' }, data: { retryAfter: null } });
      expect((await load()).outcome).toMatchObject({ status: 'refreshed', count: items.length });
    });

    it('believes a shorter list only after it was the answer on enough reads in a row over enough time, and still deletes nothing', async () => {
      await load();
      quiet();
      const short = items.slice(0, 10);
      await load(fake(short));
      await prisma.providerAppSync.update({ where: { id: 'main' }, data: { shrunkSince: new Date(Date.now() - SHRINK_BELIEVED_AFTER_MS - 1000), shrunkReads: SHRINK_BELIEVED_READS - 1, retryAfter: null } });
      const { outcome } = await load(fake(short));
      expect(outcome.status).toBe('refreshed');
      expect(await prisma.providerApp.count()).toBe(items.length);
      expect(await prisma.providerApp.count({ where: { missingSince: { not: null } } })).toBe(items.length - 10);
    });

    it('marks an App that is missing from a read as missing, keeps it listed and usable, and clears the mark when it is back', async () => {
      await load();
      const kept = items.filter((item) => keyOf(item) !== 'telegram');
      const { outcome } = await load(fake(kept));
      expect(outcome).toMatchObject({ status: 'refreshed', missing: 1 });
      const gone = await prisma.providerApp.findUniqueOrThrow({ where: { key: 'telegram' } });
      expect(gone.missingSince).not.toBeNull();
      asSara();
      expect((await dir('?q=telegram')).apps.map((app: { key: string }) => app.key)).toContain('telegram');
      await load();
      expect((await prisma.providerApp.findUniqueOrThrow({ where: { key: 'telegram' } })).missingSince).toBeNull();
    });

    it('lets one reader at a time in, and a reader whose claim ran out writes nothing', async () => {
      setAdapterForTests(fake());
      await prisma.providerAppSync.create({ data: { id: 'main', claimedUntil: new Date(Date.now() + 60_000) } });
      expect((await refreshProviderApps(true)).status).toBe('busy');
      expect(await prisma.providerApp.count()).toBe(0);
    });

    it('is off without the adapter, and a super admin can refresh now', async () => {
      setAdapterForTests(null);
      expect((await refreshProviderApps(true)).status).toBe('off');
      setAdapterForTests(fake());
      mockUser.current = { id: sara, email: `sara-${tag}@example.test` };
      expect((await refreshRoute(request('/api/admin/provider-apps/refresh', { method: 'POST' }))).status).toBe(403);
      asBoss();
      const done = await (await refreshRoute(request('/api/admin/provider-apps/refresh', { method: 'POST' }))).json();
      expect(done).toMatchObject({ outcome: { status: 'refreshed' }, count: items.length, total: items.length });
      expect(await (await refreshState(request('/api/admin/provider-apps/refresh'))).json()).toMatchObject({ total: items.length, heldBackCount: null });
    });

    it('reads the list first when an App is asked for before it was ever read, so a connected App does not stop until someone opens the directory', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      expect(await prisma.providerApp.count()).toBe(0);
      expect(await resolveOnApp('gmail')).toMatchObject({ key: 'gmail', connect: 'signIn' });
      expect(adapter.providerApps).toHaveBeenCalledTimes(1);
      // Read once: an App that is not on the list is just not there, and the provider is not asked again for it
      forget();
      expect(await resolveOnApp('not_an_app_zz')).toBeNull();
      expect(adapter.providerApps).toHaveBeenCalledTimes(1);
      // A provider that cannot be read leaves it not there, without an error
      await prisma.providerApp.deleteMany({});
      await prisma.providerAppSync.deleteMany({});
      forget();
      const down = fake();
      down.providerApps.mockRejectedValue(new AdapterError('provider', 'Provider answered 500', 500));
      setAdapterForTests(down);
      expect(await resolveOnApp('gmail')).toBeNull();
    });

    it('reads the provider once when two asks come at the same moment in one process', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      const [one, two] = await Promise.all([refreshProviderApps(true), refreshProviderApps(true)]);
      expect([one.status, two.status]).toEqual(['refreshed', 'refreshed']);
      expect(adapter.providerApps).toHaveBeenCalledTimes(1);
      expect(await prisma.providerApp.count()).toBe(items.length);
    });
  });

  describe('the directory', () => {
    beforeEach(async () => {
      await load();
      asSara();
    });

    it('lists every App a page at a time, the most connected first, with the provider’s order after', async () => {
      const first = await dir('?limit=5');
      expect(first.total).toBe(items.length - (await prisma.providerApp.count({ where: { duplicateOf: { not: null } } })));
      expect(first.apps).toHaveLength(5);
      expect(first.nextCursor).toBe('5');
      expect(first.apps[0]).toEqual({ key: 'gmail', name: 'Gmail', blurb: expect.any(String), groups: ['email-chat'], connect: 'signIn', logo: '/api/me/apps/logo/gmail', actions: expect.any(Number), connectionId: null, asked: false });
      const second = await dir(`?limit=5&cursor=${first.nextCursor}`);
      expect(second.apps.map((app: { key: string }) => app.key)).not.toEqual(expect.arrayContaining(first.apps.map((app: { key: string }) => app.key)));
      const seen = new Set<string>();
      let cursor: string | null = '0';
      while (cursor !== null) {
        const page: { apps: { key: string }[]; nextCursor: string | null } = await dir(`?limit=7&cursor=${cursor}`);
        for (const app of page.apps) {
          expect(seen.has(app.key)).toBe(false);
          seen.add(app.key);
        }
        cursor = page.nextCursor;
      }
      expect(seen.size).toBe(first.total);
      // Popularity: an App more people connected comes first
      await prisma.appConnection.create({ data: { ownerId: omar, connectedById: omar, name: 'Telegram', serverUrl: 'https://x.example/mcp', authType: 'none', source: 'ready_made', providerToolkit: 'telegram' } });
      expect((await dir('?limit=1')).apps[0].key).toBe('telegram');
    });

    it('searches the name first (starts with, then holds), then the description, and is not fooled by wildcards', async () => {
      const slack = await dir('?q=sla');
      expect(slack.apps[0].key).toBe('slack');
      const calendar = await dir('?q=calendar');
      expect(calendar.apps[0].key).toBe('googlecalendar');
      expect((await dir('?q=%25')).total).toBe(0);
      expect((await dir('?q=_')).total).toBe(0);
      expect((await dir(`?q=${encodeURIComponent("x'; drop table provider_apps; --")}`)).total).toBe(0);
      expect(await prisma.providerApp.count()).toBe(items.length);
      expect((await dir('?q=google%20calendar')).apps[0].key).toBe('googlecalendar');
      expect((await dir('?q=calendar%20google')).apps[0].key).toBe('googlecalendar');
    });

    it('forgives a typo, only when nothing else is found', async () => {
      expect((await dir('?q=gogle%20calender')).apps[0].key).toBe('googlecalendar');
      expect((await dir('?q=notoin')).apps[0].key).toBe('notion');
      expect((await dir('?q=qwertyzz')).total).toBe(0);
    });

    it('filters by group and refuses a group or a limit that is not one', async () => {
      const social = await dir('?group=social');
      expect(social.apps.length).toBeGreaterThan(0);
      for (const app of social.apps) expect(app.groups).toContain('social');
      expect((await directory(request('/api/me/apps/directory?group=nonsense'))).status).toBe(400);
      expect((await directory(request('/api/me/apps/directory?limit=101'))).status).toBe(400);
      expect((await directory(request('/api/me/apps/directory?limit=0'))).status).toBe(400);
      expect((await directory(request(`/api/me/apps/directory?q=${'a'.repeat(101)}`))).status).toBe(400);
    });

    it('leaves out an App a super admin turned off, shows a new name, and finds it by it', async () => {
      await saveReadyMadeApps({ apps: { slack: { enabled: false }, linear: { name: 'Plan Board' } } }, boss);
      const all = await dir('?limit=100');
      expect(all.apps.map((app: { key: string }) => app.key)).not.toContain('slack');
      expect((await dir('?q=slack')).total).toBe(0);
      expect((await dir('?q=plan%20board')).apps[0]).toMatchObject({ key: 'linear', name: 'Plan Board' });
      // Switched back on, it is there again
      await saveReadyMadeApps({ apps: { slack: null } }, boss);
      expect((await dir('?q=slack')).apps[0].key).toBe('slack');
    });

    it('lists the Search Apps as a group: by the category the provider gives them, and by name for a row read before the group existed', async () => {
      const keys = async () => ((await dir('?group=search')).apps as { key: string; groups: string[] }[]);
      const first = await keys();
      expect(first.map((app) => app.key)).toContain('serpapi');
      expect(first.map((app) => app.key)).not.toContain('gmail');
      expect(first.every((app) => app.groups.includes('search'))).toBe(true);
      // Read before the group existed: its stored groups hold no search, and it is still a Search App by its name
      await prisma.providerApp.update({ where: { key: 'serpapi' }, data: { groups: ['data'] } });
      forgetNames();
      const old = await keys();
      expect(old.find((app) => app.key === 'serpapi')?.groups).toEqual(['data', 'search']);
      const summary = await (await groups(request('/api/me/apps/directory/groups'))).json();
      expect(summary.groups.find((group: { key: string }) => group.key === 'search')?.count).toBe(old.length);
      expect((await dir('?group=search&q=serp')).apps.map((app: { key: string }) => app.key)).toEqual(['serpapi']);
      expect((await dir('?group=search&q=serpappi')).apps[0].key).toBe('serpapi');
      await saveReadyMadeApps({ apps: { serpapi: { enabled: false } } }, boss);
      expect((await keys()).some((app) => app.key === 'serpapi')).toBe(false);
      const visible = await (await groups(request('/api/me/apps/directory/groups'))).json();
      expect(visible.groups.find((group: { key: string }) => group.key === 'search')?.count ?? 0).toBe(old.length - 1);
    });

    it('makes an App one tap once a super admin gave it a sign-in setup, and counts groups and the most connected', async () => {
      expect((await dir('?q=buffer')).apps[0].connect).toBe('setup');
      await saveReadyMadeApps({ apps: { buffer: { authConfigId: 'ac_buffer' } } }, boss);
      expect((await dir('?q=buffer')).apps[0].connect).toBe('signIn');
      const summary = await (await groups(request('/api/me/apps/directory/groups'))).json();
      expect(summary.total).toBe(items.length - (await prisma.providerApp.count({ where: { duplicateOf: { not: null } } })));
      expect(summary.groups.map((group: { key: string }) => group.key)).toEqual(expect.arrayContaining(['email-chat', 'social', 'money']));
      expect(summary.groups.every((group: { count: number }) => group.count > 0)).toBe(true);
      expect(summary.popular.length).toBeLessThanOrEqual(12);
      expect(summary.popular[0].key).toBe('gmail');
      await prisma.appConnection.create({ data: { ownerId: omar, connectedById: omar, name: 'Telegram', serverUrl: 'https://x.example/mcp', authType: 'none', source: 'ready_made', providerToolkit: 'telegram' } });
      expect((await (await groups(request('/api/me/apps/directory/groups'))).json()).popular[0]).toMatchObject({ key: 'telegram' });
    });

    it('shows the person’s own connection and whether they asked, and nobody else’s', async () => {
      const mine = await prisma.appConnection.create({ data: { ownerId: sara, connectedById: sara, name: 'Slack', serverUrl: 'https://x.example/mcp', authType: 'none', source: 'ready_made', providerToolkit: 'slack' } });
      await askRoute(request('/api/me/apps/directory/buffer/ask', { method: 'POST' }), params({ key: 'buffer' }));
      expect((await dir('?q=slack')).apps[0]).toMatchObject({ key: 'slack', connectionId: mine.id });
      expect((await dir('?q=buffer')).apps[0]).toMatchObject({ key: 'buffer', asked: true, connectionId: null });
      mockUser.current = { id: omar, email: `omar-${tag}@example.test` };
      expect((await dir('?q=slack')).apps[0].connectionId).toBeNull();
      expect((await dir('?q=buffer')).apps[0].asked).toBe(false);
    });

    it('is not there while the adapter is off, and needs a signed-in person', async () => {
      setAdapterForTests(null);
      expect((await directory(request('/api/me/apps/directory'))).status).toBe(404);
      setAdapterForTests(fake());
      mockUser.current = null;
      expect((await directory(request('/api/me/apps/directory'))).status).toBe(401);
    });

    it('gives an App’s page: what it can do (null until read), five sample actions, and key fields for a key App', async () => {
      const adapter = fake();
      adapter.actions.mockResolvedValue([
        { slug: 'SERPAPI_GET_RESULTS', description: null, tags: ['readOnlyHint'], version: null },
        { slug: 'SERPAPI_CREATE_THING', description: null, tags: ['createHint'], version: null },
        { slug: 'SERPAPI_DELETE_THING', description: null, tags: [], version: null },
      ]);
      // No list of actions to read yet (the adapter has none to give): the page says so with null, never with zeros
      setAdapterForTests({ ...adapter, actions: undefined });
      const before = await (await detailRoute(request('/api/me/apps/directory/serpapi'), params({ key: 'serpapi' }))).json();
      expect(before).toMatchObject({ key: 'serpapi', connect: 'key', actionsByHeading: null, sampleActions: [], guideUrl: 'https://serpapi.com/search-api' });
      expect(before.keyFields).toEqual([expect.objectContaining({ name: 'generic_api_key', label: 'API Key', secret: true, required: true })]);
      setAdapterForTests(adapter);
      await refreshAppActions('serpapi');
      const after = await (await detailRoute(request('/api/me/apps/directory/serpapi'), params({ key: 'serpapi' }))).json();
      expect(after.actionsByHeading).toEqual({ looksUp: 1, makesNew: 0, changesThings: 1, deletesOrSends: 1 });
      expect(after.sampleActions).toEqual([{ name: 'Get results', heading: 'looksUp' }, { name: 'Create thing', heading: 'changesThings' }, { name: 'Delete thing', heading: 'deletesOrSends' }]);
      await prisma.appAction.deleteMany({ where: { toolkit: 'serpapi' } });
      await prisma.appActionCatalog.deleteMany({ where: { toolkit: 'serpapi' } });
      // Not listed, and turned off, answer as an App that does not exist
      expect((await detailRoute(request('/api/me/apps/directory/nothing'), params({ key: 'nothing' }))).status).toBe(404);
      await saveReadyMadeApps({ apps: { serpapi: { enabled: false } } }, boss);
      expect((await detailRoute(request('/api/me/apps/directory/serpapi'), params({ key: 'serpapi' }))).status).toBe(404);
    });
  });

  describe('asking for an App by a typed name', () => {
    beforeEach(async () => {
      await load();
      asSara();
    });
    const askName = (name: unknown) => askByNameRoute(request('/api/me/apps/asks', { method: 'POST', body: { name } }));

    it('counts a name that is not on the list once for a person, apart from the asks for Apps that need a setup', async () => {
      const first = await askName(`  Zz${tag} Crm  `);
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ asked: true });
      expect(await (await askName(`zz${tag} CRM`)).json()).toEqual({ asked: true });
      const rows = await prisma.appAsk.findMany({ where: { nameKey: `zz${tag} crm` } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ times: 1, name: `Zz${tag} Crm` });
      // Another person is another ask; the asks for Apps that need a setup are not touched
      mockUser.current = { id: omar, email: `omar-${tag}@example.test` };
      await askName(`Zz${tag} Crm`);
      expect(await prisma.appAsk.count({ where: { nameKey: `zz${tag} crm` } })).toBe(2);
      expect(await prisma.appSetupAsk.count()).toBe(0);
      asBoss();
      const report = await (await adminAsks(request('/api/admin/app-asks'))).json();
      expect(report.unknown).toEqual([{ name: `Zz${tag} Crm`, people: 2 }]);
      expect(report.needsSetup).toEqual([]);
      await prisma.appAsk.deleteMany({ where: { nameKey: `zz${tag} crm` } });
    });

    it('does not count a name that is an App on the list, and says which one so the game can open it', async () => {
      expect(await (await askName('gmail')).json()).toEqual({ asked: false, key: 'gmail' });
      expect(await (await askName('  GMAIL ')).json()).toEqual({ asked: false, key: 'gmail' });
      // Cleaned name: "Metricool MCP" is shown as Metricool
      expect(await (await askName('Metricool')).json()).toEqual({ asked: false, key: 'metricool_mcp' });
      // Two Apps with one name: the one that is shown
      expect(await (await askName('github')).json()).toEqual({ asked: false, key: 'github' });
      expect(await prisma.appAsk.count({ where: { nameKey: { in: ['gmail', 'metricool', 'github'] } } })).toBe(0);
    });

    it('opens the App whose whole name was typed when two Apps share their first 60 characters (both are shown)', async () => {
      const short = `Zz${tag}`.padEnd(60, 'a');
      const row = (key: string, name: string, connect: string, providerOrder: number) => ({ key, name, nameKey: nameKeyOf(name), slugKey: key, blurb: '', categories: [], groups: ['other'], connect, authSchemes: [], actionsCount: 0, providerOrder });
      // 60 other Apps with longer names come first in the provider's order: the exact one is still found
      const others = Array.from({ length: 60 }, (_, index) => row(`zzlong${index}${tag}`, `${short} Plus ${index}`, 'setup', index));
      await prisma.providerApp.createMany({ data: [...others, row(`zzshort${tag}`, short, 'none', 60)] });
      try {
        expect(nameKeyOf(others[0].name)).toBe(nameKeyOf(short));
        expect(await (await askName(short)).json()).toEqual({ asked: false, key: `zzshort${tag}` });
        expect(await prisma.appAsk.count({ where: { nameKey: nameKeyOf(short) } })).toBe(0);
      } finally {
        await prisma.providerApp.deleteMany({ where: { key: { in: [...others.map((other) => other.key), `zzshort${tag}`] } } });
      }
    });

    it('counts a name of an App a super admin turned off, since nobody can open it', async () => {
      await saveReadyMadeApps({ apps: { slack: { enabled: false } } }, boss);
      expect(await (await askName('Slack')).json()).toEqual({ asked: true });
      await prisma.appAsk.deleteMany({ where: { nameKey: 'slack' } });
    });

    it('refuses no name, a name over 60 characters (the one limit names are counted by), and text that is not an App name, and needs a person and Apps on', async () => {
      for (const name of [undefined, '', '   ', 'x'.repeat(61), `Long ${'name '.repeat(15)}`, 42]) {
        const response = await askName(name);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: 'invalid_name' });
      }
      const link = await askName('https://example.com/app');
      expect(link.status).toBe(400);
      expect(await link.json()).toMatchObject({ error: 'not_a_name' });
      expect(await prisma.appAsk.count({ where: { nameKey: { startsWith: 'https' } } })).toBe(0);
      mockUser.current = null;
      expect((await askName('Anything')).status).toBe(401);
      asSara();
      setAdapterForTests(null);
      expect((await askName('Anything')).status).toBe(404);
    });
  });

  describe('what the person’s own list says about an App switched off, and the full list of actions', () => {
    beforeEach(async () => {
      await load();
      asSara();
    });
    const mine = async () => (await (await myAppsRoute(request('/api/me/apps'))).json()).apps as { name: string; switchedOff: boolean }[];

    it('marks a connection whose App a super admin turned off, and no other', async () => {
      await prisma.appConnection.create({ data: { ownerId: sara, connectedById: sara, name: 'SerpApi', serverUrl: 'https://x.example/mcp', authType: 'none', source: 'ready_made', providerToolkit: 'serpapi', providerConfirmedAt: new Date() } });
      await prisma.appConnection.create({ data: { ownerId: sara, connectedById: sara, name: 'Slack', serverUrl: 'https://y.example/mcp', authType: 'none', source: 'ready_made', providerToolkit: 'slack', providerConfirmedAt: new Date() } });
      await prisma.appConnection.create({ data: { ownerId: sara, connectedById: sara, name: 'Own link', serverUrl: 'https://z.example/mcp', authType: 'none', source: 'link' } });
      expect((await mine()).map((app) => [app.name, app.switchedOff])).toEqual([['SerpApi', false], ['Slack', false], ['Own link', false]]);
      await saveReadyMadeApps({ apps: { slack: { enabled: false } } }, boss);
      expect((await mine()).map((app) => [app.name, app.switchedOff])).toEqual([['SerpApi', false], ['Slack', true], ['Own link', false]]);
      // Switched on again
      await saveReadyMadeApps({ apps: { slack: { enabled: true } } }, boss);
      expect((await mine()).every((app) => !app.switchedOff)).toBe(true);
    });

    it('gives every action with ?actions=all (null until read, never on the plain page), and says when it was cut', async () => {
      const adapter = fake();
      adapter.actions.mockResolvedValue([
        { slug: 'SERPAPI_GET_RESULTS', description: null, tags: ['readOnlyHint'], version: null },
        { slug: 'SERPAPI_DELETE_THING', description: null, tags: [], version: null },
      ]);
      const page = async (all = true) => (await detailRoute(request(`/api/me/apps/directory/serpapi${all ? '?actions=all' : ''}`), params({ key: 'serpapi' }))).json();
      setAdapterForTests({ ...adapter, actions: undefined });
      expect(await page()).toMatchObject({ allActions: null, cut: false });
      setAdapterForTests(adapter);
      await refreshAppActions('serpapi');
      const full = await page();
      expect(full.allActions).toEqual([{ name: 'Get results', heading: 'looksUp' }, { name: 'Delete thing', heading: 'deletesOrSends' }]);
      expect(full.cut).toBe(false);
      expect(await page(false)).not.toHaveProperty('allActions');
      // More than the most that are given
      await prisma.appAction.createMany({ data: Array.from({ length: 501 }, (_, i) => ({ toolkit: 'serpapi', slug: `SERPAPI_X_${i}`, title: `X ${i}`, heading: 'looksUp', source: 'tag', position: 10 + i })) });
      const cut = await page();
      expect(cut.allActions).toHaveLength(500);
      expect(cut.cut).toBe(true);
      await prisma.appAction.deleteMany({ where: { toolkit: 'serpapi' } });
      await prisma.appActionCatalog.deleteMany({ where: { toolkit: 'serpapi' } });
    });
  });

  describe('adding a custom App by its MCP server URL, with the plain words when it is not one', () => {
    beforeEach(async () => {
      await load();
      asSara();
      mockLinkTest.mockReset();
    });
    const add = (body: Record<string, unknown>) => addAppRoute(request('/api/me/apps', { method: 'POST', body: { name: 'Mine', serverUrl: 'https://mcp.example.com/mcp', authType: 'none', ...body } }));
    const failing = (error: string, status?: number) => mockLinkTest.mockResolvedValue({ success: false, toolCount: 0, toolNames: [], error, ...(status ? { status } : {}) });

    it('answers 422 { error, message } with the plain words for each way it can fail, and saves nothing', async () => {
      const cases: [string, string, number | undefined, string][] = [
        [NOT_AN_MCP_SERVER.website, 'website', undefined, 'That’s a website, not an MCP server URL.'],
        [NOT_AN_MCP_SERVER.notReached, 'not_reached', undefined, 'We couldn’t reach this MCP server. Check the URL is complete.'],
        ['Connection timed out after 10 seconds', 'not_reached', undefined, 'We couldn’t reach this MCP server. Check the URL is complete.'],
        [NOT_AN_MCP_SERVER.notMcp, 'not_mcp', undefined, 'This address answered, but it isn’t an MCP server.'],
        ['Initialize failed: HTTP 401: Unauthorized', 'needs_key', 401, 'This MCP server needs a key. Add its key and try again.'],
        ['Server URL points to an internal or private address', 'private_address', undefined, 'That address is on a private network, so it can’t be used.'],
        ['Initialize failed: HTTP 500: Server Error — oops-secret', 'not_working', 500, 'We couldn’t use this MCP server. Check the URL and try again.'],
      ];
      for (const [found, code, status, words] of cases) {
        failing(found, status);
        const response = await add({ check: true });
        expect(response.status).toBe(422);
        const body = await response.json();
        expect(body).toEqual({ error: code, message: words });
        // What the server said is never passed on
        expect(JSON.stringify(body)).not.toContain('oops-secret');
      }
      expect(await prisma.appConnection.count({ where: { ownerId: sara } })).toBe(0);
    });

    it('says the key was not accepted when one was given, and the key is sent encrypted to the check, never as typed', async () => {
      failing('Initialize failed: HTTP 403: Forbidden', 403);
      const response = await add({ check: true, authType: 'bearer', authConfig: 'tok-123' });
      expect(await response.json()).toMatchObject({ error: 'key_refused' });
      const sent = mockLinkTest.mock.calls[0][0] as { authConfig: string };
      expect(sent.authConfig).not.toContain('tok-123');
    });

    it('saves it when the check works, and when the check is not asked for, or the sign-in is through the browser', async () => {
      mockLinkTest.mockResolvedValue({ success: true, toolCount: 1, toolNames: ['a'] });
      expect((await add({ check: true })).status).toBe(201);
      mockLinkTest.mockClear();
      failing(NOT_AN_MCP_SERVER.website);
      expect((await add({ name: 'No check' })).status).toBe(201);
      expect((await add({ name: 'Oauth', check: true, authType: 'oauth' })).status).toBe(201);
      expect(mockLinkTest).not.toHaveBeenCalled();
      expect(await prisma.appConnection.count({ where: { ownerId: sara } })).toBe(3);
    });

    it('answers a repeat of a request that made the App with that App, without trying the link again (which may not answer now)', async () => {
      mockLinkTest.mockResolvedValue({ success: true, toolCount: 1, toolNames: ['a'] });
      const first = await add({ check: true, requestKey: `rk-${tag}` });
      expect(first.status).toBe(201);
      const made = await first.json();
      mockLinkTest.mockClear();
      failing(NOT_AN_MCP_SERVER.notReached);
      const again = await add({ check: true, requestKey: `rk-${tag}` });
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ id: made.id, name: 'Mine' });
      expect(mockLinkTest).not.toHaveBeenCalled();
      // The same key for a different App is still refused, before any check
      expect((await add({ check: true, requestKey: `rk-${tag}`, serverUrl: 'https://other.example.com/mcp' })).status).toBe(409);
      expect(mockLinkTest).not.toHaveBeenCalled();
      expect(await prisma.appConnection.count({ where: { ownerId: sara } })).toBe(1);
    });
  });

  describe('telling a person in chat that an App they asked for is ready', () => {
    const claim = (userId: string, brick = saraBrick) => claimRoute(serviceRequest(`/api/bots/${brick}/apps/ready-asks/claim`, { userId }), params({ id: brick }));
    const confirm = (userId: string, keys: string[], brick = saraBrick) => confirmRoute(serviceRequest(`/api/bots/${brick}/apps/ready-asks/confirm`, { userId, keys }), params({ id: brick }));
    const ask = (key: string, person = sara) => prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: key, personId: person } });
    const release = (userId: string, keys: string[], brick = saraBrick) => releaseRoute(serviceRequest(`/api/bots/${brick}/apps/ready-asks/release`, { userId, keys }), params({ id: brick }));
    const asked = async (keys: string[], person = sara) => prisma.appSetupAsk.createMany({ data: keys.map((appKey) => ({ appKey, personId: person, readyAt: new Date() })) });
    beforeEach(async () => {
      await load();
    });

    it('gives the ready Apps once, with their clean names, and the second claim is empty', async () => {
      await asked(['buffer', 'metricool_mcp']);
      await prisma.appSetupAsk.create({ data: { appKey: 'twitter', personId: sara } });
      const first = await claim(`sara-${tag}`);
      expect(first.status).toBe(200);
      const apps = (await first.json()).apps as { key: string; name: string }[];
      expect(apps.map((app) => [app.key, app.name]).sort()).toEqual([['buffer', 'Buffer'], ['metricool_mcp', 'Metricool']]);
      expect((await (await claim(`sara-${tag}`)).json()).apps).toEqual([]);
      // Not ready (no readyAt) is never told
      expect((await prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'twitter', personId: sara } })).notifiedAt).toBeNull();
    });

    it('is atomic: two claims at once share the Apps and none is told twice', async () => {
      await asked(['buffer', 'twitter', 'shopify']);
      const both = await Promise.all([claim(`sara-${tag}`), claim(`sara-${tag}`), claim(`sara-${tag}`)]);
      const keys = (await Promise.all(both.map((one) => one.json()))).flatMap((one) => (one.apps as { key: string }[]).map((app) => app.key));
      expect(keys.sort()).toEqual(['buffer', 'shopify', 'twitter']);
    });

    it('gives an App back after a release, only that person’s and only the keys named', async () => {
      await asked(['buffer', 'twitter']);
      await asked(['buffer'], omar);
      await claim(`sara-${tag}`);
      // Omar's own ask is untouched by sara's claim and release
      expect((await prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'buffer', personId: omar } })).notifiedAt).toBeNull();
      expect(await (await release(`sara-${tag}`, ['buffer', 'nothing'])).json()).toEqual({ released: 1 });
      expect((await (await claim(`sara-${tag}`)).json()).apps).toEqual([{ key: 'buffer', name: 'Buffer' }]);
      // A release for someone else's person does nothing to sara's
      await release(`omar-${tag}`, ['twitter']);
      expect((await (await claim(`sara-${tag}`)).json()).apps).toEqual([]);
    });

    it('is told again when the App is set up again (readyAt set again resets it)', async () => {
      await prisma.appSetupAsk.create({ data: { appKey: 'buffer', personId: sara } });
      const { markAsksReady } = await import('@/lib/provider-apps/asks');
      await markAsksReady('buffer');
      expect((await (await claim(`sara-${tag}`)).json()).apps).toHaveLength(1);
      await prisma.appSetupAsk.updateMany({ where: { appKey: 'buffer' }, data: { readyAt: null } });
      await markAsksReady('buffer');
      expect((await prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'buffer', personId: sara } })).notifiedAt).toBeNull();
      expect((await (await claim(`sara-${tag}`)).json()).apps).toHaveLength(1);
    });

    it('leaves out Apps a super admin turned off or that are no longer listed, and tells them once they are back', async () => {
      await asked(['buffer', 'twitter', 'gone_app']);
      await saveReadyMadeApps({ apps: { twitter: { enabled: false } } }, boss);
      expect((await (await claim(`sara-${tag}`)).json()).apps).toEqual([{ key: 'buffer', name: 'Buffer' }]);
      await saveReadyMadeApps({ apps: { twitter: { enabled: true } } }, boss);
      expect((await (await claim(`sara-${tag}`)).json()).apps).toEqual([{ key: 'twitter', name: 'Twitter' }]);
    });

    it('tells at most 5 at a time, oldest first', async () => {
      const keys = ['buffer', 'twitter', 'shopify', 'tiktok', 'stripe', 'salesforce', 'quickbooks'];
      await asked(keys);
      expect(((await (await claim(`sara-${tag}`)).json()).apps as unknown[]).length).toBe(5);
      expect(((await (await claim(`sara-${tag}`)).json()).apps as unknown[]).length).toBeGreaterThan(0);
    });

    describe('a lease, then a confirm', () => {
      it('holds a claimed ask for 10 minutes, offers it again after that, and never again once confirmed', async () => {
        await asked(['buffer', 'twitter']);
        expect(((await (await claim(`sara-${tag}`)).json()).apps as unknown[]).length).toBe(2);
        expect((await ask('buffer')).claimedAt).not.toBeNull();
        expect((await ask('buffer')).notifiedAt).toBeNull();
        // Claimed, answer lost: not offered again inside the lease
        expect((await (await claim(`sara-${tag}`)).json()).apps).toEqual([]);
        // The lease ends: offered again, with a new lease
        await prisma.appSetupAsk.updateMany({ where: { personId: sara }, data: { claimedAt: new Date(Date.now() - 11 * 60_000) } });
        expect((await (await claim(`sara-${tag}`)).json()).apps.map((app: { key: string }) => app.key).sort()).toEqual(['buffer', 'twitter']);
        // Confirmed: told for good, also after any lease
        expect(await (await confirm(`sara-${tag}`, ['buffer', 'nothing'])).json()).toEqual({ confirmed: 1 });
        expect((await ask('buffer')).notifiedAt).not.toBeNull();
        await prisma.appSetupAsk.updateMany({ where: { personId: sara }, data: { claimedAt: new Date(Date.now() - 60 * 60_000) } });
        expect((await (await claim(`sara-${tag}`)).json()).apps).toEqual([{ key: 'twitter', name: 'Twitter' }]);
      });

      it('confirms only what was claimed, and only that person’s', async () => {
        await asked(['buffer']);
        await asked(['buffer'], omar);
        // Not claimed yet: nothing to confirm
        expect(await (await confirm(`sara-${tag}`, ['buffer'])).json()).toEqual({ confirmed: 0 });
        await claim(`sara-${tag}`);
        expect(await (await confirm(`omar-${tag}`, ['buffer'])).json()).toEqual({ confirmed: 0 });
        expect((await ask('buffer')).notifiedAt).toBeNull();
        expect(await (await confirm(`sara-${tag}`, ['buffer'])).json()).toEqual({ confirmed: 1 });
        // Omar's is untouched (not claimed, not told)
        expect(await ask('buffer', omar)).toMatchObject({ notifiedAt: null, claimedAt: null });
        // Confirmed twice counts once; a guest, an unknown person and a missing token change nothing
        expect(await (await confirm(`sara-${tag}`, ['buffer'])).json()).toEqual({ confirmed: 0 });
        expect(await (await confirm(`nobody-${tag}`, ['buffer'])).json()).toEqual({ confirmed: 0 });
        expect((await confirmRoute(request(`/api/bots/${saraBrick}/apps/ready-asks/confirm`, { method: 'POST', body: { userId: `sara-${tag}`, keys: ['buffer'] } }), params({ id: saraBrick }))).status).toBe(401);
        expect((await confirm(`sara-${tag}`, undefined as never)).status).toBe(400);
      });

      it('gives an ask back at once on a release, clears only the lease, and cannot give back one already told', async () => {
        await asked(['buffer', 'twitter']);
        await claim(`sara-${tag}`);
        await confirm(`sara-${tag}`, ['twitter']);
        expect(await (await release(`sara-${tag}`, ['buffer', 'twitter'])).json()).toEqual({ released: 1 });
        expect(await ask('buffer')).toMatchObject({ claimedAt: null, notifiedAt: null });
        expect((await ask('twitter')).notifiedAt).not.toBeNull();
        expect((await (await claim(`sara-${tag}`)).json()).apps).toEqual([{ key: 'buffer', name: 'Buffer' }]);
      });

      it('is told again when the App is set up again: both the lease and the told mark are cleared', async () => {
        await asked(['buffer']);
        await claim(`sara-${tag}`);
        await confirm(`sara-${tag}`, ['buffer']);
        const { markAsksReady } = await import('@/lib/provider-apps/asks');
        await prisma.appSetupAsk.updateMany({ where: { appKey: 'buffer' }, data: { readyAt: null } });
        await markAsksReady('buffer');
        expect(await ask('buffer')).toMatchObject({ claimedAt: null, notifiedAt: null });
        expect((await (await claim(`sara-${tag}`)).json()).apps).toHaveLength(1);
      });

      it('counts as told in the report of the asks only once confirmed', async () => {
        await asked(['buffer']);
        await claim(`sara-${tag}`);
        const { askedReport } = await import('@/lib/provider-apps/asks');
        expect((await askedReport()).needsSetup.find((row) => row.key === 'buffer')?.told).toBe(0);
        await confirm(`sara-${tag}`, ['buffer']);
        expect((await askedReport()).needsSetup.find((row) => row.key === 'buffer')?.told).toBe(1);
      });
    });

    it('gives nothing to a guest, an unknown person, someone else’s Brick, and needs the bot service', async () => {
      await asked(['buffer']);
      // omar has a ready ask of his own, so an empty answer below shows it is refused, not that there is nothing
      await asked(['buffer'], omar);
      expect((await (await claim(`nobody-${tag}`)).json()).apps).toEqual([]);
      // omar does not own sara's Brick: nothing of his is given through it, and his ask stays untaken
      expect((await (await claim(`omar-${tag}`)).json()).apps).toEqual([]);
      expect(await (await release(`omar-${tag}`, ['buffer'])).json()).toEqual({ released: 0 });
      expect((await prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'buffer', personId: omar } })).claimedAt).toBeNull();
      expect((await claimRoute(request(`/api/bots/${saraBrick}/apps/ready-asks/claim`, { method: 'POST', body: { userId: `sara-${tag}` } }), params({ id: saraBrick }))).status).toBe(401);
      expect((await claim('')).status).toBe(400);
      expect((await prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'buffer', personId: sara } })).notifiedAt).toBeNull();
    });
  });

  describe('asking for an App that needs a setup', () => {
    beforeEach(async () => {
      await load();
      asSara();
    });
    const ask = (key: string) => askRoute(request(`/api/me/apps/directory/${key}/ask`, { method: 'POST' }), params({ key }));

    it('counts one ask for a person and an App however often they ask, and apart from the names asked for that are not on the list', async () => {
      expect(await (await ask('buffer')).json()).toEqual({ asked: true });
      expect(await (await ask('buffer')).json()).toEqual({ asked: true });
      expect(await prisma.appSetupAsk.count({ where: { personId: sara, appKey: 'buffer' } })).toBe(1);
      mockUser.current = { id: omar, email: `omar-${tag}@example.test` };
      await ask('buffer');
      expect(await prisma.appSetupAsk.count({ where: { appKey: 'buffer' } })).toBe(2);
      // Not the table of names that are not there
      expect(await prisma.appAsk.count({ where: { nameKey: { in: ['buffer'] } } })).toBe(0);
      // And asking for the name of a listed App by free text does not count: it is there
      expect(await recordAppAsk({ name: 'Buffer', personKey: `person:${sara}` })).toEqual({ counted: false, reason: 'exists' });
      expect(await recordAppAsk({ name: 'Telegram', personKey: `person:${sara}` })).toEqual({ counted: false, reason: 'exists' });
      // A name that is not an App still counts, in its own place
      expect(await recordAppAsk({ name: `zz${tag} crm`, personKey: `person:${sara}` })).toEqual({ counted: true });
    });

    it('has nothing to ask for on an App that connects without a setup, or one that does not exist', async () => {
      expect((await ask('gmail')).status).toBe(409);
      expect((await ask('serpapi')).status).toBe(409);
      expect((await ask('hackernews')).status).toBe(409);
      expect((await ask('nothing')).status).toBe(404);
      expect((await ask('Bad%20Key')).status).toBe(404);
      expect(await prisma.appSetupAsk.count()).toBe(0);
    });

    it('tells a super admin who asked, most asked first, and the names that are not Apps', async () => {
      await ask('buffer');
      await ask('twitter');
      mockUser.current = { id: omar, email: `omar-${tag}@example.test` };
      await ask('buffer');
      await recordAppAsk({ name: `zz${tag} crm`, personKey: `person:${omar}` });
      asBoss();
      const report = await (await adminAsks(request('/api/admin/app-asks'))).json();
      expect(report.needsSetup).toEqual([
        { key: 'buffer', name: 'Buffer', people: 2, waiting: 2, told: 0, setupKind: 'oauth', done: false },
        { key: 'twitter', name: 'Twitter', people: 1, waiting: 1, told: 0, setupKind: 'oauth', done: false },
      ]);
      expect(report.unknown).toEqual([{ name: `zz${tag} crm`, people: 1 }]);
      mockUser.current = { id: sara, email: `sara-${tag}@example.test` };
      expect((await adminAsks(request('/api/admin/app-asks'))).status).toBe(403);
    });
  });

  describe('a super admin’s one-time sign-in setup', () => {
    const save = (body: unknown, key = 'buffer') => setupRoute(request(`/api/admin/provider-apps/${key}/setup`, { method: 'POST', body }), params({ key }));
    beforeEach(async () => {
      await load();
    });

    it('shows the provider’s own callback address, never an Orbit address', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      asBoss();
      const info = await (await setupInfoRoute(request('/api/admin/provider-apps/buffer/setup'), params({ key: 'buffer' }))).json();
      expect(info).toMatchObject({ key: 'buffer', name: 'Buffer', canSetUp: true, done: false, callbackUrl: 'https://backend.composio.dev/api/v1/auth-apps/add' });
      expect(info.callbackUrl).not.toMatch(/orbit|apps\/return/);
      mockUser.current = { id: sara, email: `sara-${tag}@example.test` };
      expect((await setupInfoRoute(request('/api/admin/provider-apps/buffer/setup'), params({ key: 'buffer' }))).status).toBe(403);
    });

    it('saves only the id of the setup, writes who did it, marks the asks ready, and keeps the secret out of everything', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      asSara();
      await askRoute(request('/api/me/apps/directory/buffer/ask', { method: 'POST' }), params({ key: 'buffer' }));
      asBoss();
      const response = await save({ clientId: 'client-1', clientSecret: CLIENT_SECRET });
      expect(response.status).toBe(200);
      const text = JSON.stringify(await response.json());
      expect(JSON.parse(text)).toEqual({ ok: true, readyFor: 1 });
      expect(adapter.makeOAuthConfig).toHaveBeenCalledWith({ toolkit: 'buffer', clientId: 'client-1', clientSecret: CLIENT_SECRET, extra: {} });
      // Only the id is saved; the audit has who, when, which App, what, and no secret
      const setting = await prisma.appSetting.findUniqueOrThrow({ where: { key: 'ready-made-apps' } });
      expect(setting.value).toEqual({ apps: { buffer: { authConfigId: `ac_${tag}` } } });
      const audits = await prisma.appSetupAudit.findMany({ where: { userId: boss } });
      expect(audits).toEqual([expect.objectContaining({ appKey: 'buffer', userId: boss, action: 'setup_saved', createdAt: expect.any(Date) })]);
      for (const stored of [JSON.stringify(setting), JSON.stringify(audits), JSON.stringify(await prisma.appSetupAsk.findMany())]) expect(stored).not.toContain(CLIENT_SECRET);
      expect(text).not.toContain(CLIENT_SECRET);
      // Everyone who asked can be told
      asSara();
      expect(await (await myAsksRoute(request('/api/me/apps/asks'))).json()).toEqual({ asks: [{ key: 'buffer', name: 'Buffer', readyAt: expect.any(String) }] });
      // It now connects with one tap, and uses the own sign-in rate
      expect((await dir('?q=buffer')).apps[0].connect).toBe('signIn');
      asBoss();
      expect((await adminAsks(request('/api/admin/app-asks'))).status).toBe(200);
      expect((await (await adminAsks(request('/api/admin/app-asks'))).json()).needsSetup[0]).toMatchObject({ key: 'buffer', waiting: 0, done: true });
    });

    it('asks for what else the provider requires for an App (a bearer token), by name, and keeps that out of everything too', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      asBoss();
      const info = await (await setupInfoRoute(request('/api/admin/provider-apps/twitter/setup'), params({ key: 'twitter' }))).json();
      expect(info.extraFields).toEqual([expect.objectContaining({ name: 'generic_id', secret: true })]);
      expect((await setupInfoRoute(request('/api/admin/provider-apps/buffer/setup'), params({ key: 'buffer' }))).status).toBe(200);
      // Missing, or a name the App did not ask for: nothing is made
      expect((await save({ clientId: 'c', clientSecret: CLIENT_SECRET }, 'twitter')).status).toBe(400);
      expect((await save({ clientId: 'c', clientSecret: CLIENT_SECRET, extra: { generic_id: 'BEARER-1', other: 'x' } }, 'twitter')).status).toBe(400);
      expect((await save({ clientId: 'c', clientSecret: CLIENT_SECRET, extra: { generic_id: 5 } }, 'twitter')).status).toBe(400);
      expect(adapter.makeOAuthConfig).not.toHaveBeenCalled();
      const done = await save({ clientId: 'c', clientSecret: CLIENT_SECRET, extra: { generic_id: 'BEARER-1' } }, 'twitter');
      expect(done.status).toBe(200);
      expect(adapter.makeOAuthConfig).toHaveBeenCalledWith({ toolkit: 'twitter', clientId: 'c', clientSecret: CLIENT_SECRET, extra: { generic_id: 'BEARER-1' } });
      const kept = JSON.stringify([await prisma.appSetting.findUnique({ where: { key: 'ready-made-apps' } }), await prisma.appSetupAudit.findMany()]);
      expect(kept).not.toContain('BEARER-1');
      expect(kept).not.toContain(CLIENT_SECRET);
    });

    it('keeps one setup when two saves of one App come at once: the other is removed at the provider', async () => {
      const adapter = fake();
      let made = 0;
      adapter.makeOAuthConfig.mockImplementation(async () => {
        made += 1;
        // Slow enough that, without the lock, both would be made before either is saved
        await new Promise((resolve) => setTimeout(resolve, 80));
        return { authConfigId: `ac_${tag}_${made}` };
      });
      setAdapterForTests(adapter);
      const results = await Promise.all([saveSetup({ key: 'buffer', clientId: 'c1', clientSecret: CLIENT_SECRET, userId: boss }), saveSetup({ key: 'buffer', clientId: 'c2', clientSecret: CLIENT_SECRET, userId: boss })]);
      expect(results).toHaveLength(2);
      const saved = ((await prisma.appSetting.findUniqueOrThrow({ where: { key: 'ready-made-apps' } })).value as { apps: { buffer: { authConfigId: string } } }).apps.buffer.authConfigId;
      expect(adapter.makeOAuthConfig).toHaveBeenCalledTimes(2);
      const dropped = adapter.dropAuthConfig.mock.calls.map((call) => (call as unknown as string[])[0]);
      expect(dropped).toHaveLength(1);
      expect(dropped[0]).not.toBe(saved);
      expect([saved, dropped[0]].sort()).toEqual([`ac_${tag}_1`, `ac_${tag}_2`]);
      // One first save, and the one that waited wrote nothing more
      expect((await prisma.appSetupAudit.findMany({ where: { appKey: 'buffer' } })).map((row) => row.action)).toEqual(['setup_saved']);
    });

    it('does not remove the earlier setup when one already in place is changed on purpose, and writes it as a change', async () => {
      const adapter = fake();
      let made = 0;
      adapter.makeOAuthConfig.mockImplementation(async () => ({ authConfigId: `ac_${tag}_${(made += 1)}` }));
      setAdapterForTests(adapter);
      await saveSetup({ key: 'buffer', clientId: 'c1', clientSecret: CLIENT_SECRET, userId: boss });
      await saveSetup({ key: 'buffer', clientId: 'c2', clientSecret: CLIENT_SECRET, userId: boss });
      const saved = ((await prisma.appSetting.findUniqueOrThrow({ where: { key: 'ready-made-apps' } })).value as { apps: { buffer: { authConfigId: string } } }).apps.buffer.authConfigId;
      expect(saved).toBe(`ac_${tag}_2`);
      expect(adapter.dropAuthConfig).not.toHaveBeenCalled();
      expect((await prisma.appSetupAudit.findMany({ where: { appKey: 'buffer' }, orderBy: { createdAt: 'asc' } })).map((row) => row.action)).toEqual(['setup_saved', 'setup_changed']);
    });

    it('reads what is saved from the database, not from a few-seconds-old memory, so a change after another server saved is kept as a change', async () => {
      const adapter = fake();
      adapter.makeOAuthConfig.mockResolvedValue({ authConfigId: `ac_${tag}_mine` });
      setAdapterForTests(adapter);
      keepOverridesForTests(60_000);
      try {
        // This server remembers buffer with no setup...
        expect((await readOverrides()).get('buffer')?.authConfigId).toBeUndefined();
        // ...and another server saves one in the meantime
        await prisma.appSetting.upsert({
          where: { key: 'ready-made-apps' },
          create: { key: 'ready-made-apps', value: { apps: { buffer: { authConfigId: `ac_${tag}_other` } } } },
          update: { value: { apps: { buffer: { authConfigId: `ac_${tag}_other` } } } },
        });
        await saveSetup({ key: 'buffer', clientId: 'c2', clientSecret: CLIENT_SECRET, userId: boss });
      } finally {
        keepOverridesForTests(0);
      }
      const saved = ((await prisma.appSetting.findUniqueOrThrow({ where: { key: 'ready-made-apps' } })).value as { apps: { buffer: { authConfigId: string } } }).apps.buffer.authConfigId;
      expect(saved).toBe(`ac_${tag}_mine`);
      expect(adapter.dropAuthConfig).not.toHaveBeenCalled();
      expect((await prisma.appSetupAudit.findMany({ where: { appKey: 'buffer' } })).map((row) => row.action)).toEqual(['setup_changed']);
    });

    it('saves nothing and says so in plain words when the provider turns the secret down, or the setup does not turn on', async () => {
      const refused = fake();
      refused.makeOAuthConfig.mockRejectedValue(new AdapterError('provider', 'Provider answered 400', 400));
      setAdapterForTests(refused);
      asBoss();
      const first = await save({ clientId: 'client-1', clientSecret: CLIENT_SECRET });
      expect(first.status).toBe(422);
      expect(JSON.stringify(await first.json())).not.toContain(CLIENT_SECRET);
      const off = fake();
      off.authConfigIsOn.mockResolvedValue(false);
      setAdapterForTests(off);
      expect((await save({ clientId: 'client-1', clientSecret: CLIENT_SECRET })).status).toBe(422);
      expect(off.dropAuthConfig).toHaveBeenCalledWith(`ac_${tag}`);
      expect(await prisma.appSetting.findUnique({ where: { key: 'ready-made-apps' } })).toBeNull();
      expect((await prisma.appSetupAudit.findMany({ where: { userId: boss } })).map((row) => row.action)).toEqual(['setup_failed', 'setup_failed']);
    });

    it('refuses what is not a setup: empty fields, an App it cannot be done for, an unknown App, anyone but a super admin', async () => {
      setAdapterForTests(fake());
      asBoss();
      expect((await save({ clientId: '', clientSecret: 'x' })).status).toBe(400);
      expect((await save({ clientId: 'x' })).status).toBe(400);
      expect((await save({ clientId: 'x'.repeat(1001), clientSecret: 'y' })).status).toBe(400);
      expect((await save({ clientId: 'x', clientSecret: 'y' }, 'serpapi')).status).toBe(409);
      // The provider could not say how it signs in
      expect((await save({ clientId: 'x', clientSecret: 'y' }, 'telegram')).status).toBe(503);
      expect((await save({ clientId: 'x', clientSecret: 'y' }, 'nothing')).status).toBe(404);
      mockUser.current = { id: sara, email: `sara-${tag}@example.test` };
      expect((await save({ clientId: 'x', clientSecret: 'y' })).status).toBe(403);
      expect(await prisma.appSetting.findUnique({ where: { key: 'ready-made-apps' } })).toBeNull();
    });

    it('writes who changed a setup by hand through the older route too', async () => {
      setAdapterForTests(fake());
      asBoss();
      await adminPut(request('/api/admin/ready-made-apps', { method: 'PUT', body: { apps: { buffer: { authConfigId: 'ac_by_hand' } } } }));
      await adminPut(request('/api/admin/ready-made-apps', { method: 'PUT', body: { apps: { slack: { enabled: false } } } }));
      expect((await prisma.appSetupAudit.findMany({ where: { userId: boss } })).map((row) => `${row.appKey}:${row.action}`)).toEqual(['buffer:setup_changed']);
    });

    it('makes a save of the settings wait for a connect that is reading the setup, even the very first save (no row yet), and never makes two connects wait for each other', async () => {
      expect(await prisma.appSetting.findUnique({ where: { key: 'ready-made-apps' } })).toBeNull();
      let reading!: () => void;
      const read = new Promise<void>((resolve) => (reading = resolve));
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => (finish = resolve));
      // A connect that has read the setup (none saved) and has not ended yet, on its own database connection (its process id is kept)
      let readerPid = 0;
      const connect = prisma.$transaction(async (tx) => {
        expect(await setupNowIn(tx, 'buffer')).toBeNull();
        readerPid = (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;
        reading();
        await finished;
      }, { timeout: 20_000 });
      await read;
      let saved = false;
      let save: Promise<unknown> = Promise.resolve();
      try {
        // Another connect reads the setup at the same time, not after the first
        expect(await prisma.$transaction((tx) => setupNowIn(tx, 'buffer'), { timeout: 5_000 })).toBeNull();
        save = changeReadyMadeApps({ apps: { buffer: { authConfigId: 'ac_first' } } }, boss).then(() => (saved = true));
        // The save is seen waiting for the settings' own lock (its key, one bigint: objid is its low 32 bits), held back by THIS connect's
        // connection and no other: not merely "not finished yet", and not any other lock anyone waits for. Up to 5 seconds; the test fails
        // if the save is never held back by it (as before the lock, when it went straight through).
        const blockedByReader = async () =>
          (
            await prisma.$queryRaw<{ n: number }[]>`
              SELECT count(*)::int AS n FROM pg_locks l
              WHERE l.locktype = 'advisory' AND NOT l.granted AND l.objsubid = 1
                AND l.objid = (hashtext('ready-made-apps')::bigint & 4294967295)::oid
                AND ${readerPid}::int = ANY(pg_blocking_pids(l.pid))`
          )[0].n === 1;
        expect(readerPid).toBeGreaterThan(0);
        const until = Date.now() + 5_000;
        while (!saved && !(await blockedByReader()) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
        expect(saved).toBe(false);
        expect(await blockedByReader()).toBe(true);
      } finally {
        finish();
        await connect;
        await save;
      }
      expect(saved).toBe(true);
      expect(await prisma.$transaction((tx) => setupNowIn(tx, 'buffer'))).toBe('ac_first');
      forget();
    });
  });

  describe('connecting with the person’s own key', () => {
    beforeEach(async () => {
      await load();
      asSara();
    });
    const connect = (body: unknown) => connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body }));

    it('sends the typed fields straight to the provider and keeps them nowhere', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      const response = await connect({ key: 'serpapi', fields: { generic_api_key: SECRET } });
      expect(response.status).toBe(201);
      const body = await response.json();
      expect(JSON.stringify(body)).not.toContain(SECRET);
      expect(adapter.connectWithKey).toHaveBeenCalledWith({ person: sara, toolkit: 'serpapi', scheme: 'API_KEY', fields: { generic_api_key: SECRET } });
      // Nothing about it in any row of ours
      const tables = JSON.stringify([
        await prisma.appConnection.findMany({ where: { ownerId: sara } }),
        await prisma.meterEvent.findMany({ where: { personId: sara } }),
        await prisma.appSetupAsk.findMany(),
        await prisma.appSetupAudit.findMany(),
        await prisma.appSetting.findMany(),
      ]);
      expect(tables).not.toContain(SECRET);
      const row = await prisma.appConnection.findFirstOrThrow({ where: { ownerId: sara, providerToolkit: 'serpapi' } });
      expect(row).toMatchObject({ source: 'ready_made', authType: 'none', authConfig: null, providerAccountId: `ca_${tag}`, name: 'SerpApi' });
      expect(row.providerConfirmedAt).not.toBeNull();
      // The person's own copy of the App is theirs alone
      expect(row.ownerId).toBe(sara);
    });

    it('never writes the fields to a log, even when the provider fails', async () => {
      const spies = quiet(['log', 'error', 'warn', 'info']);
      const adapter = fake();
      adapter.connectWithKey.mockRejectedValueOnce(new AdapterError('provider', 'Provider answered 500', 500));
      setAdapterForTests(adapter);
      expect((await connect({ key: 'serpapi', fields: { generic_api_key: SECRET } })).status).toBe(503);
      adapter.connectWithKey.mockRejectedValueOnce(new AdapterError('provider', 'Provider answered 422', 422));
      const refused = await connect({ key: 'serpapi', fields: { generic_api_key: SECRET } });
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({ error: 'key_refused' });
      const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
      expect(logged).not.toContain(SECRET);
      expect(await prisma.appConnection.count({ where: { ownerId: sara } })).toBe(0);
    });

    it('asks for what the App asks for: missing, empty, extra or oversize fields are named, never echoed', async () => {
      setAdapterForTests(fake());
      for (const fields of [undefined, {}, { generic_api_key: '   ' }, { generic_api_key: 5 }, { generic_api_key: SECRET, other: SECRET }, { generic_api_key: 'x'.repeat(4001) }, [SECRET]]) {
        const response = await connect({ key: 'serpapi', fields });
        expect(response.status).toBe(400);
        const text = JSON.stringify(await response.json());
        // A name the App does not ask for is refused and never echoed
        if (!(fields && !Array.isArray(fields) && 'other' in fields)) expect(text).toContain('generic_api_key');
        expect(text).not.toContain(SECRET);
        expect(text).not.toContain('other');
      }
      expect(await prisma.appConnection.count({ where: { ownerId: sara } })).toBe(0);
    });

    it('answers a connected key App as it is, without sending anything again, and makes a lost one again with the new fields', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      const first = await (await connect({ key: 'serpapi', fields: { generic_api_key: SECRET } })).json();
      const again = await connect({ key: 'serpapi', fields: { generic_api_key: 'another-key' } });
      expect(again.status).toBe(200);
      expect((await again.json()).id).toBe(first.id);
      expect(adapter.connectWithKey).toHaveBeenCalledTimes(1);
      // No fields at all is fine for one that already works
      expect((await connect({ key: 'serpapi' })).status).toBe(200);
      await prisma.appConnection.update({ where: { id: first.id }, data: { signInLostAt: new Date() } });
      adapter.connectWithKey.mockResolvedValueOnce({ providerAccountId: `ca_new_${tag}`, active: true });
      const fixed = await connect({ key: 'serpapi', fields: { generic_api_key: 'new-key' } });
      expect(fixed.status).toBe(200);
      expect((await fixed.json()).id).toBe(first.id);
      expect(await prisma.appConnection.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ providerAccountId: `ca_new_${tag}`, signInLostAt: null });
      expect(await prisma.appConnection.count({ where: { ownerId: sara } })).toBe(1);
      // The account the new key replaced holds the old key and nothing uses it now: it is removed at the provider, and only that one
      expect(adapter.dropConnectedAccount.mock.calls).toEqual([[`ca_${tag}`]]);
    });

    it('saves the key for a connection made with no account while the App needed no sign-in, which still reads confirmed', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      // Made while the App needed no sign-in: no account, confirmed then; the App now asks for a key
      const old = await prisma.appConnection.create({ data: { ownerId: sara, name: 'SerpApi', serverUrl: `https://mcp.example/${tag}/old`, source: 'ready_made', providerToolkit: 'serpapi', providerAccountId: null, providerConfirmedAt: new Date(), connectKind: 'none' } });
      const made = await connect({ key: 'serpapi', fields: { generic_api_key: SECRET } });
      expect(made.status).toBe(200);
      expect((await made.json()).id).toBe(old.id);
      expect(adapter.connectWithKey).toHaveBeenCalledTimes(1);
      expect(await prisma.appConnection.findUniqueOrThrow({ where: { id: old.id }, select: { providerAccountId: true, connectKind: true, signInLostAt: true } })).toEqual({ providerAccountId: `ca_${tag}`, connectKind: 'key', signInLostAt: null });
      expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: old.id } })).providerConfirmedAt).not.toBeNull();
      expect(await prisma.appConnection.count({ where: { ownerId: sara } })).toBe(1);
      // Now it names an account and is confirmed: asked again, nothing is sent
      expect((await connect({ key: 'serpapi', fields: { generic_api_key: 'another-key' } })).status).toBe(200);
      expect(adapter.connectWithKey).toHaveBeenCalledTimes(1);
      expect(adapter.dropConnectedAccount).not.toHaveBeenCalled();
    });

    it('removes the account just made at the provider when the connection could not be saved, and keeps one the row names', async () => {
      const adapter = fake();
      // The link fails after the account was made: nothing is saved
      adapter.appLink.mockRejectedValueOnce(new AdapterError('provider', 'Provider answered 500', 500));
      setAdapterForTests(adapter);
      quiet();
      expect((await connect({ key: 'serpapi', fields: { generic_api_key: SECRET } })).status).toBe(500);
      expect(await prisma.appConnection.count({ where: { ownerId: sara } })).toBe(0);
      expect(adapter.dropConnectedAccount.mock.calls).toEqual([[`ca_${tag}`]]);
      // A saved one is never removed
      adapter.dropConnectedAccount.mockClear();
      expect((await connect({ key: 'serpapi', fields: { generic_api_key: SECRET } })).status).toBe(201);
      expect(adapter.dropConnectedAccount).not.toHaveBeenCalled();
    });

    it('opens one account when two taps come at once', async () => {
      const adapter = fake();
      adapter.connectWithKey.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { providerAccountId: `ca_${tag}`, active: true };
      });
      setAdapterForTests(adapter);
      const [one, two] = await Promise.all([connect({ key: 'serpapi', fields: { generic_api_key: SECRET } }), connect({ key: 'serpapi', fields: { generic_api_key: SECRET } })]);
      expect([one.status, two.status].sort()).toEqual([200, 201]);
      expect(adapter.connectWithKey).toHaveBeenCalledTimes(1);
    });

    it('answers by how the App connects: setup says so, one tap works as before, a missing App is not found', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      const setup = await connect({ key: 'buffer' });
      expect(setup.status).toBe(409);
      expect(await setup.json()).toMatchObject({ error: 'needs_setup' });
      expect((await connect({ key: 'gmail' })).status).toBe(201);
      expect(adapter.startConnect).toHaveBeenCalledTimes(1);
      // Fields sent to a one tap App are not used
      expect((await connect({ key: 'slack', fields: { generic_api_key: SECRET } })).status).toBe(201);
      expect(JSON.stringify(adapter.startConnect.mock.calls)).not.toContain(SECRET);
      expect((await connect({ key: 'nothing' })).status).toBe(404);
      expect((await connect({})).status).toBe(400);
      await saveReadyMadeApps({ apps: { serpapi: { enabled: false } } }, boss);
      expect((await connect({ key: 'serpapi', fields: { generic_api_key: SECRET } })).status).toBe(404);
    });

    it('says the provider could not be asked when it cannot say what the App needs', async () => {
      const adapter = fake();
      adapter.providerAppDetail.mockResolvedValue(null as never);
      setAdapterForTests(adapter);
      expect((await connect({ key: 'serpapi', fields: { generic_api_key: SECRET } })).status).toBe(503);
    });

    it('reads how the App connects again once it is its turn: an App that stopped taking a key meanwhile gets no field, and is answered by what it is now', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      const asListed = await prisma.providerApp.findUniqueOrThrow({ where: { key: 'serpapi' }, select: { connect: true, authSchemes: true } });
      // A read of the list saved after the route read the App as a key App, and before this connect's turn came
      const changedTo = async (data: { connect: string; authSchemes: string[] }) => {
        const real = prisma.$transaction.bind(prisma);
        return jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...args: unknown[]) => {
          await prisma.providerApp.update({ where: { key: 'serpapi' }, data });
          return (real as (...a: unknown[]) => unknown)(...args);
        }) as never);
      };
      try {
        let spy = await changedTo({ connect: 'signIn', authSchemes: ['OAUTH2'] });
        const changed = await connect({ key: 'serpapi', fields: { generic_api_key: SECRET } });
        spy.mockRestore();
        expect(changed.status).toBe(409);
        expect(await changed.json()).toEqual({ error: 'app_changed', message: 'This App changed how it connects. Reload and try again.' });
        expect(adapter.connectWithKey).not.toHaveBeenCalled();
        expect(await prisma.appConnection.count({ where: { ownerId: sara, providerToolkit: 'serpapi' } })).toBe(0);
        // One that came to need a one-time setup says so
        await prisma.providerApp.update({ where: { key: 'serpapi' }, data: asListed });
        forget();
        spy = await changedTo({ connect: 'setup', authSchemes: ['OAUTH2'] });
        const setup = await connect({ key: 'serpapi', fields: { generic_api_key: SECRET } });
        spy.mockRestore();
        expect(setup.status).toBe(409);
        expect(await setup.json()).toMatchObject({ error: 'needs_setup' });
        expect(adapter.connectWithKey).not.toHaveBeenCalled();
        // Still a key App: it connects as before
        await prisma.providerApp.update({ where: { key: 'serpapi' }, data: asListed });
        forget();
        expect((await connect({ key: 'serpapi', fields: { generic_api_key: SECRET } })).status).toBe(201);
        expect(adapter.connectWithKey).toHaveBeenCalledTimes(1);
      } finally {
        jest.restoreAllMocks();
        await prisma.providerApp.update({ where: { key: 'serpapi' }, data: asListed });
        forget();
      }
    });
  });

  describe('the short list for older game clients', () => {
    it('is the Apps that connect with one tap or with nothing, plus the person’s own connections, minus the ones turned off', async () => {
      await load();
      asSara();
      await prisma.appConnection.create({ data: { ownerId: sara, connectedById: sara, name: 'SerpApi', serverUrl: 'https://x.example/mcp', authType: 'none', source: 'ready_made', providerToolkit: 'serpapi' } });
      await saveReadyMadeApps({ apps: { slack: { enabled: false }, buffer: { authConfigId: 'ac_1' } } }, boss);
      const list: { key: string; name: string; connectionId: string | null }[] = (await (await listReadyMade(request('/api/me/apps/ready-made'))).json()).apps;
      const keys = list.map((app) => app.key);
      expect(keys).toEqual(expect.arrayContaining(['gmail', 'hackernews', 'buffer', 'serpapi']));
      expect(keys).not.toContain('slack');
      expect(keys).not.toContain('twitter');
      expect(keys).not.toContain('telegram');
      expect(keys).not.toContain('github_mcp');
      expect(list.find((app) => app.key === 'serpapi')?.connectionId).not.toBeNull();
      expect(Object.keys(list[0]).sort()).toEqual(['connectionId', 'key', 'name']);
      expect([...list].map((app) => app.name)).toEqual([...list].map((app) => app.name).sort((a, b) => a.localeCompare(b)));
    });
  });

  describe('what a use costs, and the spending stop', () => {
    async function connected(key: string, fields?: Record<string, string>) {
      const adapter = fake();
      setAdapterForTests(adapter);
      asSara();
      const made = await (await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key, fields } }))).json();
      const grant = (await grantToBrick(sara, made.id, saraBrick)) as { id: string };
      return { adapter, serverId: grant.id };
    }
    const callApp = (serverId: string, tool: string) => runApp(serviceRequest('/api/ready-made/use', { botId: saraBrick, serverId, requesterKey: `sara-${tag}`, tool, arguments: {}, callId: `call-${randomUUID()}` }));
    const withLimits = async (limits: { appUseCeilingMicros: number | null; appUseMemberCeilingMicros: number | null }, body: () => Promise<void>) => {
      const before = await prisma.appSetting.findUnique({ where: { key: 'meter' } });
      try {
        await saveMeterSettings(limits, boss);
        await body();
      } finally {
        if (before) await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: before.value as never } });
        else await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
      }
    };

    beforeEach(async () => {
      await load();
    });

    it('connects an App that needs no sign-in without ever asking for a sign-in setup, reads connected at once, and runs with no account named', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      asSara();
      const first = await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: 'hackernews' } }));
      expect(first.status).toBe(201);
      const made = await first.json();
      expect(made.redirectUrl).toBeUndefined();
      expect(adapter.startConnect).not.toHaveBeenCalled();
      expect(adapter.appLink).toHaveBeenCalledWith({ person: sara, toolkits: ['hackernews'] });
      const row = await prisma.appConnection.findFirstOrThrow({ where: { ownerId: sara, providerToolkit: 'hackernews' } });
      expect(row).toMatchObject({ providerAccountId: null, source: 'ready_made' });
      expect(row.providerConfirmedAt).not.toBeNull();
      // The person's list says connected, not waiting for a sign-in
      const mine = (await (await myAppsRoute(request('/api/me/apps'))).json()).apps as { id: string; connected: boolean; reconnectRequired: boolean }[];
      expect(mine.find((app) => app.id === made.id)).toMatchObject({ connected: true, reconnectRequired: false });
      // Asked again: the same connection, nothing started
      const again = await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: 'hackernews' } }));
      expect(again.status).toBe(200);
      expect((await again.json()).id).toBe(made.id);
      // A sign-in marked lost is put right the same way, with no sign-in page
      await prisma.appConnection.update({ where: { id: made.id }, data: { signInLostAt: new Date(), signInLostStatus: 401 } });
      const fixed = await (await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: 'hackernews' } }))).json();
      expect(fixed).toEqual({ id: made.id });
      expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: made.id } })).signInLostAt).toBeNull();
      expect(adapter.startConnect).not.toHaveBeenCalled();
      // A use names no account, and only for this kind of App
      const grant = (await grantToBrick(sara, made.id, saraBrick)) as { id: string };
      expect((await callApp(grant.id, 'HACKERNEWS_GET_ITEM')).status).toBe(200);
      expect(adapter.use).toHaveBeenCalledWith(expect.objectContaining({ providerAccountId: null, noAccount: true }));
      // Never another App's action through it (with no account named, the provider would answer from the person's own Gmail), alone or in a batch
      adapter.use.mockClear();
      const events = await prisma.meterEvent.count({ where: { personId: sara, kind: 'app_use' } });
      expect(await (await callApp(grant.id, 'GMAIL_FETCH_EMAILS')).json()).toMatchObject({ ok: false, data: { notThisApp: true } });
      const batch = await runApp(
        serviceRequest('/api/ready-made/use', { botId: saraBrick, serverId: grant.id, requesterKey: `sara-${tag}`, tool: 'COMPOSIO_MULTI_EXECUTE_TOOL', arguments: { tools: [{ tool_slug: 'HACKERNEWS_GET_ITEM', arguments: {} }, { tool_slug: 'GMAIL_FETCH_EMAILS', arguments: {} }] }, callId: `call-${randomUUID()}` }),
      );
      expect(await batch.json()).toMatchObject({ ok: false, data: { notThisApp: true } });
      expect(adapter.use).not.toHaveBeenCalled();
      expect(await prisma.meterEvent.count({ where: { personId: sara, kind: 'app_use' } })).toBe(events);
      // A batch of only this App's actions runs; one with no actions in it is the wrapper alone, which is not this App's
      const own = await runApp(
        serviceRequest('/api/ready-made/use', { botId: saraBrick, serverId: grant.id, requesterKey: `sara-${tag}`, tool: 'COMPOSIO_MULTI_EXECUTE_TOOL', arguments: { tools: [{ tool_slug: 'HACKERNEWS_GET_ITEM', arguments: {} }, { tool_slug: 'HACKERNEWS_GET_USER', arguments: {} }] }, callId: `call-${randomUUID()}` }),
      );
      expect(await own.json()).toMatchObject({ ok: true });
      expect(adapter.use).toHaveBeenCalledWith(expect.objectContaining({ tool: 'COMPOSIO_MULTI_EXECUTE_TOOL', noAccount: true }));
      adapter.use.mockClear();
      // The link's own tools inside a batch are not this App's either (its search, its connection steps): refused with the rest
      const withLinkTool = await runApp(
        serviceRequest('/api/ready-made/use', { botId: saraBrick, serverId: grant.id, requesterKey: `sara-${tag}`, tool: 'COMPOSIO_MULTI_EXECUTE_TOOL', arguments: { tools: [{ tool_slug: 'HACKERNEWS_GET_ITEM', arguments: {} }, { tool_slug: 'COMPOSIO_MANAGE_CONNECTIONS', arguments: {} }] }, callId: `call-${randomUUID()}` }),
      );
      expect(await withLinkTool.json()).toMatchObject({ ok: false, data: { notThisApp: true } });
      expect(adapter.use).not.toHaveBeenCalled();
      const empty = await runApp(serviceRequest('/api/ready-made/use', { botId: saraBrick, serverId: grant.id, requesterKey: `sara-${tag}`, tool: 'COMPOSIO_MULTI_EXECUTE_TOOL', arguments: {}, callId: `call-${randomUUID()}` }));
      expect(await empty.json()).toMatchObject({ ok: false, data: { notThisApp: true } });
      expect(adapter.use).not.toHaveBeenCalled();
      // The same through the App's link: another App's action, alone or in a batch, is refused before it is counted or sent; its own runs
      const counted = await prisma.meterEvent.count({ where: { personId: sara, kind: 'app_use' } });
      const viaLink = (name: string, args: Record<string, unknown> = {}) =>
        linkApp(serviceRequest('/api/ready-made/link', { botId: saraBrick, serverId: grant.id, requesterKey: `sara-${tag}`, callId: `call-${randomUUID()}`, message: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } } }));
      for (const [name, args] of [
        ['GMAIL_FETCH_EMAILS', {}],
        ['COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'HACKERNEWS_GET_ITEM', arguments: {} }, { tool_slug: 'GMAIL_FETCH_EMAILS', arguments: {} }] }],
        ['COMPOSIO_MANAGE_CONNECTIONS', {}],
        ['COMPOSIO_WAIT_FOR_CONNECTIONS', {}],
        ['COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'HACKERNEWS_GET_ITEM', arguments: {} }, { tool_slug: 'COMPOSIO_SEARCH_TOOLS', arguments: {} }] }],
      ] as const) {
        const refused = await viaLink(name, args);
        expect(refused.status).toBe(200);
        expect(await refused.text()).toContain('on this App’s list');
      }
      expect(adapter.callLink).not.toHaveBeenCalled();
      expect(await prisma.meterEvent.count({ where: { personId: sara, kind: 'app_use' } })).toBe(counted);
      expect((await viaLink('HACKERNEWS_GET_ITEM')).status).toBe(200);
      expect(adapter.callLink).toHaveBeenCalledTimes(1);
      adapter.callLink.mockClear();
      // The link's two look-ups (find the App's actions, read what one takes), each the whole call, reach the link
      for (const name of ['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_GET_TOOL_SCHEMAS']) {
        const looked = await viaLink(name, { queries: [{ use_case: 'top stories' }] });
        expect(looked.status).toBe(200);
        expect(await looked.text()).not.toContain('on this App’s list');
      }
      expect(adapter.callLink).toHaveBeenCalledTimes(2);
      adapter.callLink.mockClear();
      // The App comes to need a sign-in: the connection made before still names no account, so another App's action is still refused,
      // through the link and as a use
      const asListed = await prisma.providerApp.findUniqueOrThrow({ where: { key: 'hackernews' }, select: { connect: true, authSchemes: true } });
      await prisma.providerApp.update({ where: { key: 'hackernews' }, data: { connect: 'signIn', authSchemes: ['OAUTH2'] } });
      try {
        expect(await (await viaLink('GMAIL_FETCH_EMAILS')).text()).toContain('on this App’s list');
        expect(await (await callApp(grant.id, 'GMAIL_FETCH_EMAILS')).json()).toMatchObject({ ok: false, data: { notThisApp: true } });
        // Its own action is not run with no account either (the provider would pick an account of its own): connect it again, nothing counted
        const before = await prisma.meterEvent.count({ where: { personId: sara, kind: 'app_use' } });
        // Each refusal says to connect it again in Apps, so Apps no longer reads it connected, and nothing of it runs until it is
        const listed = async () => ((await (await myAppsRoute(request('/api/me/apps'))).json()).apps as { id: string; connected: boolean }[]).find((app) => app.id === made.id);
        const confirmedAt = async () => (await prisma.appConnection.findUniqueOrThrow({ where: { id: made.id }, select: { providerConfirmedAt: true } })).providerConfirmedAt;
        expect(await (await callApp(grant.id, 'HACKERNEWS_GET_ITEM')).json()).toMatchObject({ ok: false, data: { signInNeeded: true } });
        expect(await confirmedAt()).toBeNull();
        expect(await listed()).toMatchObject({ connected: false });
        expect(await (await viaLink('HACKERNEWS_GET_ITEM')).text()).toContain('could not be reached');
        await prisma.appConnection.update({ where: { id: made.id }, data: { providerConfirmedAt: new Date() } });
        expect(await (await viaLink('HACKERNEWS_GET_ITEM')).text()).toContain('needs a sign-in');
        expect(await confirmedAt()).toBeNull();
        expect(await listed()).toMatchObject({ connected: false });
        expect(adapter.callLink).not.toHaveBeenCalled();
        expect(adapter.use).not.toHaveBeenCalled();
        expect(await prisma.meterEvent.count({ where: { personId: sara, kind: 'app_use' } })).toBe(before);
        // The link's two look-ups, each the whole call, reach no account: still answered while it does not read connected, so a Brick can find
        // what the App does; an action stays refused, and it still does not read connected
        for (const name of ['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_GET_TOOL_SCHEMAS']) {
          const looked = await viaLink(name, { queries: [{ use_case: 'top stories' }] });
          expect(looked.status).toBe(200);
          expect(await looked.text()).not.toMatch(/could not be reached|needs a sign-in|on this App’s list/);
        }
        expect(adapter.callLink).toHaveBeenCalledTimes(2);
        expect(await (await viaLink('HACKERNEWS_GET_ITEM')).text()).toContain('could not be reached');
        expect(adapter.callLink).toHaveBeenCalledTimes(2);
        expect(adapter.use).not.toHaveBeenCalled();
        expect(await confirmedAt()).toBeNull();
        expect(await listed()).toMatchObject({ connected: false });
        adapter.callLink.mockClear();
        // Connected again: the sign-in starts, for this same connection, and nothing runs until the provider confirms it
        const signIn = await (await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: 'hackernews' } }))).json();
        expect(signIn).toMatchObject({ id: made.id, redirectUrl: 'https://connect.example/sign-in' });
        expect(adapter.startConnect).toHaveBeenCalledTimes(1);
        expect(await prisma.appConnection.findUniqueOrThrow({ where: { id: made.id }, select: { providerAccountId: true, providerConfirmedAt: true } })).toEqual({ providerAccountId: `ca_${tag}`, providerConfirmedAt: null });
        // Asked to connect it again with no refusal first (it still reads confirmed, with no account): the sign-in starts all the same
        await prisma.appConnection.update({ where: { id: made.id }, data: { providerAccountId: null, providerConfirmedAt: new Date() } });
        expect(await listed()).toMatchObject({ connected: true });
        adapter.startConnect.mockClear();
        expect(await (await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: 'hackernews' } }))).json()).toMatchObject({ id: made.id, redirectUrl: 'https://connect.example/sign-in' });
        expect(adapter.startConnect).toHaveBeenCalledTimes(1);
        expect(await prisma.appConnection.findUniqueOrThrow({ where: { id: made.id }, select: { providerAccountId: true } })).toEqual({ providerAccountId: `ca_${tag}` });
      } finally {
        await prisma.providerApp.update({ where: { key: 'hackernews' }, data: asListed });
        // As it was before the App came to need a sign-in, for what follows
        await prisma.appConnection.update({ where: { id: made.id }, data: { providerAccountId: null, providerConfirmedAt: new Date(), signInLostAt: null } });
        adapter.startConnect.mockClear();
      }
      // Another App whose key starts with this one's (one that needs a sign-in): its actions are its own, not this App's, even by the prefix
      await prisma.providerApp.create({ data: { key: 'hackernews_pro', name: 'Hacker News Pro', nameKey: 'hacker news pro', slugKey: 'hackernewspro', blurb: '', categories: [], groups: ['other'], connect: 'signIn', authSchemes: ['OAUTH2'], actionsCount: 1, providerOrder: 9999 } });
      try {
        expect(await (await callApp(grant.id, 'HACKERNEWS_PRO_GET_FEED')).json()).toMatchObject({ ok: false, data: { notThisApp: true } });
        expect(adapter.use).not.toHaveBeenCalled();
        expect(await (await callApp(grant.id, 'HACKERNEWS_GET_USER')).json()).toMatchObject({ ok: true });
        adapter.use.mockClear();
      } finally {
        await prisma.providerApp.deleteMany({ where: { key: 'hackernews_pro' } });
      }
      // The same App added by hand by a super admin (no row on the provider's list, but people can connect it): its actions are its own too
      await saveReadyMadeApps({ apps: { hackernews_pro: { name: 'Hacker News Pro', authConfigId: 'ac_hnpro' } } }, boss);
      try {
        expect(await (await callApp(grant.id, 'HACKERNEWS_PRO_X')).json()).toMatchObject({ ok: false, data: { notThisApp: true } });
        expect(adapter.use).not.toHaveBeenCalled();
        expect(await (await callApp(grant.id, 'HACKERNEWS_GET_USER')).json()).toMatchObject({ ok: true });
        adapter.use.mockClear();
      } finally {
        await saveReadyMadeApps({ apps: { hackernews_pro: null } }, boss);
      }
      // An action on the App's saved list runs even when its name has another prefix
      await prisma.appAction.create({ data: { toolkit: 'hackernews', slug: 'HN_SEARCH_POSTS', title: 'Search posts', heading: 'looksUp', source: 'tag', position: 0 } });
      expect(await (await callApp(grant.id, 'HN_SEARCH_POSTS')).json()).toMatchObject({ ok: true });
      await prisma.appAction.deleteMany({ where: { toolkit: 'hackernews', slug: 'HN_SEARCH_POSTS' } });
    });

    it('runs only the actions on a no-sign-in App’s list: another App’s action that starts with its key is refused, whether or not that App is on the list of Apps yet (orgx__mcp and orgx_mcp_pro)', async () => {
      const own = `zz${tag}__mcp`;
      const other = `zz${tag}_mcp_pro`;
      const compact = (key: string) => key.replace(/[^a-z0-9]+/g, '');
      const prefix = own.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
      await prisma.providerApp.create({ data: { key: own, name: `Zz ${tag} Mcp`, nameKey: `zz ${tag} mcp`, slugKey: compact(own), blurb: '', categories: [], groups: ['other'], connect: 'none', authSchemes: [], actionsCount: 1, providerOrder: 9998 } });
      try {
        const adapter = fake();
        adapter.actions.mockImplementation(async (toolkit: string) => (toolkit === own ? [{ slug: `${prefix}_GET_FEED`, description: null, tags: ['readOnlyHint'], version: null }] : []));
        setAdapterForTests(adapter);
        asSara();
        const made = await (await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: own } }))).json();
        const grant = (await grantToBrick(sara, made.id, saraBrick)) as { id: string };
        // The other App is not on the list of Apps yet (a read of it failed, say): its action is still not run through this one
        expect(await (await callApp(grant.id, `${prefix}_PRO_GET_FEED`)).json()).toMatchObject({ ok: false, data: { notThisApp: true } });
        // Nor one of this App's spelling that its list does not hold; the person reads that it is not on the App's list yet
        const unlisted = await (await callApp(grant.id, `${prefix}_GET_SOMETHING_ELSE`)).json();
        expect(unlisted).toMatchObject({ ok: false, data: { notThisApp: true } });
        expect(unlisted.data.error).toBe('That action isn’t on this App’s list yet, so it wasn’t run.');
        expect(adapter.use).not.toHaveBeenCalled();
        // Once it is on the list, the same
        await prisma.providerApp.create({ data: { key: other, name: `Zz ${tag} Mcp Pro`, nameKey: `zz ${tag} mcp pro`, slugKey: compact(other), blurb: '', categories: [], groups: ['other'], connect: 'signIn', authSchemes: ['OAUTH2'], actionsCount: 1, providerOrder: 9999 } });
        expect(await (await callApp(grant.id, `${prefix}_PRO_GET_FEED`)).json()).toMatchObject({ ok: false, data: { notThisApp: true } });
        expect(adapter.use).not.toHaveBeenCalled();
        // Its own listed action runs, in any case
        expect(await (await callApp(grant.id, `${prefix}_GET_FEED`)).json()).toMatchObject({ ok: true });
        expect(await (await callApp(grant.id, `${prefix}_get_feed`.toLowerCase())).json()).toMatchObject({ ok: true });
      } finally {
        await prisma.appConnection.deleteMany({ where: { ownerId: sara, providerToolkit: own } });
        await prisma.appAction.deleteMany({ where: { toolkit: own } });
        await prisma.appActionCatalog.deleteMany({ where: { toolkit: own } });
        await prisma.providerApp.deleteMany({ where: { key: { in: [own, other] } } });
      }
    });

    it('refuses an action of a no-sign-in App whose list could not be read yet, and says to try again in a moment', async () => {
      const own = `zz${tag}_unread`;
      const prefix = own.toUpperCase();
      await prisma.providerApp.create({ data: { key: own, name: `Zz ${tag} Unread`, nameKey: `zz ${tag} unread`, slugKey: own.replace(/[^a-z0-9]+/g, ''), blurb: '', categories: [], groups: ['other'], connect: 'none', authSchemes: [], actionsCount: 1, providerOrder: 9998 } });
      try {
        const adapter = fake();
        adapter.actions.mockRejectedValue(new Error('provider down'));
        setAdapterForTests(adapter);
        asSara();
        const made = await (await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: own } }))).json();
        const grant = (await grantToBrick(sara, made.id, saraBrick)) as { id: string };
        const refused = await (await callApp(grant.id, `${prefix}_GET_FEED`)).json();
        expect(refused).toMatchObject({ ok: false, data: { notThisApp: true } });
        expect(refused.data.error).toBe('That action isn’t on this App’s list yet, so it wasn’t run. Try again in a moment.');
        expect(adapter.use).not.toHaveBeenCalled();
      } finally {
        await prisma.appConnection.deleteMany({ where: { ownerId: sara, providerToolkit: own } });
        await prisma.appAction.deleteMany({ where: { toolkit: own } });
        await prisma.appActionCatalog.deleteMany({ where: { toolkit: own } });
        await prisma.providerApp.deleteMany({ where: { key: own } });
      }
    });

    it('stops reading a connection made with no account as connected once a read of the list says its App needs a sign-in, and leaves signed-in ones as they are', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      asSara();
      const none = await (await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: 'hackernews' } }))).json();
      const gmail = await (await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: 'gmail' } }))).json();
      await prisma.appConnection.update({ where: { id: gmail.id }, data: { providerConfirmedAt: new Date() } });
      const states = async () => Object.fromEntries(((await (await myAppsRoute(request('/api/me/apps'))).json()).apps as { id: string; connected: boolean }[]).map((app) => [app.id, app.connected]));
      expect(await states()).toMatchObject({ [none.id]: true, [gmail.id]: true });
      // The same list read again changes nothing
      await load(adapter);
      expect(await states()).toMatchObject({ [none.id]: true, [gmail.id]: true });
      // The list now says Hacker News needs a sign-in: the connection made with no account is not signed in to it, and nothing of it runs
      const signIn = everything.map((item) => (keyOf(item) === 'hackernews' ? { ...(item as Record<string, unknown>), no_auth: false, auth_schemes: ['OAUTH2'], composio_managed_auth_schemes: ['OAUTH2'] } : item));
      await load(fake(signIn));
      expect((await resolveApp('hackernews'))?.connect).toBe('signIn');
      expect(await states()).toMatchObject({ [none.id]: false, [gmail.id]: true });
      setAdapterForTests(adapter);
      const grant = (await grantToBrick(sara, none.id, saraBrick)) as { id: string };
      expect((await callApp(grant.id, 'HACKERNEWS_GET_ITEM')).status).not.toBe(200);
      expect(adapter.use).not.toHaveBeenCalled();
      // Connect starts the sign-in for it; the signed-in one is asked again and nothing is started
      expect(await (await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: 'hackernews' } }))).json()).toMatchObject({ id: none.id, redirectUrl: 'https://connect.example/sign-in' });
      adapter.startConnect.mockClear();
      expect(await (await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: 'gmail' } }))).json()).toEqual({ id: gmail.id });
      expect(adapter.startConnect).not.toHaveBeenCalled();
    });

    it('clears only the confirmation a refusing run saw: one made since then is kept', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      asSara();
      const made = await (await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: 'hackernews' } }))).json();
      const grant = (await grantToBrick(sara, made.id, saraBrick)) as { id: string };
      const asListed = await prisma.providerApp.findUniqueOrThrow({ where: { key: 'hackernews' }, select: { connect: true, authSchemes: true } });
      await prisma.providerApp.update({ where: { key: 'hackernews' }, data: { connect: 'signIn', authSchemes: ['OAUTH2'] } });
      // The run reads the connection as it was; by the time it refuses, the connection was confirmed again (a newer confirmation)
      const seen = new Date(Date.now() - 60_000);
      const newer = new Date();
      await prisma.appConnection.update({ where: { id: made.id }, data: { providerConfirmedAt: newer } });
      const real = prisma.appConnection.findFirst.bind(prisma.appConnection);
      const spy = jest.spyOn(prisma.appConnection, 'findFirst').mockImplementation(((args: Parameters<typeof real>[0]) =>
        real(args).then((row) => (row && row.id === made.id && (args?.where as { source?: string } | undefined)?.source === 'ready_made' ? { ...row, providerConfirmedAt: seen } : row))) as unknown as typeof prisma.appConnection.findFirst);
      try {
        expect(await (await callApp(grant.id, 'HACKERNEWS_GET_ITEM')).json()).toMatchObject({ ok: false, data: { signInNeeded: true } });
      } finally {
        spy.mockRestore();
        await prisma.providerApp.update({ where: { key: 'hackernews' }, data: asListed });
      }
      expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: made.id } })).providerConfirmedAt).toEqual(newer);
      expect(adapter.use).not.toHaveBeenCalled();
    });

    it('runs a no-sign-in App’s action only as its list spells it: the other spelling of its prefix is not run, as another App’s may be', async () => {
      const own = `zz${tag}_news`;
      const compact = (key: string) => key.replace(/[^a-z0-9]+/g, '');
      await prisma.providerApp.create({ data: { key: own, name: `Zz ${own}`, nameKey: `zz ${own}`, slugKey: compact(own), blurb: '', categories: [], groups: ['other'], connect: 'none', authSchemes: [], actionsCount: 1, providerOrder: 9998 } });
      const joined = compact(own).toUpperCase();
      try {
        const adapter = fake();
        adapter.actions.mockImplementation(async (toolkit: string) => (toolkit === own ? [{ slug: `ZZ${tag.toUpperCase()}_NEWS_GET_TOP`, description: null, tags: ['readOnlyHint'], version: null }] : []));
        setAdapterForTests(adapter);
        asSara();
        const made = await (await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: own } }))).json();
        const grant = (await grantToBrick(sara, made.id, saraBrick)) as { id: string };
        expect(await (await callApp(grant.id, `ZZ${tag.toUpperCase()}_NEWS_GET_TOP`)).json()).toMatchObject({ ok: true });
        adapter.use.mockClear();
        // The same words with the key's separators taken out: another App (zz…news) may have that name, so it is not run through this one
        expect(await (await callApp(grant.id, `${joined}_GET_TOP`)).json()).toMatchObject({ ok: false, data: { notThisApp: true } });
        expect(adapter.use).not.toHaveBeenCalled();
      } finally {
        await prisma.appConnection.deleteMany({ where: { ownerId: sara, providerToolkit: own } });
        await prisma.appAction.deleteMany({ where: { toolkit: own } });
        await prisma.appActionCatalog.deleteMany({ where: { toolkit: own } });
        await prisma.providerApp.deleteMany({ where: { key: own } });
      }
    });

    it('never saves a sign-in as a key, even for an App that reads as a key App by the time the sign-in starts (its kind changed after the check)', async () => {
      setAdapterForTests(fake());
      const { connectReadyMade } = await import('@/lib/app-adapter/ready-made');
      expect((await resolveApp('serpapi'))?.connect).toBe('key');
      const made = (await connectReadyMade(sara, 'serpapi', 'https://example.test/back')) as { id: string } | null;
      expect(made).not.toBeNull();
      const row = await prisma.appConnection.findUniqueOrThrow({ where: { id: made!.id } });
      expect(row.connectKind).toBe('signIn');
      await prisma.appConnection.deleteMany({ where: { id: made!.id } });
    });

    it('starts no sign-in for an App that came to need a one-time setup after the check, and keeps a connection already signed in', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      const { connectReadyMade } = await import('@/lib/app-adapter/ready-made');
      expect((await resolveApp('buffer'))?.connect).toBe('setup');
      expect(await connectReadyMade(sara, 'buffer', 'https://example.test/back')).toEqual({ needsSetup: true });
      expect(adapter.startConnect).not.toHaveBeenCalled();
      expect(await prisma.appConnection.count({ where: { ownerId: sara, providerToolkit: 'buffer' } })).toBe(0);
      // One signed in before it came to need the setup is answered as it is
      const signedIn = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Buffer', serverUrl: `https://mcp.example/${tag}/buffer`, source: 'ready_made', providerToolkit: 'buffer', providerAccountId: `ca_b_${tag}`, providerConfirmedAt: new Date(), connectKind: 'signIn' } });
      expect(await connectReadyMade(sara, 'buffer', 'https://example.test/back')).toEqual({ id: signedIn.id, redirectUrl: null, created: false });
      // One that is not signed in is not started again
      await prisma.appConnection.update({ where: { id: signedIn.id }, data: { signInLostAt: new Date() } });
      expect(await connectReadyMade(sara, 'buffer', 'https://example.test/back')).toEqual({ needsSetup: true });
      expect(adapter.startConnect).not.toHaveBeenCalled();
    });

    it('reads the setup as saved at the moment of the connect: one taken away after the App was read starts no sign-in with it', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      const { connectReadyMade } = await import('@/lib/app-adapter/ready-made');
      await saveReadyMadeApps({ apps: { buffer: { authConfigId: 'ac_buffer_own' } } }, boss);
      forget();
      expect(await resolveOnApp('buffer')).toMatchObject({ connect: 'signIn', authConfigId: 'ac_buffer_own' });
      const row = await prisma.appSetting.findUniqueOrThrow({ where: { key: 'ready-made-apps' } });
      // A super admin takes the setup away after the connect read the App (with its setup) and before its transaction starts
      const real = prisma.$transaction.bind(prisma);
      const spy = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...args: unknown[]) => {
        await prisma.appSetting.update({ where: { key: 'ready-made-apps' }, data: { value: { apps: {} } } });
        return (real as (...a: unknown[]) => unknown)(...args);
      }) as never);
      try {
        expect(await connectReadyMade(sara, 'buffer', 'https://example.test/back')).toEqual({ needsSetup: true });
        expect(adapter.startConnect).not.toHaveBeenCalled();
        spy.mockRestore();
        // Put back: the connect starts the sign-in through that setup, as a setup connection
        await prisma.appSetting.update({ where: { key: 'ready-made-apps' }, data: { value: row.value as object } });
        const made = (await connectReadyMade(sara, 'buffer', 'https://example.test/back')) as { id: string };
        expect(JSON.stringify(adapter.startConnect.mock.calls[0])).toContain('ac_buffer_own');
        expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: made.id } })).connectKind).toBe('setup');
      } finally {
        spy.mockRestore();
        await saveReadyMadeApps({ apps: { buffer: null } }, boss);
        forget();
      }
    });

    it('never confirms a connection with no account for an App the list says needs a sign-in, even when the App read before said it needed none', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      const { connectReadyMade } = await import('@/lib/app-adapter/ready-made');
      // What the connect reads first (no sign-in, kept by this process), and the list as a read of it saved it a moment later (a sign-in)
      keepProviderRowsForTests(60_000);
      expect((await resolveOnApp('hackernews'))?.connect).toBe('none');
      const asListed = await prisma.providerApp.findUniqueOrThrow({ where: { key: 'hackernews' }, select: { connect: true, authSchemes: true } });
      await prisma.providerApp.update({ where: { key: 'hackernews' }, data: { connect: 'signIn', authSchemes: ['OAUTH2'] } });
      try {
        expect((await resolveOnApp('hackernews'))?.connect).toBe('none');
        const made = (await connectReadyMade(sara, 'hackernews', 'https://example.test/back')) as { id: string; redirectUrl: string | null };
        expect(made.redirectUrl).toBe('https://connect.example/sign-in');
        expect(adapter.startConnect).toHaveBeenCalledTimes(1);
        expect(await prisma.appConnection.findUniqueOrThrow({ where: { id: made.id }, select: { providerAccountId: true, providerConfirmedAt: true, connectKind: true } })).toEqual({ providerAccountId: `ca_${tag}`, providerConfirmedAt: null, connectKind: 'signIn' });
      } finally {
        keepProviderRowsForTests(0);
        await prisma.providerApp.update({ where: { key: 'hackernews' }, data: asListed });
      }
    });

    it('reads from the database whether the App still needs no sign-in before a connection with no account runs: one this process kept never runs it once the App needs one', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      asSara();
      const made = await (await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: 'hackernews' } }))).json();
      const grant = (await grantToBrick(sara, made.id, saraBrick)) as { id: string };
      // This process keeps "no sign-in"; the list as a read saved it since says a sign-in
      keepProviderRowsForTests(60_000);
      expect((await resolveApp('hackernews'))?.connect).toBe('none');
      const asListed = await prisma.providerApp.findUniqueOrThrow({ where: { key: 'hackernews' }, select: { connect: true, authSchemes: true } });
      await prisma.providerApp.update({ where: { key: 'hackernews' }, data: { connect: 'signIn', authSchemes: ['OAUTH2'] } });
      const counted = await prisma.meterEvent.count({ where: { personId: sara, kind: 'app_use' } });
      try {
        expect((await resolveApp('hackernews'))?.connect).toBe('none');
        // As a use
        expect(await (await callApp(grant.id, 'HACKERNEWS_GET_ITEM')).json()).toMatchObject({ ok: false, data: { signInNeeded: true } });
        // And through the link (read connected again, as a refusal clears it)
        await prisma.appConnection.update({ where: { id: made.id }, data: { providerConfirmedAt: new Date() } });
        const link = await linkApp(serviceRequest('/api/ready-made/link', { botId: saraBrick, serverId: grant.id, requesterKey: `sara-${tag}`, callId: `call-${randomUUID()}`, message: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'HACKERNEWS_GET_ITEM', arguments: {} } } }));
        expect(await link.text()).toContain('needs a sign-in');
        expect(adapter.use).not.toHaveBeenCalled();
        expect(adapter.callLink).not.toHaveBeenCalled();
        expect(await prisma.meterEvent.count({ where: { personId: sara, kind: 'app_use' } })).toBe(counted);
      } finally {
        keepProviderRowsForTests(0);
        await prisma.providerApp.update({ where: { key: 'hackernews' }, data: asListed });
      }
    });

    it('prices an App on the person’s own key at the own rate and a managed App at the managed rate', async () => {
      const own = await connected('serpapi', { generic_api_key: SECRET });
      expect((await callApp(own.serverId, 'SERPAPI_GET_RESULTS')).status).toBe(200);
      const managed = await connected('slack');
      expect((await callApp(managed.serverId, 'SLACK_LIST_CHANNELS')).status).toBe(200);
      const events = await prisma.meterEvent.findMany({ where: { personId: sara, kind: 'app_use' }, orderBy: { recordedAt: 'asc' } });
      expect(events).toHaveLength(2);
      expect(events[0].detail).toMatchObject({ toolkit: 'serpapi', tier: 'own', ownAuth: true, capExempt: true });
      expect(events[0]).toMatchObject({ costMicros: BigInt(400), payerKind: 'universe' });
      expect(events[1].detail).toMatchObject({ toolkit: 'slack', tier: 'managed_listed', ownAuth: false });
      expect((events[1].detail as Record<string, unknown>).capExempt).toBeUndefined();
      expect(events[1]).toMatchObject({ costMicros: BigInt(2_100) });
      expect(JSON.stringify(events, (_key, value) => (typeof value === 'bigint' ? value.toString() : value))).not.toContain(SECRET);
    });

    it('prices an App on a super admin’s own sign-in setup at the own rate', async () => {
      await saveReadyMadeApps({ apps: { slack: { authConfigId: 'ac_own' } } }, boss);
      const own = await connected('slack');
      await callApp(own.serverId, 'SLACK_LIST_CHANNELS');
      const event = await prisma.meterEvent.findFirstOrThrow({ where: { personId: sara, kind: 'app_use' } });
      expect(event.detail).toMatchObject({ tier: 'own', ownAuth: true });
      expect((event.detail as Record<string, unknown>).capExempt).toBeUndefined();
      expect((await prisma.appConnection.findFirstOrThrow({ where: { ownerId: sara, providerToolkit: 'slack' } })).connectKind).toBe('setup');
    });

    it('prices a connection by how it was made: a setup put in place or taken away later does not change it', async () => {
      // Made on the managed sign-in, before a super admin's own setup
      const managed = await connected('slack');
      await saveReadyMadeApps({ apps: { slack: { authConfigId: 'ac_own' } } }, boss);
      forget();
      await callApp(managed.serverId, 'SLACK_LIST_CHANNELS');
      // Made through a super admin's own setup, which is then taken away
      await saveReadyMadeApps({ apps: { linear: { authConfigId: 'ac_lin' } } }, boss);
      forget();
      const own = await connected('linear');
      expect((await prisma.appConnection.findFirstOrThrow({ where: { ownerId: sara, providerToolkit: 'linear' } })).connectKind).toBe('setup');
      await saveReadyMadeApps({ apps: { linear: null } }, boss);
      forget();
      await callApp(own.serverId, 'LINEAR_LIST_ISSUES');
      const events = await prisma.meterEvent.findMany({ where: { personId: sara, kind: 'app_use' }, orderBy: { recordedAt: 'asc' } });
      expect(events.map((event) => [(event.detail as { toolkit: string }).toolkit, (event.detail as { ownAuth: boolean }).ownAuth])).toEqual([
        ['slack', false],
        ['linear', true],
      ]);
    });

    it('gives a connection the release before wrote with no kind its kind on its first use, by the migration’s rule, and keeps its price when the setup goes', async () => {
      const managed = await connected('slack');
      await prisma.appConnection.updateMany({ where: { ownerId: sara, providerToolkit: 'slack' }, data: { connectKind: null } });
      // A super admin's setup stands at its first use: a setup connection from then on, at the own rate
      await saveReadyMadeApps({ apps: { slack: { authConfigId: 'ac_own' } } }, boss);
      forget();
      await callApp(managed.serverId, 'SLACK_LIST_CHANNELS');
      expect((await prisma.appConnection.findFirstOrThrow({ where: { ownerId: sara, providerToolkit: 'slack' } })).connectKind).toBe('setup');
      // The setup is taken away: its price does not move
      await saveReadyMadeApps({ apps: { slack: null } }, boss);
      forget();
      await callApp(managed.serverId, 'SLACK_LIST_CHANNELS');
      const events = await prisma.meterEvent.findMany({ where: { personId: sara, kind: 'app_use' }, orderBy: { recordedAt: 'asc' } });
      expect(events.map((event) => (event.detail as { ownAuth: boolean }).ownAuth)).toEqual([true, true]);
    });

    it('never stops an App on the person’s own key at the month’s limit, still meters it, and does not eat the room of others', async () => {
      const own = await connected('serpapi', { generic_api_key: SECRET });
      await withLimits({ appUseCeilingMicros: 0, appUseMemberCeilingMicros: 0 }, async () => {
        for (let i = 0; i < 3; i += 1) expect(await (await callApp(own.serverId, 'SERPAPI_GET_RESULTS')).json()).toEqual({ ok: true, data: { fine: true } });
        expect(own.adapter.use).toHaveBeenCalledTimes(3);
        expect(await prisma.meterEvent.count({ where: { personId: sara, kind: 'app_use' } })).toBe(3);
        // The same limits do stop a managed App
        const managed = await connected('slack');
        expect(await (await callApp(managed.serverId, 'SLACK_LIST_CHANNELS')).json()).toMatchObject({ ok: false, data: { stopped: true } });
        expect(managed.adapter.use).not.toHaveBeenCalled();
      });
      // The own-key uses are not counted toward a limit: a limit of exactly one managed use still lets it through after three own-key uses
      await withLimits({ appUseCeilingMicros: 2_100, appUseMemberCeilingMicros: 2_100 }, async () => {
        const managed = await connected('slack');
        expect(await (await callApp(managed.serverId, 'SLACK_LIST_CHANNELS')).json()).toEqual({ ok: true, data: { fine: true } });
      });
    });

    it('keeps a connection made with a key exempt and at the own rate when the App later turns into a sign-in one (and the reverse)', async () => {
      const own = await connected('serpapi', { generic_api_key: SECRET });
      expect((await prisma.appConnection.findFirstOrThrow({ where: { ownerId: sara, providerToolkit: 'serpapi' } })).connectKind).toBe('key');
      const managed = await connected('slack');
      expect((await prisma.appConnection.findFirstOrThrow({ where: { ownerId: sara, providerToolkit: 'slack' } })).connectKind).toBe('signIn');
      // The provider's list changes how each connects, after the people connected
      await prisma.providerApp.update({ where: { key: 'serpapi' }, data: { connect: 'signIn' } });
      await prisma.providerApp.update({ where: { key: 'slack' }, data: { connect: 'key' } });
      forget();
      await withLimits({ appUseCeilingMicros: 0, appUseMemberCeilingMicros: 0 }, async () => {
        // The key one is still never stopped, still priced at the own rate
        expect(await (await callApp(own.serverId, 'SERPAPI_GET_RESULTS')).json()).toEqual({ ok: true, data: { fine: true } });
        // The sign-in one is still under the limits
        expect(await (await callApp(managed.serverId, 'SLACK_LIST_CHANNELS')).json()).toMatchObject({ ok: false, data: { stopped: true } });
      });
      const event = await prisma.meterEvent.findFirstOrThrow({ where: { personId: sara, kind: 'app_use' } });
      expect(event.detail).toMatchObject({ toolkit: 'serpapi', tier: 'own', ownAuth: true, capExempt: true });
      // A connection that recorded no kind (made by the release before, while both ran) was a sign-in: it never becomes a key one because the App is one now
      await prisma.appConnection.updateMany({ where: { ownerId: sara, providerToolkit: 'slack' }, data: { connectKind: null } });
      forget();
      await withLimits({ appUseCeilingMicros: 0, appUseMemberCeilingMicros: 0 }, async () => {
        expect(await (await callApp(managed.serverId, 'SLACK_LIST_CHANNELS')).json()).toMatchObject({ ok: false, data: { stopped: true } });
      });
      await withLimits({ appUseCeilingMicros: 1_000_000_000, appUseMemberCeilingMicros: 1_000_000_000 }, async () => {
        expect(await (await callApp(managed.serverId, 'SLACK_LIST_CHANNELS')).json()).toMatchObject({ ok: true });
      });
      const last = await prisma.meterEvent.findFirstOrThrow({ where: { personId: sara, kind: 'app_use', detail: { path: ['toolkit'], equals: 'slack' } }, orderBy: { recordedAt: 'desc' } });
      expect(last.detail).toMatchObject({ toolkit: 'slack', tier: 'managed_listed', ownAuth: false });
    });

    it('records how a connection was made on a connect, and again on a reconnect', async () => {
      await connected('hackernews');
      expect((await prisma.appConnection.findFirstOrThrow({ where: { ownerId: sara, providerToolkit: 'hackernews' } })).connectKind).toBe('none');
      await prisma.appConnection.updateMany({ where: { ownerId: sara, providerToolkit: 'hackernews' }, data: { connectKind: null, signInLostAt: new Date() } });
      await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: 'hackernews' } }));
      expect((await prisma.appConnection.findFirstOrThrow({ where: { ownerId: sara, providerToolkit: 'hackernews' } })).connectKind).toBe('none');
    });

    it('gives connections from before the kind was kept the kind they were priced by then (the migration)', async () => {
      const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261202120000_provider_apps/migration.sql'), 'utf8');
      const backfill = sql.slice(sql.lastIndexOf('UPDATE "app_connections" c SET "connect_kind"'));
      await saveReadyMadeApps({ apps: { linear: { authConfigId: 'ac_lin' }, notion: { name: 'Notes' } } }, boss);
      // Run inside a transaction that is rolled back: the statement touches every connection, and other suites share this database
      class Rollback extends Error {
        constructor(readonly kinds: Record<string, string | null>) {
          super('rollback');
        }
      }
      const kinds = await prisma
        .$transaction(async (tx) => {
          const made = (toolkit: string, connectKind: string | null) =>
            tx.appConnection.create({ data: { ownerId: sara, name: toolkit, serverUrl: `https://example.test/${toolkit}`, source: 'ready_made', providerToolkit: toolkit, connectKind } });
          const rows = [await made('slack', null), await made('linear', null), await made('notion', null), await made('serpapi', 'key')];
          rows.push(await tx.appConnection.create({ data: { ownerId: sara, name: 'Mine', serverUrl: 'https://example.test/mine', source: 'link' } }));
          await tx.$executeRawUnsafe(backfill);
          const read = await tx.appConnection.findMany({ where: { id: { in: rows.map((row) => row.id) } } });
          throw new Rollback(Object.fromEntries(read.map((row) => [row.name, row.connectKind])));
        })
        .then(
          () => null,
          (error: unknown) => {
            if (error instanceof Rollback) return error.kinds;
            throw error;
          },
        );
      expect(kinds).toEqual({ slack: 'signIn', linear: 'setup', notion: 'signIn', serpapi: 'key', Mine: null });
      // Nothing of it was kept
      expect(await prisma.appConnection.count({ where: { ownerId: sara, serverUrl: { startsWith: 'https://example.test/' } } })).toBe(0);
    });

    describe('an App that needs no sign-in', () => {
      it('stays one with a setup saved for it: it connects with no sign-in started, and is not priced as an own sign-in', async () => {
        await load();
        await saveReadyMadeApps({ apps: { hackernews: { authConfigId: 'ac_stray' } } }, boss);
        forget();
        expect((await resolveApp('hackernews'))).toMatchObject({ connect: 'none', authConfigId: null });
        const adapter = fake();
        setAdapterForTests(adapter);
        asSara();
        const made = await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: 'hackernews' } }));
        expect(made.status).toBe(201);
        expect(adapter.startConnect).not.toHaveBeenCalled();
        expect((await directoryPage({ ownerId: sara, q: 'hackernews' })).apps[0]).toMatchObject({ key: 'hackernews', connect: 'none' });
      });

      it('refuses a sign-in setup for it by hand, in plain words, and saves nothing; another App is still accepted', async () => {
        await load();
        asBoss();
        const refused = await adminPut(request('/api/admin/ready-made-apps', { method: 'PUT', body: { apps: { hackernews: { authConfigId: 'ac_1' }, gmail: { authConfigId: 'ac_2' } } } }));
        expect(refused.status).toBe(400);
        expect(await refused.json()).toMatchObject({ error: 'no_setup_needed', message: expect.stringContaining('no sign-in'), apps: ['hackernews'] });
        expect(await prisma.appSetting.findUnique({ where: { key: 'ready-made-apps' } })).toBeNull();
        expect((await adminPut(request('/api/admin/ready-made-apps', { method: 'PUT', body: { apps: { hackernews: { name: 'HN' }, gmail: { authConfigId: 'ac_2' } } } }))).status).toBe(200);
      });

      it('cannot be set up with "Save and test", and the setup page says it cannot', async () => {
        await load();
        setAdapterForTests(fake());
        await expect(saveSetup({ key: 'hackernews', clientId: 'c', clientSecret: CLIENT_SECRET, userId: boss })).rejects.toMatchObject({ code: 'not_possible' });
        const { setupInfo } = await import('@/lib/provider-apps/setup');
        expect(await setupInfo('hackernews')).toMatchObject({ canSetUp: false });
      });
    });

    describe('when the check of the limits itself fails', () => {
      const failTheCheck = () => {
        const real = prisma.$transaction.bind(prisma);
        const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((...args: unknown[]) => (String(args[0]).includes('app-use:cap') ? Promise.reject(new Error('books down')) : (real as (...a: unknown[]) => unknown)(...args))) as never);
        spied.push(spy);
      };

      it('says Apps are busy, not that the limit was reached, on a use and on a link; nothing runs, and asking again works', async () => {
        quiet();
        const managed = await connected('slack');
        failTheCheck();
        const use = await (await callApp(managed.serverId, 'SLACK_LIST_CHANNELS')).json();
        expect(use).toMatchObject({ ok: false, data: { busy: true, error: expect.stringContaining('busy') } });
        expect(JSON.stringify(use)).not.toMatch(/limit|stopped/i);
        expect(managed.adapter.use).not.toHaveBeenCalled();
        const link = await linkApp(serviceRequest('/api/ready-made/link', { botId: saraBrick, serverId: managed.serverId, requesterKey: `sara-${tag}`, callId: `call-${randomUUID()}`, message: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'SLACK_LIST_CHANNELS', arguments: {} } } }));
        const text = JSON.stringify(await link.json());
        expect(text).toContain('busy');
        expect(text).not.toMatch(/limit/i);
        expect(managed.adapter.callLink).not.toHaveBeenCalled();
        // The month's limit still has its own words, and a limit of 0 says paused rather than promise a date
        jest.restoreAllMocks();
        await withLimits({ appUseCeilingMicros: 1, appUseMemberCeilingMicros: 1 }, async () => {
          expect(await (await callApp(managed.serverId, 'SLACK_LIST_CHANNELS')).json()).toMatchObject({ ok: false, data: { stopped: true, error: expect.stringContaining('allowance') } });
        });
        await withLimits({ appUseCeilingMicros: 0, appUseMemberCeilingMicros: 0 }, async () => {
          expect(await (await callApp(managed.serverId, 'SLACK_LIST_CHANNELS')).json()).toMatchObject({ ok: false, data: { stopped: true, error: expect.stringContaining('are off right now') } });
        });
        expect(await (await callApp(managed.serverId, 'SLACK_LIST_CHANNELS')).json()).toEqual({ ok: true, data: { fine: true } });
      });
    });
  });

  describe('what a Brick may offer in chat', () => {
    it('is the person’s own Apps and at most 20 popular ones (or the first matches), never the whole list', async () => {
      const many = Array.from({ length: 60 }, (_, index) => ({ slug: `filler${index}`, name: `Filler ${index}`, auth_schemes: ['OAUTH2'], composio_managed_auth_schemes: ['OAUTH2'], no_auth: false, meta: { categories: [{ name: 'email' }], tools_count: 3, description: 'x' } }));
      await load(fake([...items, ...many]));
      asSara();
      const offered = await readyMadeToOffer(['serpapi']);
      expect(offered.length).toBeLessThanOrEqual(21);
      expect(offered[0]).toMatchObject({ key: 'serpapi', enabled: true });
      // Their own, and 20 more that may include it again: 20 or 21 in all, out of 90 Apps
      expect(offered.length).toBeGreaterThanOrEqual(20);
      // Apps that need a setup are not offered; popular ones come first
      expect(offered.map((app) => app.key)).not.toContain('buffer');
      expect(offered.map((app) => app.key)).toContain('gmail');
      const found = await readyMadeToOffer([], 'filler 1');
      // Something is found (an empty answer would pass the checks below), and the App named exactly so is in it
      expect(found.length).toBeGreaterThan(0);
      expect(found.map((app) => app.key)).toContain('filler1');
      expect(found.length).toBeLessThanOrEqual(20);
      expect(found.every((app) => /^filler \d*1\d*$|^filler 1/i.test(app.name))).toBe(true);
      // One a super admin turned off is not offered, and an own one that is off is marked so
      await saveReadyMadeApps({ apps: { gmail: { enabled: false } } }, boss);
      expect((await readyMadeToOffer(['gmail'])).find((app) => app.key === 'gmail')).toMatchObject({ enabled: false });
      expect((await readyMadeToOffer([])).map((app) => app.key)).not.toContain('gmail');
    });
  });

  describe('logos', () => {
    const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
    const answer = (body: Uint8Array, type: string, extra: Record<string, string> = {}) => new Response(body as never, { status: 200, headers: { 'content-type': type, ...extra } });

    beforeEach(async () => {
      await load();
    });

    it('gives a logo from the provider’s logo host, a picture only, from Orbit’s own copy', async () => {
      const fetcher = jest.fn(async () => answer(png, 'image/png'));
      const logo = await logoOf('gmail', fetcher as never);
      expect(logo).toEqual({ bytes: png, contentType: 'image/png' });
      expect(fetcher).toHaveBeenCalledWith('https://logos.composio.dev/api/gmail', expect.objectContaining({ redirect: 'manual' }));
    });

    it('refuses a page, a script, a huge file, an empty one, an App with no logo and a key that is not one', async () => {
      expect(await logoOf('gmail', (async () => answer(png, 'text/html')) as never)).toBeNull();
      expect(await logoOf('gmail', (async () => answer(png, 'application/javascript')) as never)).toBeNull();
      expect(await logoOf('gmail', (async () => answer(new Uint8Array(LOGO_MAX_BYTES + 1), 'image/png')) as never)).toBeNull();
      expect(await logoOf('gmail', (async () => answer(png, 'image/png', { 'content-length': String(LOGO_MAX_BYTES + 1) })) as never)).toBeNull();
      expect(await logoOf('gmail', (async () => answer(new Uint8Array(), 'image/png')) as never)).toBeNull();
      expect(await logoOf('gmail', (async () => new Response('x', { status: 500 })) as never)).toBeNull();
      expect(await logoOf('nothing', (async () => answer(png, 'image/png')) as never)).toBeNull();
      expect(await logoOf('../etc', (async () => answer(png, 'image/png')) as never)).toBeNull();
      await prisma.providerApp.update({ where: { key: 'slack' }, data: { logoUrl: null } });
      forget();
      expect(await logoOf('slack', (async () => answer(png, 'image/png')) as never)).toBeNull();
    });

    it('does not keep an App "not found" that was read before a refresh that came while it was asked', async () => {
      await load();
      keepProviderRowsForTests(60_000);
      const real = prisma.providerAppSync.findUnique.bind(prisma.providerAppSync);
      let calls = 0;
      // The second look at the list (is it read at all?) comes after a refresh in this process
      const spy = jest.spyOn(prisma.providerAppSync, 'findUnique').mockImplementation(((args: never) => {
        calls += 1;
        if (calls === 2) forgetProviderRows();
        return real(args);
      }) as never);
      try {
        expect(await resolveApp('zzlate')).toBeNull();
        expect(calls).toBe(2);
        spy.mockRestore();
        const row = await prisma.providerApp.findUniqueOrThrow({ where: { key: 'gmail' } });
        await prisma.providerApp.create({ data: { ...row, key: 'zzlate', name: 'Zz Late', nameKey: 'zz late', slugKey: 'zzlate' } });
        expect(await resolveApp('zzlate')).not.toBeNull();
      } finally {
        spy.mockRestore();
        keepProviderRowsForTests(0);
      }
    });

    it('lets go of an answer it does not use (wrong type, too big, a failure, a redirect), so its connection is not held', async () => {
      const cases: [number, Record<string, string>][] = [
        [200, { 'content-type': 'text/html' }],
        [200, { 'content-type': 'image/png', 'content-length': String(LOGO_MAX_BYTES + 1) }],
        [404, {}],
        [503, {}],
        [302, { location: 'http://plain.example/x.png' }],
      ];
      for (const [status, headers] of cases) {
        let cancelled = false;
        const body = new ReadableStream({ pull: () => undefined, cancel: () => void (cancelled = true) });
        const fetcher = jest.fn(async () => new Response(status === 302 ? null : body, { status, headers }));
        if (status === 302) {
          // A redirect has no body to hold; its follow-up is refused for being http
          expect(await logoOf('gmail', fetcher as never)).toBeNull();
        } else {
          await logoResult('gmail', fetcher as never);
          expect(cancelled).toBe(true);
        }
        forget();
      }
    });

    it('never goes to a host that is not the logo host, even if the row says so', async () => {
      await prisma.providerApp.update({ where: { key: 'slack' }, data: { logoUrl: 'https://evil.example/logo.png' } });
      await prisma.providerApp.update({ where: { key: 'linear' }, data: { logoUrl: 'http://logos.composio.dev/api/linear' } });
      forget();
      const fetcher = jest.fn(async () => answer(png, 'image/png'));
      expect(await logoOf('slack', fetcher as never)).toBeNull();
      expect(await logoOf('linear', fetcher as never)).toBeNull();
      expect(fetcher).not.toHaveBeenCalled();
    });

    it('follows a redirect only to a public https address, a few hops', async () => {
      // Public addresses pass the guard here without a name look-up, so the hops themselves are what is measured
      mockOutbound.check = async (url: string) => ({ allowed: isAllowedServerUrl(url) });
      try {
        let hops = 0;
        const endless = jest.fn(async () => {
          hops += 1;
          return new Response(null, { status: 302, headers: { location: `https://cdn.example/${hops}` } });
        });
        expect(await logoOf('gmail', endless as never)).toBeNull();
        // The first address and three hops after it, then it stops
        expect(hops).toBe(4);
        forget();
        // Two hops to a picture: followed, and the picture is used
        let step = 0;
        const twoHops = jest.fn(async () => (++step < 3 ? new Response(null, { status: 302, headers: { location: `https://cdn.example/${step}` } }) : answer(png, 'image/png')));
        expect(await logoOf('gmail', twoHops as never)).toEqual({ bytes: png, contentType: 'image/png' });
        forget();
        // An https address that is private is refused by the guard itself (not only for being http)
        for (const location of ['https://127.0.0.1/secret.png', 'https://10.0.0.5/secret.png', 'https://[::1]/secret.png']) {
          const toInternal = jest.fn(async () => new Response(null, { status: 302, headers: { location } }));
          expect(await logoOf('gmail', toInternal as never)).toBeNull();
          expect(toInternal).toHaveBeenCalledTimes(1);
          forget();
        }
      } finally {
        mockOutbound.check = null;
      }
    });
  });

  describe('money and posting Apps ask first, in the saved list of actions', () => {
    it('saves a read-only tagged charge as one that asks, in a money App, and leaves a plain look-up alone', async () => {
      await load();
      const adapter = fake();
      adapter.actions.mockResolvedValue([
        { slug: 'STRIPE_GET_CHARGE', description: null, tags: ['readOnlyHint'], version: null },
        { slug: 'STRIPE_GET_BALANCE', description: null, tags: ['readOnlyHint'], version: null },
        { slug: 'STRIPE_CREATE_REFUND', description: null, tags: ['createHint'], version: null },
      ]);
      setAdapterForTests(adapter);
      expect(await refreshAppActions('stripe')).toBe(true);
      const saved = Object.fromEntries((await prisma.appAction.findMany({ where: { toolkit: 'stripe' } })).map((row) => [row.slug, row.heading]));
      expect(saved).toEqual({ STRIPE_GET_CHARGE: 'changesThings', STRIPE_GET_BALANCE: 'looksUp', STRIPE_CREATE_REFUND: 'changesThings' });
      adapter.actions.mockResolvedValue([{ slug: 'TWITTER_GET_POST', description: null, tags: ['readOnlyHint'], version: null }]);
      expect(await refreshAppActions('twitter')).toBe(true);
      expect((await prisma.appAction.findFirstOrThrow({ where: { toolkit: 'twitter' } })).heading).toBe('changesThings');
    });
  });

  describe('review follow-ups', () => {
    const stripeActions = [
      { slug: 'STRIPE_GET_CHARGE', description: null, tags: ['readOnlyHint'], version: null },
      { slug: 'STRIPE_GET_BALANCE', description: null, tags: ['readOnlyHint'], version: null },
    ];
    const headings = async () => Object.fromEntries((await prisma.appAction.findMany({ where: { toolkit: 'stripe' } })).map((row) => [row.slug, row.heading]));

    it('saves nothing of a money App while the list of Apps does not hold it, and the right headings once it does', async () => {
      quiet();
      const adapter = fake();
      adapter.actions.mockResolvedValue(stripeActions);
      // The list of Apps was read, but without it (a list that never read is read first, and holds it)
      await load(fake(everything.filter((item) => keyOf(item) !== 'stripe')));
      setAdapterForTests(adapter);
      expect(await refreshAppActions('stripe')).toBe(false);
      expect(await prisma.appAction.count({ where: { toolkit: 'stripe' } })).toBe(0);
      expect((await prisma.appActionCatalog.findUniqueOrThrow({ where: { toolkit: 'stripe' } })).refreshedAt).toBeNull();
      // The list arrives (and the wait after the failed read is over): the next read saves them with the money rule
      await load(adapter);
      await prisma.appActionCatalog.update({ where: { toolkit: 'stripe' }, data: { retryAfter: null } });
      expect(await refreshAppActions('stripe')).toBe(true);
      expect(await headings()).toEqual({ STRIPE_GET_CHARGE: 'changesThings', STRIPE_GET_BALANCE: 'looksUp' });
    });

    it('saves a money App’s actions with the money rule on the first read, when the list of Apps was never read before (it is read first)', async () => {
      const adapter = fake();
      adapter.actions.mockResolvedValue(stripeActions);
      setAdapterForTests(adapter);
      expect(await refreshAppActions('stripe')).toBe(true);
      expect(await headings()).toEqual({ STRIPE_GET_CHARGE: 'changesThings', STRIPE_GET_BALANCE: 'looksUp' });
    });

    it('saves the whole list when one App has text the database refuses (NUL) or a count past what it keeps', async () => {
      const bad = { slug: 'zzbadtext', name: 'Bad\u0000 Text', auth_schemes: ['OAUTH2'], composio_managed_auth_schemes: ['OAUTH2'], no_auth: false, meta: { description: 'Has\u0000 a NUL', categories: [{ name: 'pay\u0000ment' }], tools_count: 3_000_000_000 } };
      const { outcome } = await load(fake([...everything, bad]));
      expect(outcome.status).toBe('refreshed');
      expect(await prisma.providerApp.findUniqueOrThrow({ where: { key: 'zzbadtext' } })).toMatchObject({ name: 'Bad Text', blurb: 'Has a NUL', categories: ['payment'], groups: ['money'], actionsCount: 0 });
      expect(await prisma.providerApp.count()).toBe(everything.length + 1 - everything.filter((item) => keyOf(item) === 'composio').length);
    });

    it('saves the whole list when one App has half of a character on its own (a lone surrogate) in its text', async () => {
      const bad = { slug: 'zzhalfchar', name: 'Half\uD83D Char', auth_schemes: ['OAUTH2'], composio_managed_auth_schemes: ['OAUTH2'], no_auth: false, meta: { description: 'Cut\uDE00 here', categories: [{ name: 'pay\uD83Dment' }, 'payment'] } };
      const { outcome } = await load(fake([...everything, bad]));
      expect(outcome.status).toBe('refreshed');
      expect(await prisma.providerApp.findUniqueOrThrow({ where: { key: 'zzhalfchar' } })).toMatchObject({ name: 'Half\uFFFD Char', blurb: 'Cut\uFFFD here', categories: ['pay\uFFFDment', 'payment'], groups: ['money'] });
      expect(await prisma.providerApp.count()).toBe(everything.length + 1 - everything.filter((item) => keyOf(item) === 'composio').length);
    });

    it('shows the twin the list still holds, not one it dropped', async () => {
      await load();
      expect((await prisma.providerApp.findUniqueOrThrow({ where: { key: 'github_mcp' } })).duplicateOf).toBe('github');
      await load(fake(everything.filter((item) => keyOf(item) !== 'github')));
      expect((await prisma.providerApp.findUniqueOrThrow({ where: { key: 'github' } })).missingSince).not.toBeNull();
      expect((await prisma.providerApp.findUniqueOrThrow({ where: { key: 'github_mcp' } })).duplicateOf).toBeNull();
      expect((await prisma.providerApp.findUniqueOrThrow({ where: { key: 'github' } })).duplicateOf).toBe('github_mcp');
    });

    it('tells whoever asked for an App that needed a setup once the list says it no longer does', async () => {
      await load();
      expect(await askForSetup(sara, 'buffer')).toEqual({ asked: true });
      const asked = () => prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'buffer', personId: sara } });
      expect((await asked()).readyAt).toBeNull();
      // The provider now signs people in to it itself
      const managed = everything.map((item) => (keyOf(item) === 'buffer' ? { ...(item as object), composio_managed_auth_schemes: ['OAUTH2'] } : item));
      await load(fake(managed));
      expect((await asked()).readyAt).not.toBeNull();
      // An ask left waiting anyway (a save that could not mark it) is marked by the report, and the App is shown as done
      await prisma.appSetupAsk.updateMany({ where: { appKey: 'buffer' }, data: { readyAt: null } });
      const row = (await askedReport()).needsSetup.find((entry) => entry.key === 'buffer');
      expect(row).toMatchObject({ waiting: 0, done: true });
      expect((await asked()).readyAt).not.toBeNull();
    });

    it('sorts the actions of an App named by hand again once the list holds it as a money App', async () => {
      // A list of Apps that does not hold it yet: the App a super admin named is saved with no groups known, so its tagged look-up is not asked first
      await load(fake(everything.filter((item) => keyOf(item) !== 'stripe')));
      await saveReadyMadeApps({ apps: { stripe: { name: 'Pay' } } }, boss);
      const adapter = fake();
      adapter.actions.mockResolvedValue(stripeActions);
      setAdapterForTests(adapter);
      expect(await refreshAppActions('stripe')).toBe(true);
      expect((await headings()).STRIPE_GET_CHARGE).toBe('looksUp');
      // The list arrives with it as a money App: its saved actions are stale at once, and the next read asks first
      await load(adapter);
      expect((await prisma.appActionCatalog.findUniqueOrThrow({ where: { toolkit: 'stripe' } })).refreshedAt!.getTime()).toBe(0);
      expect(await refreshAppActions('stripe')).toBe(true);
      expect(await headings()).toEqual({ STRIPE_GET_CHARGE: 'changesThings', STRIPE_GET_BALANCE: 'looksUp' });
    });

    it('keeps the provider’s word on an App that came after the page stopped waiting, and not one read before a refresh', async () => {
      const adapter = fake();
      await load(adapter);
      detailTimesForTests({ keepMs: 60_000, waitMs: 10 });
      try {
        const slow = (detail: unknown) => new Promise((resolve) => setTimeout(() => resolve(detail), 60));
        adapter.providerAppDetail.mockImplementationOnce(() => slow({ keyFields: [], guideUrl: 'https://late.example' }) as never);
        expect(await providerDetail('serpapi')).toBeNull();
        await new Promise((resolve) => setTimeout(resolve, 80));
        // The late answer was kept: the next view has it at once, with no second ask
        expect(await providerDetail('serpapi')).toMatchObject({ guideUrl: 'https://late.example' });
        expect(adapter.providerAppDetail).toHaveBeenCalledTimes(1);
        // A read under way when the list is read again is not kept
        adapter.providerAppDetail.mockImplementationOnce(() => slow({ keyFields: [], guideUrl: 'https://old.example' }) as never);
        forgetDetails();
        expect(await providerDetail('buffer')).toBeNull();
        forgetDetails();
        await new Promise((resolve) => setTimeout(resolve, 80));
        // The next view reads Buffer again and has that answer, not the one from before the refresh
        adapter.providerAppDetail.mockImplementationOnce(async () => ({ keyFields: [], guideUrl: 'https://new.example' }) as never);
        expect((await providerDetail('buffer'))?.guideUrl).toBe('https://new.example');
        expect(adapter.providerAppDetail.mock.calls.filter(([toolkit]) => toolkit === 'buffer')).toHaveLength(2);
      } finally {
        detailTimesForTests({ keepMs: 0, waitMs: 4_000 });
      }
    });

    it('shows a stored heading on the App’s page with the ask-first rule over it, before the list is sorted again', async () => {
      const adapter = fake();
      adapter.actions.mockResolvedValue(stripeActions);
      await load(adapter);
      expect(await refreshAppActions('stripe')).toBe(true);
      // Saved while the App was not a money App yet
      await prisma.appAction.updateMany({ where: { toolkit: 'stripe', slug: 'STRIPE_GET_CHARGE' }, data: { heading: 'looksUp' } });
      asSara();
      const page = await (await detailRoute(request('/api/me/apps/directory/stripe?actions=all'), params({ key: 'stripe' }))).json();
      expect(page.actionsByHeading).toMatchObject({ looksUp: 1, changesThings: 1 });
      expect(page.sampleActions).toEqual(expect.arrayContaining([expect.objectContaining({ heading: 'changesThings' })]));
      expect(page.allActions.filter((entry: { heading: string }) => entry.heading === 'changesThings')).toHaveLength(1);
    });

    it('sorts an App’s actions again when a read of the list moves it in or out of the money Apps', async () => {
      const adapter = fake();
      adapter.actions.mockResolvedValue(stripeActions);
      await load(adapter);
      expect(await refreshAppActions('stripe')).toBe(true);
      expect((await headings()).STRIPE_GET_CHARGE).toBe('changesThings');
      const before = await prisma.appActionCatalog.findUniqueOrThrow({ where: { toolkit: 'stripe' } });
      expect(Date.now() - before.refreshedAt!.getTime()).toBeLessThan(60_000);
      // The list no longer calls it a money App
      const moved = everything.map((item) => (keyOf(item) === 'stripe' ? { ...(item as object), meta: { ...((item as { meta: object }).meta), categories: [{ name: 'productivity' }] } } : item));
      const after = fake(moved);
      after.actions.mockResolvedValue(stripeActions);
      await load(after);
      const stale = await prisma.appActionCatalog.findUniqueOrThrow({ where: { toolkit: 'stripe' } });
      expect(stale.refreshedAt!.getTime()).toBe(0);
      expect(await refreshAppActions('stripe')).toBe(true);
      expect((await headings()).STRIPE_GET_CHARGE).toBe('looksUp');
      // A read that changes nothing about asking first leaves the lists alone
      await load(after);
      expect((await prisma.appActionCatalog.findUniqueOrThrow({ where: { toolkit: 'stripe' } })).refreshedAt!.getTime()).toBeGreaterThan(0);
    });

    it('writes nothing from a reader that was paused until its claim was replaced or ran out', async () => {
      await load();
      await prisma.providerApp.deleteMany({});
      await prisma.providerAppSync.deleteMany({});
      for (const how of ['replaced', 'ran out'] as const) {
        const slow = fake();
        let finish!: (list: unknown[]) => void;
        slow.providerApps.mockImplementation(() => new Promise<unknown[]>((resolve) => { finish = resolve; }));
        setAdapterForTests(slow);
        await prisma.providerAppSync.deleteMany({});
        const first = refreshProviderApps(true);
        for (let tries = 0; !finish && tries < 200; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
        await prisma.providerAppSync.update({ where: { id: 'main' }, data: { claimedUntil: how === 'replaced' ? new Date(Date.now() + 10 * 60_000) : new Date(Date.now() - 1000) } });
        quiet();
        finish(items);
        expect((await first).status).toBe('busy');
        expect(await prisma.providerApp.count()).toBe(0);
      }
    });

    describe('a saved setup', () => {
      it('is kept, and reported, when marking the people who asked fails afterwards; they are marked when the asks are next read', async () => {
        await load();
        quiet();
        const adapter = fake();
        setAdapterForTests(adapter);
        await prisma.appSetupAsk.create({ data: { appKey: 'buffer', personId: sara } });
        const down = jest.spyOn(prisma.appSetupAsk, 'updateMany').mockRejectedValueOnce(new Error('db down'));
        spied.push(down);
        const done = await saveSetup({ key: 'buffer', clientId: 'c', clientSecret: CLIENT_SECRET, userId: boss });
        expect(done).toEqual({ readyFor: 0, readyPending: true });
        // The setup stands: not removed at the provider, not made twice, in the setting and in the audit
        expect(adapter.dropAuthConfig).not.toHaveBeenCalled();
        expect(adapter.makeOAuthConfig).toHaveBeenCalledTimes(1);
        expect(((await prisma.appSetting.findUniqueOrThrow({ where: { key: 'ready-made-apps' } })).value as { apps: Record<string, { authConfigId: string }> }).apps.buffer.authConfigId).toBe(`ac_${tag}`);
        expect((await prisma.appSetupAudit.findMany({ where: { appKey: 'buffer' } })).map((row) => row.action)).toEqual(['setup_saved']);
        expect((await prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'buffer', personId: sara } })).readyAt).toBeNull();
        // Read again: the ask is marked from the setup that is there, and nothing is made at the provider
        const report = await askedReport();
        expect(report.needsSetup.find((row) => row.key === 'buffer')).toMatchObject({ done: true, waiting: 0 });
        expect((await prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'buffer', personId: sara } })).readyAt).not.toBeNull();
        expect(adapter.makeOAuthConfig).toHaveBeenCalledTimes(1);
      });

      it('says the provider is unavailable, not that the secret was turned down, when the provider is busy or needs payment', async () => {
        await load();
        quiet();
        asBoss();
        for (const status of [402, 429, 503]) {
          const adapter = fake();
          adapter.makeOAuthConfig.mockRejectedValueOnce(new AdapterError('provider', `Provider answered ${status}`, status));
          setAdapterForTests(adapter);
          const response = await setupRoute(request('/api/admin/provider-apps/buffer/setup', { method: 'POST', body: { clientId: 'c', clientSecret: CLIENT_SECRET } }), params({ key: 'buffer' }));
          expect(response.status).toBe(503);
        }
        expect(await prisma.appSetting.findUnique({ where: { key: 'ready-made-apps' } })).toBeNull();
      });

      it('says so in the answer of the route when the people who asked could not be marked', async () => {
        await load();
        quiet();
        setAdapterForTests(fake());
        asBoss();
        spied.push(jest.spyOn(prisma.appSetupAsk, 'updateMany').mockRejectedValueOnce(new Error('db down')));
        const response = await setupRoute(request('/api/admin/provider-apps/buffer/setup', { method: 'POST', body: { clientId: 'c', clientSecret: CLIENT_SECRET } }), params({ key: 'buffer' }));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true, readyFor: 0, readyPending: true });
      });

      it('is marked ready for the people who asked when a super admin puts one in place by hand and the provider says it is on', async () => {
        await load();
        setAdapterForTests(fake());
        asBoss();
        await prisma.appSetupAsk.create({ data: { appKey: 'buffer', personId: sara } });
        // Cleared: no one is told
        await adminPut(request('/api/admin/ready-made-apps', { method: 'PUT', body: { apps: { buffer: { authConfigId: null } } } }));
        expect((await prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'buffer' } })).readyAt).toBeNull();
        // A setup the provider does not say is on: no one is told
        const off = fake();
        off.authConfigIsOn.mockResolvedValue(false);
        setAdapterForTests(off);
        await adminPut(request('/api/admin/ready-made-apps', { method: 'PUT', body: { apps: { buffer: { authConfigId: 'ac_typo' } } } }));
        expect((await prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'buffer' } })).readyAt).toBeNull();
        // ...and the report's repair of asks left waiting does not tell them either, nor call the App done
        forget();
        expect((await askedReport()).needsSetup.find((row) => row.key === 'buffer')).toMatchObject({ waiting: 1, done: false });
        expect((await prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'buffer' } })).readyAt).toBeNull();
        setAdapterForTests(fake());
        expect((await adminPut(request('/api/admin/ready-made-apps', { method: 'PUT', body: { apps: { buffer: { authConfigId: 'ac_hand' } } } }))).status).toBe(200);
        expect((await prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'buffer' } })).readyAt).not.toBeNull();
      });
    });

    describe('asks', () => {
      it('leaves no ask waiting when the setup is saved between the check and the insert', async () => {
        await load();
        setAdapterForTests(fake());
        const real = prisma.appSetupAsk.createMany.bind(prisma.appSetupAsk);
        spied.push(
          jest.spyOn(prisma.appSetupAsk, 'createMany').mockImplementation((async (args: never) => {
            const written = await real(args);
            await saveReadyMadeApps({ apps: { buffer: { authConfigId: 'ac_between' } } }, boss);
            forget();
            return written;
          }) as never),
        );
        expect(await askForSetup(sara, 'buffer')).toEqual({ asked: true });
        expect((await prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'buffer', personId: sara } })).readyAt).not.toBeNull();
      });

      it('leaves no ask waiting when another server saves the setup between the check and the insert, whatever this one kept', async () => {
        await load();
        setAdapterForTests(fake());
        keepOverridesForTests(60_000);
        keepProviderRowsForTests(60_000);
        try {
          const before = await prisma.appSetting.findUnique({ where: { key: 'ready-made-apps' } });
          const real = prisma.appSetupAsk.createMany.bind(prisma.appSetupAsk);
          spied.push(
            jest.spyOn(prisma.appSetupAsk, 'createMany').mockImplementation((async (args: never) => {
              // Saved by another server after this one's check and before its ask is written (no ask row yet): nothing of this process is let go
              const apps = { ...(((before?.value as { apps?: object } | undefined)?.apps ?? {}) as object), buffer: { authConfigId: 'ac_elsewhere' } };
              await prisma.appSetting.upsert({ where: { key: 'ready-made-apps' }, create: { key: 'ready-made-apps', value: { apps } }, update: { value: { apps } } });
              expect(await prisma.appSetupAsk.count({ where: { appKey: 'buffer', personId: sara } })).toBe(0);
              return real(args);
            }) as never),
          );
          expect(await askForSetup(sara, 'buffer')).toEqual({ asked: true });
          expect((await prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'buffer', personId: sara } })).readyAt).not.toBeNull();
        } finally {
          keepOverridesForTests(0);
          keepProviderRowsForTests(0);
          forget();
        }
      });

      it('leaves the ask waiting when a setup saved by another server meanwhile is not one the provider says is on (the report’s rule)', async () => {
        await load();
        const off = fake();
        off.authConfigIsOn.mockResolvedValue(false);
        setAdapterForTests(off);
        const before = await prisma.appSetting.findUnique({ where: { key: 'ready-made-apps' } });
        const real = prisma.appSetupAsk.createMany.bind(prisma.appSetupAsk);
        spied.push(
          jest.spyOn(prisma.appSetupAsk, 'createMany').mockImplementation((async (args: never) => {
            const written = await real(args);
            const apps = { ...(((before?.value as { apps?: object } | undefined)?.apps ?? {}) as object), buffer: { authConfigId: 'ac_typo' } };
            await prisma.appSetting.upsert({ where: { key: 'ready-made-apps' }, create: { key: 'ready-made-apps', value: { apps } }, update: { value: { apps } } });
            return written;
          }) as never),
        );
        try {
          expect(await askForSetup(sara, 'buffer')).toEqual({ asked: true });
          expect(off.authConfigIsOn).toHaveBeenCalledWith('ac_typo');
          expect((await prisma.appSetupAsk.findFirstOrThrow({ where: { appKey: 'buffer', personId: sara } })).readyAt).toBeNull();
        } finally {
          forget();
        }
      });

      it('leaves a name that is an App on a list now out of the names that are not there', async () => {
        await load();
        const day = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
        await prisma.appAsk.createMany({
          data: [
            { day, nameKey: 'gmail', name: `Gmail`, personKey: `zz${tag}-a` },
            { day, nameKey: 'slack', name: `slack`, personKey: `zz${tag}-b` },
            { day, nameKey: `zz${tag} nothing`, name: `zz${tag} nothing`, personKey: `zz${tag}-c` },
          ],
        });
        try {
          // An App a super admin added by hand (not on the provider's list) is there too
          await saveReadyMadeApps({ apps: { [`zzhand${tag}`]: { name: `Zz Hand ${tag}` } } }, boss);
          forget();
          await prisma.appAsk.create({ data: { day, nameKey: `zz hand ${tag}`, name: `Zz Hand ${tag}`, personKey: `zz${tag}-d` } });
          const names = (await askedReport()).unknown.map((row) => row.name);
          expect(names).toContain(`zz${tag} nothing`);
          expect(names).not.toContain('Gmail');
          expect(names).not.toContain('slack');
          expect(names).not.toContain(`Zz Hand ${tag}`);
        } finally {
          await prisma.appAsk.deleteMany({ where: { personKey: { startsWith: `zz${tag}-` } } });
        }
      });
    });

    describe('the directory', () => {
      const many = Array.from({ length: 520 }, (_, index) => ({ slug: `filler${String(index).padStart(3, '0')}`, name: `Filler ${String(index).padStart(3, '0')}`, auth_schemes: ['OAUTH2'], composio_managed_auth_schemes: ['OAUTH2'], no_auth: false, meta: { categories: [{ name: 'email' }], tools_count: 3, description: 'x' } }));

      it('counts what matches on a page that is empty (past the end), and is not 0', async () => {
        await load();
        const first = await directoryPage({ ownerId: sara, limit: 10 });
        const past = await directoryPage({ ownerId: sara, limit: 10, cursor: '90000' });
        expect(past.apps).toEqual([]);
        expect(past.total).toBe(first.total);
        expect(past.total).toBeGreaterThan(10);
        // A search that finds nothing is still 0
        expect((await directoryPage({ ownerId: sara, q: 'zzzzzzzzqq' })).total).toBe(0);
      });

      it('forgives a typo against the list just read, not the names kept from before it', async () => {
        keepNamesForTests(60_000);
        try {
          await load(fake(items));
          expect((await directoryPage({ ownerId: sara, q: 'fillr' })).total).toBe(0);
          // Read again the way the server does (nothing of this process is let go by hand)
          setAdapterForTests(fake([...items, ...many.slice(0, 3)]));
          expect((await refreshProviderApps(true)).status).toBe('refreshed');
          expect((await directoryPage({ ownerId: sara, q: 'fillr' })).total).toBe(3);
        } finally {
          keepNamesForTests(0);
        }
      });

      it('forgives a typo on every page, of the same list', async () => {
        await load(fake([...items, ...many.slice(0, 5)]));
        const one = await directoryPage({ ownerId: sara, q: 'fillr', limit: 2 });
        expect(one.total).toBe(5);
        expect(one.apps).toHaveLength(2);
        const two = await directoryPage({ ownerId: sara, q: 'fillr', limit: 2, cursor: one.nextCursor });
        const three = await directoryPage({ ownerId: sara, q: 'fillr', limit: 2, cursor: two.nextCursor });
        expect([...one.apps, ...two.apps, ...three.apps].map((app) => app.key)).toEqual(many.slice(0, 5).map((app) => app.slug));
        expect(three.nextCursor).toBeNull();
        expect(three.total).toBe(5);
      });

      it('weighs only the Apps that can be shown when it forgives a typo, so those turned off never take the places', async () => {
        await load(fake([...items, ...many]));
        await saveReadyMadeApps({ apps: Object.fromEntries(many.slice(0, 510).map((app) => [app.slug, { enabled: false }])) }, boss);
        forget();
        const page = await directoryPage({ ownerId: sara, q: 'fillr', limit: 50 });
        expect(page.apps.map((app) => app.key)).toEqual(many.slice(510).map((app) => app.slug));
        expect(page.total).toBe(10);
      });

      it('leaves an App that needs a setup that is not done out of the short list, also when it is renamed', async () => {
        await load();
        await saveReadyMadeApps({ apps: { buffer: { name: 'Buffer renamed' } } }, boss);
        forget();
        expect((await connectableForPerson(sara)).map((app) => app.key)).not.toContain('buffer');
        await saveReadyMadeApps({ apps: { buffer: { authConfigId: 'ac_done' } } }, boss);
        forget();
        expect((await connectableForPerson(sara)).find((app) => app.key === 'buffer')?.name).toBe('Buffer renamed');
      });
    });

    describe('the cache of one App', () => {
      it('reads the list of Apps first when an App’s actions are read before that list ever was, and saves them', async () => {
        const adapter = fake();
        setAdapterForTests(adapter);
        expect(await prisma.providerAppSync.count()).toBe(0);
        expect(await refreshAppActions('hackernews')).toBe(true);
        expect(adapter.providerApps).toHaveBeenCalled();
        expect((await prisma.appAction.findMany({ where: { toolkit: 'hackernews' }, select: { slug: true }, orderBy: { slug: 'asc' } })).map((row) => row.slug)).toEqual(['HACKERNEWS_GET_ITEM', 'HACKERNEWS_GET_USER']);
      });

      it('does not keep "not found" from before the list was ever read', async () => {
        setAdapterForTests(null);
        expect(await resolveApp('gmail')).toBeNull();
        setAdapterForTests(fake());
        // Read without forgetting what is kept: the list arriving is enough for the App to be there
        expect((await refreshProviderApps(true)).status).toBe('refreshed');
        expect((await resolveApp('gmail'))?.key).toBe('gmail');
      });

      it('follows a turn-off of a money App at once, while another App follows within the time kept', async () => {
        await load();
        try {
          keepOverridesForTests(60_000);
          forget();
          expect((await resolveOnApp('stripe'))?.key).toBe('stripe');
          expect((await resolveOnApp('gmail'))?.key).toBe('gmail');
          // Turned off by another process: this one's kept copy is not told
          await prisma.appSetting.create({ data: { key: 'ready-made-apps', value: { apps: { stripe: { enabled: false }, gmail: { enabled: false } } } } });
          expect(await resolveOnApp('stripe')).toBeNull();
          expect((await resolveOnApp('gmail'))?.key).toBe('gmail');
        } finally {
          keepOverridesForTests(0);
        }
      });
    });

    describe('logos', () => {
      const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
      it('does not keep a failure of the provider (busy, too many requests), and does keep one that will not change', async () => {
        await load();
        for (const status of [429, 503]) {
          const busy = jest.fn(async () => new Response(null, { status }));
          expect(await logoResult('gmail', busy as never)).toEqual({ logo: null, transient: true });
          const fine = jest.fn(async () => new Response(png as never, { status: 200, headers: { 'content-type': 'image/png' } }));
          expect((await logoResult('gmail', fine as never)).logo).toEqual({ bytes: png, contentType: 'image/png' });
          expect(fine).toHaveBeenCalledTimes(1);
          forgetLogos();
        }
        const gone = jest.fn(async () => new Response(null, { status: 404 }));
        expect(await logoResult('gmail', gone as never)).toEqual({ logo: null, transient: false });
        const again = jest.fn(async () => new Response(png as never, { status: 200, headers: { 'content-type': 'image/png' } }));
        // Kept as it is (only in a worker with no wait; here the wait is 0, so it is asked again)
        expect((await logoResult('gmail', again as never)).transient).toBe(false);
      });

      it('keeps a logo only while the App’s row names the same address: a new logo from a read of the list is followed at once', async () => {
        await load();
        keepLogosForTests(60_000);
        try {
          const gone = jest.fn(async () => new Response(null, { status: 404 }));
          expect((await logoResult('gmail', gone as never)).logo).toBeNull();
          const fine = jest.fn(async () => new Response(png as never, { status: 200, headers: { 'content-type': 'image/png' } }));
          // Same address: the kept answer stands, the provider is not asked again
          expect((await logoResult('gmail', fine as never)).logo).toBeNull();
          expect(fine).not.toHaveBeenCalled();
          // The list now names another address for it: read at once
          await prisma.providerApp.update({ where: { key: 'gmail' }, data: { logoUrl: 'https://logos.composio.dev/api/gmail-new' } });
          expect((await logoResult('gmail', fine as never)).logo).toEqual({ bytes: png, contentType: 'image/png' });
          expect(fine).toHaveBeenCalledWith('https://logos.composio.dev/api/gmail-new', expect.anything());
          // An App with no row yet is not kept past the read that adds it
          expect((await logoResult('brandnew', fine as never)).logo).toBeNull();
          const row = await prisma.providerApp.findUniqueOrThrow({ where: { key: 'gmail' } });
          await prisma.providerApp.create({ data: { ...row, key: 'brandnew', logoUrl: 'https://logos.composio.dev/api/brandnew' } });
          expect((await logoResult('brandnew', fine as never)).logo).toEqual({ bytes: png, contentType: 'image/png' });
        } finally {
          keepLogosForTests(0);
        }
      });
    });

    describe('a key that the provider refuses', () => {
      it('says the provider is unavailable, not that the key was refused, when the provider answers 402', async () => {
        await load();
        quiet();
        const adapter = fake();
        adapter.connectWithKey.mockRejectedValueOnce(new AdapterError('provider', 'Provider answered 402', 402));
        setAdapterForTests(adapter);
        asSara();
        const response = await connectReadyMadeApp(request('/api/me/apps/ready-made', { method: 'POST', body: { key: 'serpapi', fields: { generic_api_key: SECRET } } }));
        expect(response.status).toBe(503);
      });
    });
  });
});
