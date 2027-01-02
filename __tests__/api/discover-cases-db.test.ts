// ROLES_DB_TEST=yes against a migrated throwaway PostgreSQL database. Every identity and item is invented.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { POST as report } from '@/app/api/discover/report/route';
import { POST as review } from '@/app/api/discover/review/route';
import { GET, PATCH } from '@/app/api/admin/discover/cases/route';
import { DELETE as liftAll } from '@/app/api/admin/discover/listings/[id]/hold/route';
import { DELETE as lift } from '@/app/api/admin/discover/listings/[id]/hold/[holdGen]/route';
import { getSessionUser, type SessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { setOnDiscover, acceptCheckResult, holdListing, releaseHold, discoverStatus, listOnDiscover, reconcileDiscover, reconcileMissing, orphanSources, reviewHoldSource, approveRefused } from '@/lib/discover';
import { readArtifactDiscover } from '@/lib/artifact-service';
import { createBrick } from '@/lib/brick-create';
import { lookAtTemplate, shareTemplate, setTemplateDiscover, type ShareChoices } from '@/lib/brick-templates';
import { alertCases, ESCALATION_MS } from '@/lib/discover-case-alerts';
import { sweepLimits } from '@/lib/discover-sweep';
import { orphanToken, REPORT_LIMITS } from '@/lib/discover-cases';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({
  withScope: (run: (scope: unknown) => void) => run({ clear: jest.fn(), addEventProcessor: mockProcessor }),
  captureMessage: jest.fn(), captureException: jest.fn(), getClient: jest.fn(() => ({ getDsn: () => ({ host: 'sentry.example.test' }) })), flush: jest.fn(async () => true),
}));

const mockProcessor = jest.fn();
const db = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const title = 'Pixel Quiz';
const note = 'Private report from a player';
const id = randomUUID().slice(0, 8);
const people: string[] = [];
const items: string[] = [];
const sources: string[] = [];
const session = jest.mocked(getSessionUser);
let sara: SessionUser, omar: SessionUser, huda: SessionUser;
let warn: jest.SpyInstance;

async function person(name: string): Promise<SessionUser> {
  const uuid = name + id;
  const account = await prisma.user.create({ data: { uuid, name, email: uuid + '@example.test' } });
  people.push(account.id);
  return { ...account, tags: [], isSuperAdmin: false };
}

const viewer = (user?: SessionUser) => ({ person: { signedIn: !!user, identifier: user?.uuid }, inChat: false });
function game(body: object, user?: SessionUser) {
  return new NextRequest('https://orbit.example.test/api/discover', {
    method: 'POST', headers: { authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN },
    body: JSON.stringify({ viewer: viewer(user), ...body }),
  });
}
const list = () => GET(new NextRequest('https://orbit.example.test/api/admin/discover/cases'));
const read = (number: number) => prisma.discoverCase.findUniqueOrThrow({ where: { number } });
// What the admin's tab holds for a case: what is stored now, unless the test says the tab is older (a value given here is what the tab saw).
type Seen = { reviewAt?: string | null; heldAt?: string | null; holdGen?: number; orphan?: string | null; listingId?: string };
const holdsOf = (itemId: string) => prisma.discoverEvent.count({ where: { itemId, kind: 'hold' } });
async function change(number: number, action: string, tab: Seen | string | null = {}) {
  const row = await read(number);
  const old: Seen = typeof tab === 'object' && tab !== null ? tab : { reviewAt: tab };
  const seen = { reviewAt: row.reviewAt?.toISOString() ?? null, heldAt: row.heldAt?.toISOString() ?? null, holdGen: await holdsOf(row.itemId), orphan: null, listingId: row.reviewListingId ?? row.listingId, ...old };
  return PATCH(new NextRequest('https://orbit.example.test/api/admin/discover/cases', { method: 'PATCH', body: JSON.stringify({ number, action, ...seen }) }));
}

async function ready(itemId: string, reject = false, after?: Date) {
  items.push(itemId);
  const { id: listingId, epoch } = await prisma.discoverListing.findFirstOrThrow({ where: { itemId } });
  const result = await acceptCheckResult({ listingId, epoch, outcome: reject ? { kind: 'needs_changes', reason: 'policy' } : { kind: 'pass' } }, after);
  expect(result.accepted).toBe(true);
  return listingId;
}

async function page(reject = false, copiedFromId?: string) {
  const { id: artifactId } = await prisma.artifact.create({
    data: {
      ownerId: copiedFromId ? omar.id : sara.id, copiedFromId, makerBotId: 'scout-' + id, makerName: 'Scout', title, kind: 'page', openScope: 'link',
      latestVersion: 1, publishedVersion: 1, publishedTitle: title,
      versions: { create: { number: 1, fileKey: randomUUID(), sizeBytes: 10 } },
    },
  });
  sources.push(artifactId);
  const ref = { kind: 'artifact' as const, id: artifactId };
  const itemId = (await setOnDiscover(ref, { on: true }, copiedFromId ? omar.id : sara.id)).itemId!;
  const listingId = await ready(itemId, reject);
  return { ref, itemId, listingId };
}

async function send(listingId: string) {
  const response = await report(game({ listingId, reason: 'scam', text: note }, omar));
  expect(await response.json()).toEqual({ reported: true });
  return prisma.discoverCase.findFirstOrThrow({ where: { listingId }, orderBy: { number: 'desc' } });
}

db('Pages on Discover private cases', () => {
  const before = process.env.SUPER_ADMINS;
  beforeAll(async () => {
    sara = await person('Sara');
    omar = await person('Omar');
    huda = await person('Huda');
  });
  beforeEach(async () => {
    // Each test is a new day for the people who send many reports (the limit has its own test)
    await prisma.discoverCase.updateMany({ where: { reporterId: { in: [omar.id, huda.id] } }, data: { createdAt: new Date(Date.now() - 25 * 3_600_000) } });
    process.env.SUPER_ADMINS = huda.email!;
    session.mockResolvedValue(huda);
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.clearAllMocks();
  });
  afterEach(() => warn.mockRestore());
  afterAll(async () => {
    if (before === undefined) delete process.env.SUPER_ADMINS;
    else process.env.SUPER_ADMINS = before;
    await prisma.discoverCase.deleteMany({ where: { OR: [{ itemId: { in: items } }, { reporterId: { in: people } }] } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.discoverEvent.deleteMany({ where: { itemId: { in: items } } });
    await prisma.discoverGate.deleteMany({ where: { subjectId: { in: sources } } });
    await prisma.discoverHold.deleteMany({ where: { OR: [{ sourceId: { in: sources } }, { key: { in: sources } }] } });
    await prisma.$disconnect();
  });

  it('rejects guests, arbitrary reasons, forged reporters, overlong notes and a listing withdrawn before the tap', async () => {
    const { listingId, ref } = await page();
    const body = { listingId, reason: 'other' };
    expect((await report(game(body))).status).toBe(403);
    expect((await report(game({ ...body, reason: 'review' }, omar))).status).toBe(400);
    expect((await report(game({ ...body, reporterId: sara.id }, omar))).status).toBe(400);
    expect((await report(game({ ...body, text: 'a'.repeat(301) }, omar))).status).toBe(400);
    await prisma.artifact.update({ where: { id: ref.id }, data: { publishedVersion: null } });
    expect((await report(game(body, omar))).status).toBe(404);
    expect(await prisma.discoverCase.count({ where: { listingId } })).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reports stay private, leave eligibility alone, and tell Sentry and logs only the case number', async () => {
    const { ref, listingId, itemId } = await page();
    const first = await send(listingId);
    expect(first).toMatchObject({ reporterId: omar.id, text: note, reason: 'scam', heldAt: null, acknowledgedAt: null });
    const message = 'Discover case #' + first.number;
    expect(warn.mock.calls).toEqual([[message]]);
    expect(jest.mocked(Sentry.captureMessage).mock.calls).toEqual([[message, 'warning']]);
    const contaminated = { user: omar, request: { data: note }, breadcrumbs: [title], contexts: { actor: omar.id } };
    expect(mockProcessor.mock.calls[0][0](contaminated)).toEqual({ message, level: 'warning' });
    for (const reason of ['harassment', 'sexual_violent', 'copyright', 'other']) {
      expect((await report(game({ listingId, reason }, omar))).status).toBe(200);
    }
    expect((await listOnDiscover({ shelf: 'new' })).items.some((row) => row.listingId === listingId)).toBe(true);
    const status = JSON.stringify(await readArtifactDiscover(ref.id, viewer(sara)));
    for (const secret of [omar.id, omar.uuid, note, 'reporter', 'scam']) expect(status).not.toContain(secret);
    expect((await review(game({ itemId }, sara))).status).toBe(404);
    session.mockResolvedValue(null);
    expect((await list()).status).toBe(403);
    session.mockResolvedValue({ ...sara, isSuperAdmin: true }); // email is the authority
    expect((await list()).status).toBe(403);
    expect((await change(first.number, 'hold')).status).toBe(403);
    session.mockResolvedValue(huda);
    const inbox = await list();
    expect(inbox.headers.get('cache-control')).toContain('no-store');
    expect((await inbox.json()).cases).toContainEqual(expect.objectContaining({
      number: first.number, itemId, title, text: note, reporterId: omar.id, held: false, reason: 'scam',
    }));
  });

  it('never gives the reporter identity or free text to a maker who is also a super admin', async () => {
    const { listingId } = await page();
    const { number } = await send(listingId);
    session.mockResolvedValue(sara);
    process.env.SUPER_ADMINS = sara.email!;
    const inbox = await (await list()).json();
    expect(inbox.cases).toContainEqual(expect.objectContaining({ number, title, reporterId: null, text: null, reason: null }));
    expect(JSON.stringify(inbox.cases.filter((row: { number: number }) => row.number === number))).not.toContain('scam');
    // Another super admin still reads the reporter's choice
    session.mockResolvedValue(huda);
    process.env.SUPER_ADMINS = huda.email!;
    expect((await (await list()).json()).cases).toContainEqual(expect.objectContaining({ number, reason: 'scam' }));
  });

  it('holds, closes, reopens once for the maker, and releases through a fresh check without leaking the report', async () => {
    const { ref, listingId, itemId } = await page();
    const { number } = await send(listingId);
    expect((await change(number, 'hold')).status).toBe(200);
    const status = await readArtifactDiscover(ref.id, viewer(sara));
    expect(status.discover).toMatchObject({ held: true, state: 'needs_changes', reason: { code: 'policy' } });
    for (const secret of [omar.id, omar.uuid, note, 'reporter', 'scam']) expect(JSON.stringify(status)).not.toContain(secret);
    expect((await read(number)).nextAlertAt).toBeNull();
    // Even a stale due time cannot bring back the escalation after a moderator acknowledges.
    const due = new Date();
    await prisma.discoverCase.update({ where: { number }, data: { nextAlertAt: due } });
    expect(await alertCases(due, number)).toBe(0);
    expect((await change(number, 'close')).status).toBe(200);
    expect((await read(number)).closedAt).toBeInstanceOf(Date);
    expect((await review(game({ itemId }, omar))).status).toBe(404);
    expect((await review(game({ itemId }))).status).toBe(403);
    expect((await review(game({ itemId, text: note }, sara))).status).toBe(400);
    const responses = await Promise.all([review(game({ itemId }, sara)), review(game({ itemId }, sara))]);
    for (const response of responses) expect(await response.json()).toEqual({ requested: true });
    expect(await (await review(game({ itemId }, sara))).json()).toEqual({ requested: true });
    const row = await read(number);
    expect(row).toMatchObject({ reviewAt: expect.any(Date), closedAt: null, acknowledgedAt: null, nextAlertAt: expect.any(Date) });
    expect(await prisma.discoverCase.count({ where: { itemId } })).toBe(1);
    expect(warn).toHaveBeenCalledTimes(2);
    expect((await change(number, 'close', null)).status).toBe(404); // stale tab
    expect((await change(number, 'release', row.reviewAt!.toISOString())).status).toBe(200);
    expect((await read(number)).closedAt).toBeInstanceOf(Date);
    expect(await discoverStatus(ref)).toMatchObject({ state: 'checking' });
    expect((await review(game({ itemId }, sara))).status).toBe(404);
  });

  it('keeps an inherited appeal separate from the original and only lets a copy lift an orphaned hold', async () => {
    const original = await page();
    const copy = await page(false, original.ref.id);
    const { number } = await send(original.listingId);
    expect((await change(number, 'hold')).status).toBe(200);
    expect((await change(number, 'close')).status).toBe(200);
    expect((await review(game({ itemId: copy.itemId }, sara))).status).toBe(404);
    expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
    const appeal = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: copy.itemId } });
    expect(appeal).toMatchObject({ reason: 'review', reporterId: null, text: null });
    expect(await read(number)).toMatchObject({ closedAt: expect.any(Date), reviewAt: null });
    expect((await (await list()).json()).cases).toContainEqual(expect.objectContaining({
      number: appeal.number, source: { id: original.listingId, shownTitle: title, holdGen: 1 }, held: false,
    }));
    expect((await change(appeal.number, 'release', appeal.reviewAt!.toISOString())).status).toBe(404);
    expect((await discoverStatus(original.ref)).held).toBe(true);
    await prisma.artifact.delete({ where: { id: original.ref.id } });
    const orphaned = (await (await list()).json()).cases.find((row: { number: number }) => row.number === appeal.number);
    expect(orphaned).toMatchObject({ source: null, held: true, orphan: expect.stringMatching(/^[0-9a-f]{24}$/) });
    // A release of the holds that reach it is checked against the ones the queue showed
    expect((await change(appeal.number, 'release', { orphan: 'f'.repeat(24) })).status).toBe(409);
    expect((await discoverStatus(copy.ref)).held).toBe(true);
    expect((await change(appeal.number, 'release', { orphan: orphaned.orphan })).status).toBe(200);
    expect((await discoverStatus(copy.ref)).state).toBe('checking');
  });

  it('distinguishes automatic rejections from holds and supports existing admin holds', async () => {
    const { ref, itemId, listingId } = await page(true);
    expect((await discoverStatus(ref)).held).toBeUndefined();
    await holdListing(listingId, 'policy', huda.id);
    expect(await (await review(game({ itemId }, sara))).json()).toEqual({ requested: true });
    expect(await prisma.discoverCase.findFirst({ where: { itemId } })).toMatchObject({ reporterId: null, reason: 'review', text: null });
  });

  it('retries an alert outage and only one of two processes alerts again when the escalation interval expires', async () => {
    const { listingId } = await page();
    jest.mocked(Sentry.flush).mockResolvedValueOnce(false);
    const row = await send(listingId);
    const due = row.nextAlertAt!;
    expect(due.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await alertCases(due, row.number)).toBe(1);
    expect(ESCALATION_MS).toBe(30 * 60 * 1000);
    const later = new Date(due.getTime() + ESCALATION_MS);
    expect(await alertCases(new Date(later.getTime() - 1), row.number)).toBe(0);
    const pair = await Promise.all([alertCases(later, row.number), alertCases(later, row.number)]);
    expect(pair.sort()).toEqual([0, 1]);
    expect((await change(row.number, 'close')).status).toBe(200);
    expect(await alertCases(new Date(later.getTime() + ESCALATION_MS), row.number)).toBe(0);
    expect((await read(row.number)).closedAt).toBeInstanceOf(Date);
  });

  it('does not record an alert as sent when no alert transport is configured (no client, or a client with no DSN), and sends it once there is one', async () => {
    const getClient = jest.mocked(Sentry.getClient);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const captured = jest.mocked(Sentry.captureMessage);
    const withDsn = (() => ({ getDsn: () => ({ host: 'sentry.example.test' }) })) as never;
    // Sentry.init without a DSN still makes a client: capture and flush both "succeed", and nothing is sent
    const configs: Array<[string, never]> = [['no client', (() => undefined) as never], ['client without a DSN', (() => ({ getDsn: () => undefined, getTransport: () => undefined })) as never]];
    try {
      for (const [turn, [, none]] of configs.entries()) {
        const { listingId } = await page();
        getClient.mockImplementation(none);
        captured.mockClear();
        log.mockClear();
        const row = await send(listingId);
        const due = new Date(row.nextAlertAt!.getTime() + turn * 2 * ESCALATION_MS);
        expect(row.alertedAt).toBeNull();
        expect(captured).not.toHaveBeenCalled();
        expect(await alertCases(due, row.number)).toBe(0);
        expect(await alertCases(new Date(due.getTime() + 1_000), row.number)).toBe(0);
        expect(captured).not.toHaveBeenCalled();
        expect(log.mock.calls.filter(([line]) => String(line).includes('no alert transport'))).toHaveLength(1);
        const kept = await read(row.number);
        expect(kept.alertedAt).toBeNull();
        expect(kept.nextAlertAt!.getTime()).toBe(row.nextAlertAt!.getTime());
        // A transport comes: the case is still due and is sent at once
        getClient.mockImplementation(withDsn);
        expect(await alertCases(new Date(due.getTime() + 2_000), row.number)).toBe(1);
        expect((await read(row.number)).alertedAt).toBeInstanceOf(Date);
        expect(captured).toHaveBeenCalledTimes(1);
      }
    } finally {
      getClient.mockImplementation((() => ({ getDsn: () => ({ host: 'sentry.example.test' }) })) as never);
      log.mockRestore();
    }
  });

  it('reports a template and only its maker can ask for a review', async () => {
    const brick = await createBrick({ ownerId: sara.id, name: 'Huda’s Recipes', description: 'Recipes', characterTextureId: 'brick-red', chatInstructions: 'Save recipes.', hello: 'Hi' });
    sources.push(brick.id);
    try {
      const choices: ShareChoices = { audience: 'everyone', leaveOutLook: false, routines: [], optionalNeeds: [], examples: {} };
      const looked = await lookAtTemplate(brick.id, sara.id, choices);
      if (!looked.ok) throw new Error(looked.error);
      const shared = await shareTemplate(brick.id, sara.id, { ...choices, token: looked.look.token });
      if (!shared.ok) throw new Error(shared.error);
      const template = await prisma.brickTemplate.findUniqueOrThrow({ where: { botId: brick.id } });
      sources.push(template.id);
      const itemId = (await setTemplateDiscover(brick.id, sara.id, { on: true }))!.itemId!;
      const listingId = await ready(itemId);
      const { number } = await send(listingId);
      expect((await change(number, 'hold')).status).toBe(200);
      expect((await review(game({ itemId }, omar))).status).toBe(404);
      expect(await (await review(game({ itemId }, sara))).json()).toEqual({ requested: true });
    } finally {
      await prisma.bot.deleteMany({ where: { id: brick.id } });
    }
  });
  it('keeps one open report per person and listing, and a closed case frees the slot', async () => {
    const { listingId } = await page();
    const tapper = await person('Tapper');
    const sendFrom = (user: SessionUser, reason = 'scam') => report(game({ listingId, reason, text: note }, user));
    const pair = await Promise.all([sendFrom(tapper), sendFrom(tapper, 'other')]);
    for (const response of pair) expect(await response.json()).toEqual({ reported: true });
    expect((await (await sendFrom(tapper, 'harassment')).json())).toEqual({ reported: true });
    const open = await prisma.discoverCase.findMany({ where: { listingId, reporterId: tapper.id } });
    expect(open).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1); // a repeat tap never pages again
    // The database itself refuses a second open case, whatever the application does.
    await expect(prisma.discoverCase.create({ data: { itemId: open[0].itemId, listingId, reporterId: tapper.id, reason: 'scam' } })).rejects.toMatchObject({ code: 'P2002' });
    expect((await change(open[0].number, 'close')).status).toBe(200);
    expect(await (await sendFrom(tapper)).json()).toEqual({ reported: true });
    expect(await prisma.discoverCase.count({ where: { listingId, reporterId: tapper.id } })).toBe(2);
  });

  it('caps open cases per listing without telling anyone, and pages once per listing at a time', async () => {
    const { listingId } = await page();
    const crowd: SessionUser[] = [];
    for (let index = 0; index < REPORT_LIMITS.openPerListing + 2; index++) crowd.push(await person('Crowd' + index));
    for (const user of crowd) expect(await (await report(game({ listingId, reason: 'other' }, user))).json()).toEqual({ reported: true });
    const cases = await prisma.discoverCase.findMany({ where: { listingId }, orderBy: { number: 'asc' } });
    expect(cases).toHaveLength(REPORT_LIMITS.openPerListing);
    expect(warn).toHaveBeenCalledTimes(1); // only the first case pages at once
    // The first case paged and so waits out its interval. Each later one is not due until then either.
    for (const row of cases) expect(row.nextAlertAt!.getTime()).toBeGreaterThan(Date.now() + ESCALATION_MS - 120_000);
    // Handling the first case does not lose the others: each still pages once its own interval passes unacknowledged.
    expect((await change(cases[0].number, 'close')).status).toBe(200);
    const due = new Date(Date.now() + ESCALATION_MS + 1000);
    expect(await alertCases(due, cases[1].number)).toBe(1);
    // A closed case frees a place for a new reporter.
    expect(await (await report(game({ listingId, reason: 'other' }, crowd[crowd.length - 1]))).json()).toEqual({ reported: true });
    expect(await prisma.discoverCase.count({ where: { listingId, closedAt: null } })).toBe(REPORT_LIMITS.openPerListing);
  });

  it('limits one person to a day’s worth of reports across items, and tells only that person', async () => {
    const first = await page();
    const second = await page();
    const gone = await page();
    const busy = await person('Busy');
    expect(await (await report(game({ listingId: first.listingId, reason: 'scam' }, busy))).json()).toEqual({ reported: true });
    const filler = Array.from({ length: REPORT_LIMITS.perReporterPerDay - 1 }, (_, index) => ({
      itemId: 'filler-item-' + id + index, listingId: 'filler-listing-' + id + index, reporterId: busy.id, reason: 'other',
    }));
    await prisma.discoverCase.createMany({ data: filler });
    const refused = await report(game({ listingId: second.listingId, reason: 'scam' }, busy));
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: 'too_many_reports', message: 'Too many reports today. Try again tomorrow.' });
    expect(await prisma.discoverCase.count({ where: { listingId: second.listingId } })).toBe(0);
    // A repeat of a report that is already open is still just "reported": the tap that did not need the limit does not meet it.
    expect(await (await report(game({ listingId: first.listingId, reason: 'scam' }, busy))).json()).toEqual({ reported: true });
    // The answer for a page that is not on Discover never depends on the limit.
    await prisma.artifact.update({ where: { id: gone.ref.id }, data: { publishedVersion: null } });
    expect((await report(game({ listingId: gone.listingId, reason: 'scam' }, busy))).status).toBe(404);
    // Another person is not affected, and the day moves on.
    expect(await (await report(game({ listingId: second.listingId, reason: 'scam' }, omar))).json()).toEqual({ reported: true });
    await prisma.discoverCase.updateMany({ where: { reporterId: busy.id }, data: { createdAt: new Date(Date.now() - 25 * 3_600_000) } });
    expect(await (await report(game({ listingId: second.listingId, reason: 'scam' }, busy))).json()).toEqual({ reported: true });
  });

  it('refuses a close or release from a tab that read the case before another admin changed it', async () => {
    const { listingId } = await page();
    const { number } = await send(listingId);
    const seen = await (await list()).json().then((queue) => queue.cases.find((row: { number: number }) => row.number === number));
    expect(seen).toMatchObject({ heldAt: null, holdGen: 0 });
    // A second tab holds the case; this tab still shows it as it was read.
    expect((await change(number, 'hold')).status).toBe(200);
    const stale = { reviewAt: seen.reviewAt, heldAt: seen.heldAt, holdGen: seen.holdGen };
    expect((await change(number, 'close', stale)).status).toBe(404);
    expect(await read(number)).toMatchObject({ closedAt: null, heldAt: expect.any(Date) });
    expect((await change(number, 'hold', stale)).status).toBe(404);
    expect((await change(number, 'close')).status).toBe(200);
  });

  it('lets a case lift only the hold it looked at: a hold that was lifted and set again by someone else stays', async () => {
    const { ref, listingId, itemId } = await page();
    const { number } = await send(listingId);
    expect((await change(number, 'hold')).status).toBe(200);
    const looked = { holdGen: await holdsOf(itemId) };
    // Another admin lifts that hold through the listing tool and sets a new one.
    expect(await releaseHold(listingId, huda.id)).toBe(true);
    await ready(itemId, false, new Date(Date.now() + 3_600_000));
    expect(await holdListing(listingId, 'policy', huda.id)).toBe(true);
    const released = await holdsOf(itemId);
    const refused = await change(number, 'release', looked);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'changed' });
    expect((await discoverStatus(ref)).held).toBe(true);
    expect(await read(number)).toMatchObject({ closedAt: null });
    expect(await holdsOf(itemId)).toBe(released); // nothing was written
    // The clock cannot tell the holds apart: every hold and release event of the item has the same time.
    await prisma.discoverEvent.updateMany({ where: { itemId, kind: 'hold' }, data: { createdAt: new Date(Date.now() - 60_000) } });
    // Even a tab that looked again cannot lift it through this case: the case is about the hold that was lifted, not the one there is now. The
    // queue no longer offers Release for it (held is false), only Hold and Close.
    const fresh = (await (await list()).json()).cases.find((row: { number: number }) => row.number === number);
    expect(fresh).toMatchObject({ held: false, heldAt: expect.any(String) });
    const again = await change(number, 'release');
    expect(again.status).toBe(409);
    expect((await discoverStatus(ref)).held).toBe(true);
    expect(await holdsOf(itemId)).toBe(released);
    // Holding through the case makes the case about that hold, and then it can lift it.
    expect((await change(number, 'hold')).status).toBe(200);
    expect((await (await list()).json()).cases.find((row: { number: number }) => row.number === number)).toMatchObject({ held: true });
    expect((await change(number, 'release')).status).toBe(200);
    expect((await discoverStatus(ref)).held).toBeUndefined();
  });

  it('answers a release that committed as done when only bringing the copies in line failed, and the sweep finishes it', async () => {
    const original = await page();
    const copy = await page(false, original.ref.id);
    const { number } = await send(original.listingId);
    expect((await change(number, 'hold')).status).toBe(200);
    const heldCopy = () => prisma.discoverListing.findUniqueOrThrow({ where: { id: copy.listingId }, select: { state: true } });
    expect(await heldCopy()).toMatchObject({ state: 'needs_changes' });
    // The step that lifts the hold and closes the case is the first transaction; bringing the copies in line is the next one.
    const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    let calls = 0;
    const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((...args: unknown[]) => {
      calls += 1;
      return calls === 2 ? Promise.reject(new Error('the copies could not be reached')) : real(...args);
    }) as never);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const response = await change(number, 'release');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ handled: true, reconciling: true });
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Case #' + number), 'the copies could not be reached');
    } finally {
      spy.mockRestore();
      log.mockRestore();
    }
    expect(await read(number)).toMatchObject({ closedAt: expect.any(Date), acknowledgedAt: expect.any(Date) });
    expect((await discoverStatus(original.ref)).held).toBeUndefined();
    // Asking again is refused (it is closed), so nothing here waits on a retry: the copy is still marked held until the sweep brings it in line.
    expect((await change(number, 'release', null)).status).toBe(404);
    expect(await heldCopy()).toMatchObject({ state: 'needs_changes' });
    await reconcileMissing(500, new Date(Date.now() + 1000));
    expect(await heldCopy()).toMatchObject({ state: 'checking' });
  });

  it('answers a hold that committed as done when only bringing the copies in line failed, so a second tap is not refused', async () => {
    const original = await page();
    const copy = await page(false, original.ref.id);
    const { number } = await send(original.listingId);
    const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    let calls = 0;
    const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((...args: unknown[]) => {
      calls += 1;
      return calls === 2 ? Promise.reject(new Error('the copies could not be reached')) : real(...args);
    }) as never);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const response = await change(number, 'hold');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ handled: true, reconciling: true });
    } finally {
      spy.mockRestore();
      log.mockRestore();
    }
    expect(await read(number)).toMatchObject({ heldAt: expect.any(Date), acknowledgedAt: expect.any(Date) });
    expect((await discoverStatus(original.ref)).held).toBe(true);
    // Lists check every hold themselves, so the copy is off Discover whatever the follow-up did.
    expect((await listOnDiscover({ shelf: 'new' })).items.some((row) => row.listingId === copy.listingId)).toBe(false);
  });

  it('releases the source hold only if it is still the hold the inspection panel showed', async () => {
    const original = await page();
    const copy = await page(false, original.ref.id);
    const { number } = await send(original.listingId);
    expect((await change(number, 'hold')).status).toBe(200);
    expect((await change(number, 'close')).status).toBe(200);
    expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
    const panel = async () => (await (await list()).json()).cases.find((row: { itemId: string }) => row.itemId === copy.itemId).source;
    const shown = await panel();
    expect(shown).toEqual({ id: original.listingId, shownTitle: title, holdGen: await holdsOf(original.itemId) });
    const lifting = (listingId: string, holdGen: number | string) => lift(
      new NextRequest('https://orbit.example.test/api/admin/discover/listings/' + listingId + '/hold/' + holdGen, { method: 'DELETE' }),
      { params: Promise.resolve({ id: listingId, holdGen: String(holdGen) }) },
    );
    // Another admin lifts that hold and sets a new one while the panel is open.
    expect(await releaseHold(original.listingId, huda.id)).toBe(true);
    await ready(original.itemId, false, new Date(Date.now() + 3_600_000));
    expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
    const events = await holdsOf(original.itemId);
    const refused = await lifting(original.listingId, shown.holdGen);
    expect(refused.status).toBe(409);
    expect((await discoverStatus(original.ref)).held).toBe(true);
    expect(await holdsOf(original.itemId)).toBe(events);
    for (const bad of ['x', '', ' ', '-1', '01', '1.5']) expect((await lifting(original.listingId, bad)).status).toBe(400);
    // Looking again shows the hold there is, and that one is lifted.
    const again = await panel();
    expect(again.holdGen).toBe(events);
    expect((await lifting(original.listingId, again.holdGen)).status).toBe(200);
    expect((await discoverStatus(original.ref)).held).toBeUndefined();
  });

  it('refuses a Hold from a tab that read the case before another tool changed the item', async () => {
    const { ref, itemId, listingId } = await page();
    const { number } = await send(listingId);
    const tab = { holdGen: await holdsOf(itemId) };
    expect(await holdListing(listingId, 'does_not_load', huda.id)).toBe(true); // the listing tool changes nothing on the case
    const events = await holdsOf(itemId);
    const refused = await change(number, 'hold', tab);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'changed' });
    expect(await holdsOf(itemId)).toBe(events);
    expect(await read(number)).toMatchObject({ heldAt: null, acknowledgedAt: null });
    expect(JSON.stringify(await readArtifactDiscover(ref.id, viewer(sara)))).toContain('does_not_load');
    // A tab that looked again holds, and the case is about that hold.
    expect((await change(number, 'hold')).status).toBe(200);
    expect(await read(number)).toMatchObject({ heldAt: expect.any(Date) });
    expect(JSON.stringify(await readArtifactDiscover(ref.id, viewer(sara)))).not.toContain('does_not_load');
  });

  it('treats an open appeal as a new request when the item was held again, and alerts for it', async () => {
    const { itemId, listingId } = await page();
    expect(await holdListing(listingId, 'policy', huda.id)).toBe(true); // no case
    expect(await (await review(game({ itemId }, sara))).json()).toEqual({ requested: true });
    const first = await prisma.discoverCase.findFirstOrThrow({ where: { itemId } });
    await prisma.discoverCase.update({ where: { number: first.number }, data: { acknowledgedAt: new Date(), nextAlertAt: null } }); // a moderator saw it
    expect(await (await review(game({ itemId }, sara))).json()).toEqual({ requested: true });
    expect(await read(first.number)).toMatchObject({ reviewAt: first.reviewAt, acknowledgedAt: expect.any(Date) }); // same hold: the same request
    // The hold is lifted and set again by the listing tool, which does not touch the appeal.
    expect(await releaseHold(listingId, huda.id)).toBe(true);
    await ready(itemId, false, new Date(Date.now() + 3_600_000));
    expect(await holdListing(listingId, 'policy', huda.id)).toBe(true);
    warn.mockClear();
    expect(await (await review(game({ itemId }, sara))).json()).toEqual({ requested: true });
    const second = await read(first.number);
    expect(second.reviewAt!.getTime()).toBeGreaterThan(first.reviewAt!.getTime());
    expect(second).toMatchObject({ acknowledgedAt: null, closedAt: null, nextAlertAt: expect.any(Date) });
    expect(second.heldAt!.getTime()).toBeGreaterThan(first.heldAt!.getTime());
    expect(warn).toHaveBeenCalledWith('Discover case #' + first.number);
    expect(await prisma.discoverCase.count({ where: { itemId } })).toBe(1);
    // Another tap for the same hold is still a retry.
    warn.mockClear();
    expect(await (await review(game({ itemId }, sara))).json()).toEqual({ requested: true });
    expect(await read(first.number)).toMatchObject({ reviewAt: second.reviewAt });
    expect(warn).not.toHaveBeenCalled();
    // The queue offers Release for it: the case is about the hold there is.
    expect((await (await list()).json()).cases.find((row: { number: number }) => row.number === first.number)).toMatchObject({ held: true });
  });

  it('lets the maker ask about a check that said no, and a person list it or keep it off', async () => {
    const { itemId, listingId, ref } = await page(true);
    expect((await review(game({ itemId }, omar))).status).toBe(404);
    expect(await (await review(game({ itemId }, sara))).json()).toEqual({ requested: true });
    const opened = await prisma.discoverCase.findFirstOrThrow({ where: { itemId } });
    expect(opened).toMatchObject({ reason: 'review', reporterId: null, listingId, closedAt: null });
    const shown = async () => (await (await list()).json()).cases.find((row: { number: number }) => row.number === opened.number);
    expect(await shown()).toMatchObject({ held: false, refused: 'policy', openPath: `/a/${ref.id}/v/1` });
    expect(await discoverStatus(ref)).toMatchObject({ state: 'needs_changes', review: { state: 'asked', at: opened.reviewAt!.toISOString() } });
    const before = await prisma.discoverListing.findUniqueOrThrow({ where: { id: listingId } });
    expect((await change(opened.number, 'release')).status).toBe(200);
    expect(await discoverStatus(ref)).toMatchObject({ state: 'on_discover', reason: null });
    const after = await prisma.discoverListing.findUniqueOrThrow({ where: { id: listingId } });
    expect(after).toMatchObject({ heldReason: null, epoch: before.epoch + 1, listedAt: expect.any(Date) });
    expect((await read(opened.number)).closedAt).toBeInstanceOf(Date);
    // A late answer to the old question cannot take it back
    expect((await acceptCheckResult({ listingId, epoch: before.epoch, outcome: { kind: 'needs_changes', reason: 'policy' } })).accepted).toBe(false);
    expect((await review(game({ itemId }, sara))).status).toBe(404); // nothing left to ask about
  });

  it('never lists on the old answer once another check has replaced the finding', async () => {
    const { itemId, listingId, ref } = await page(true);
    expect((await review(game({ itemId }, sara))).status).toBe(200);
    const opened = await prisma.discoverCase.findFirstOrThrow({ where: { itemId } });
    const old = opened.heldRev!;
    // The picture check answers after the words did, on the same question, and finds something else
    const { epoch } = await prisma.discoverListing.findUniqueOrThrow({ where: { id: listingId } });
    const prior = { jobId: 'job-' + randomUUID(), fingerprint: 'print-' + randomUUID() };
    await prisma.decisionReceipt.create({ data: { ...prior, slot: 'text-check', subjectRef: 'l:' + listingId, claim: 1, verdict: {}, applied: true } });
    const replaced = await prisma.$transaction((tx) => acceptCheckResult(
      { listingId, epoch, outcome: { kind: 'needs_changes', reason: 'policy_hate' } }, undefined, { tx, replace: { ...prior, claim: 2, waitForPicture: false } }));
    await prisma.decisionReceipt.delete({ where: { jobId: prior.jobId } });
    expect(replaced.accepted).toBe(true);
    // The request ended with the answer it was about, and that answer can no longer be approved
    expect((await read(opened.number)).closedAt).toBeInstanceOf(Date);
    expect(await approveRefused(listingId, old, 'admin-' + id)).toBe(false);
    expect(await discoverStatus(ref)).toMatchObject({ state: 'needs_changes', review: { state: 'open' } });
  });

  it('keeps an appeal that was asked before the finding was part of what a case stores, and answers it either way', async () => {
    const waiting = async () => {
      const made = await page(true);
      expect((await review(game({ itemId: made.itemId }, sara))).status).toBe(200);
      const { number, heldRev } = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: made.itemId } });
      // As it was written until now: the listing and the question, not the finding
      await prisma.discoverCase.update({ where: { number }, data: { heldRev: heldRev!.split(':', 3).join(':') } });
      // Brought in line again, which closes a request whose answer has gone
      await setOnDiscover(made.ref, { on: true }, sara.id);
      expect(await discoverStatus(made.ref)).toMatchObject({ review: { state: 'asked' } });
      // A second tap is the same request
      expect((await review(game({ itemId: made.itemId }, sara))).status).toBe(200);
      expect(await prisma.discoverCase.count({ where: { itemId: made.itemId } })).toBe(1);
      expect((await (await list()).json()).cases.find((row: { number: number }) => row.number === number)).toMatchObject({ refused: 'policy' });
      return { ...made, number };
    };
    const yes = await waiting();
    expect((await change(yes.number, 'release')).status).toBe(200);
    expect(await discoverStatus(yes.ref)).toMatchObject({ state: 'on_discover' });
    const no = await waiting();
    expect((await change(no.number, 'close')).status).toBe(200);
    expect(await discoverStatus(no.ref)).toMatchObject({ review: { state: 'kept_off' } });
  });

  it('remembers a person kept it off: the maker is told, and that finding on that version is not asked about again', async () => {
    const { itemId, listingId, ref } = await page(true);
    expect(await discoverStatus(ref)).toMatchObject({ state: 'needs_changes', review: { state: 'open' } });
    expect((await review(game({ itemId }, sara))).status).toBe(200);
    const { number } = await prisma.discoverCase.findFirstOrThrow({ where: { itemId } });
    expect((await change(number, 'close')).status).toBe(200);
    expect(await discoverStatus(ref)).toMatchObject({ state: 'needs_changes', review: { state: 'kept_off', at: expect.any(String) } });
    const again = await review(game({ itemId }, sara));
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: 'already_reviewed' });
    expect(await prisma.discoverCase.count({ where: { itemId, closedAt: null } })).toBe(0);
    // Off and on again is the same version with the same answer
    await setOnDiscover(ref, { on: false }, sara.id);
    await setOnDiscover(ref, { on: true }, sara.id);
    expect(await discoverStatus(ref)).toMatchObject({ state: 'needs_changes', review: { state: 'kept_off' } });
    // Another finding on it is another question
    await prisma.discoverListing.update({ where: { id: listingId }, data: { reasonCode: 'policy_hate', heldReason: 'policy_hate' } });
    expect(await discoverStatus(ref)).toMatchObject({ review: { state: 'open' } });
    expect((await review(game({ itemId }, sara))).status).toBe(200);
  });

  it('lets the maker ask about a possible password or key, and a person list it or keep it off', async () => {
    const secret = async () => {
      const made = await page();
      await prisma.discoverListing.update({ where: { id: made.listingId }, data: { state: 'cant_verify', reasonCode: 'secret_found', listedAt: null } });
      expect(await discoverStatus(made.ref)).toMatchObject({ state: 'cant_verify', review: { state: 'open' } });
      expect((await review(game({ itemId: made.itemId }, sara))).status).toBe(200);
      const { number } = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: made.itemId } });
      expect((await (await list()).json()).cases.find((row: { number: number }) => row.number === number)).toMatchObject({ held: false, refused: 'secret_found' });
      return { ...made, number };
    };
    const yes = await secret();
    expect((await change(yes.number, 'release')).status).toBe(200);
    const listed = await discoverStatus(yes.ref);
    expect(listed).toMatchObject({ state: 'on_discover', reason: null });
    expect(listed.review).toBeUndefined();
    const no = await secret();
    expect((await change(no.number, 'close')).status).toBe(200);
    expect(await discoverStatus(no.ref)).toMatchObject({ state: 'cant_verify', review: { state: 'kept_off' } });
    expect((await review(game({ itemId: no.itemId }, sara))).status).toBe(409);
  });

  it('has nothing to ask about when a check only could not finish', async () => {
    const { itemId, listingId, ref } = await page();
    await prisma.discoverListing.update({ where: { id: listingId }, data: { state: 'cant_verify', reasonCode: 'check_unavailable', listedAt: null } });
    expect((await discoverStatus(ref)).review).toBeUndefined();
    expect((await review(game({ itemId }, sara))).status).toBe(404);
  });

  it('ends the request when a new version is published, and the new one is checked on its own', async () => {
    const { itemId, ref } = await page(true);
    expect((await review(game({ itemId }, sara))).status).toBe(200);
    const { number } = await prisma.discoverCase.findFirstOrThrow({ where: { itemId } });
    await prisma.artifactVersion.create({ data: { artifactId: ref.id, number: 2, fileKey: randomUUID(), sizeBytes: 10 } });
    await prisma.artifact.update({ where: { id: ref.id }, data: { latestVersion: 2, publishedVersion: 2 } });
    const status = await discoverStatus(ref);
    expect(status).toMatchObject({ state: 'checking', version: 2 });
    expect(status.review).toBeUndefined();
    expect(await read(number)).toMatchObject({ closedAt: expect.any(Date), nextAlertAt: null });
    expect((await (await list()).json()).cases.find((row: { number: number }) => row.number === number)).toBeUndefined();
  });

  it('lists nothing when what the check refused is not what is there any more', async () => {
    const { itemId, listingId, ref } = await page(true);
    expect((await review(game({ itemId }, sara))).status).toBe(200);
    const { number } = await prisma.discoverCase.findFirstOrThrow({ where: { itemId } });
    await prisma.artifact.update({ where: { id: ref.id }, data: { publishedTitle: 'Another name' } });
    const refused = await change(number, 'release');
    expect(refused.status).toBe(409);
    expect((await prisma.discoverListing.findUniqueOrThrow({ where: { id: listingId } })).state).not.toBe('on_discover');
    // The page is being checked under its new name, so there is nothing left for a person to answer
    expect((await read(number)).closedAt).toBeInstanceOf(Date);
    expect((await (await list()).json()).cases.find((row: { number: number }) => row.number === number)).toBeUndefined();
  });

  it('ends the request when the page is taken off Discover, unpublished or renamed', async () => {
    const asked = async () => {
      const made = await page(true);
      expect((await review(game({ itemId: made.itemId }, sara))).status).toBe(200);
      const { number } = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: made.itemId } });
      return { ...made, number };
    };
    const over = async (number: number) => {
      expect(await read(number)).toMatchObject({ closedAt: expect.any(Date), nextAlertAt: null });
      expect((await (await list()).json()).cases.find((row: { number: number }) => row.number === number)).toBeUndefined();
    };
    const off = await asked();
    await setOnDiscover(off.ref, { on: false }, sara.id);
    await over(off.number);
    // Turned on again, the same answer comes back and can be asked about again
    await setOnDiscover(off.ref, { on: true }, sara.id);
    expect(await discoverStatus(off.ref)).toMatchObject({ state: 'needs_changes', review: { state: 'open' } });
    expect((await review(game({ itemId: off.itemId }, sara))).status).toBe(200);
    expect((await read(off.number)).closedAt).toBeNull();

    const unpublished = await asked();
    await prisma.artifact.update({ where: { id: unpublished.ref.id }, data: { publishedVersion: null } });
    // Unpublishing brings the listings in line in its own step
    await prisma.$transaction((tx) => reconcileDiscover(tx, unpublished.ref));
    await over(unpublished.number);

    const renamed = await asked();
    await prisma.artifact.update({ where: { id: renamed.ref.id }, data: { publishedTitle: 'Another name' } });
    expect(await discoverStatus(renamed.ref)).toMatchObject({ state: 'checking' });
    await over(renamed.number);
  });

  it('keeps a request open as a hold when a person holds the page from it', async () => {
    const { itemId, ref } = await page(true);
    expect((await review(game({ itemId }, sara))).status).toBe(200);
    const { number } = await prisma.discoverCase.findFirstOrThrow({ where: { itemId } });
    expect((await change(number, 'hold')).status).toBe(200);
    expect(await read(number)).toMatchObject({ closedAt: null, heldRev: String(await holdsOf(itemId)) });
    await discoverStatus(ref);
    expect((await read(number)).closedAt).toBeNull();
  });

  it('serializes a review request with a report being written for the same listing', async () => {
    const { itemId, listingId } = await page();
    const first = await send(listingId);
    expect((await change(first.number, 'hold')).status).toBe(200);
    expect((await change(first.number, 'close')).status).toBe(200);
    expect(await releaseHold(listingId, huda.id)).toBe(true);
    await ready(itemId, false, new Date(Date.now() + 3_600_000));
    expect(await holdListing(listingId, 'policy', huda.id)).toBe(true);
    // The same person's new report is being written (not committed) when the maker asks.
    let inserted!: (pid: number) => void;
    let commit!: () => void;
    const written = new Promise<number>((resolve) => (inserted = resolve));
    const gate = new Promise<void>((resolve) => (commit = resolve));
    const writer = prisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'discover-report-on:' + listingId}))`;
      await tx.discoverCase.create({ data: { itemId, listingId, reporterId: omar.id, reason: 'scam', text: note } });
      inserted(pid);
      await gate;
    });
    writer.catch(() => undefined); // its failure is raised below, where the test waits for it, never as an unhandled rejection
    let asking: Promise<Response> | undefined;
    let response: Response | undefined;
    try {
      // A failure of the writer's own setup ends the wait with that failure, instead of waiting for a pid that never comes
      const writerPid = await Promise.race([written, writer.then(() => Promise.reject(new Error('the writer ended before its report was in place')))]);
      asking = review(game({ itemId }, sara));
      // The request must be waiting for the report's own lock (a connection blocked by the writer, on the listing's advisory lock), and not
      // merely be slow, or stopped by something else, before the report commits.
      let blocked = false;
      for (let wait = 0; wait < 50 && !blocked; wait++) {
        const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory' AND ${writerPid}::int = ANY(pg_blocking_pids(pid))`;
        blocked = n > 0;
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(blocked).toBe(true);
    } finally {
      // Whatever happened above, the writer is let go and every request that started is settled
      commit();
      await writer.catch(() => undefined);
      if (asking) response = await asking.catch(() => new Response(null, { status: 500 }));
    }
    await writer; // a writer that failed fails the test with its own error
    expect(response).toBeDefined();
    expect(response!.status).toBe(200);
    expect(await response!.json()).toEqual({ requested: true });
    const open = await prisma.discoverCase.findMany({ where: { itemId, closedAt: null }, orderBy: { number: 'asc' } });
    expect(open.map((row) => [row.reason, row.reporterId])).toEqual([['scam', omar.id], ['review', null]]);
    expect(await read(first.number)).toMatchObject({ closedAt: expect.any(Date), reviewAt: null });
  });

  it('sends one alert for a listing in an escalation interval, whatever number of cases is due, and the others wait for the next', async () => {
    const { listingId } = await page();
    const first = await send(listingId);
    const second = await (async () => {
      expect((await report(game({ listingId, reason: 'other' }, huda))).status).toBe(200);
      return prisma.discoverCase.findFirstOrThrow({ where: { listingId, reporterId: huda.id } });
    })();
    // Every other open case is out of the way, so a sweep counts only this listing.
    await prisma.discoverCase.updateMany({ where: { closedAt: null, listingId: { not: listingId } }, data: { acknowledgedAt: new Date() } });
    const due = new Date(Date.now() + 60_000);
    const makeDue = () => prisma.discoverCase.updateMany({ where: { listingId }, data: { nextAlertAt: new Date(due.getTime() - 1000), alertedAt: null, acknowledgedAt: null } });
    await makeDue();
    warn.mockClear();
    expect(await alertCases(due)).toBe(1);
    expect(warn.mock.calls).toEqual([['Discover case #' + first.number]]);
    // The other is still due, and is not sent while its listing has had an alert in the interval.
    expect(await alertCases(new Date(due.getTime() + 1000))).toBe(0);
    expect((await read(second.number)).nextAlertAt!.getTime()).toBeLessThan(due.getTime());
    expect(await alertCases(new Date(due.getTime() + ESCALATION_MS))).toBe(1);
    expect(warn.mock.calls[1]).toEqual(['Discover case #' + second.number]);
    // Two processes that find both due together send one.
    await makeDue();
    warn.mockClear();
    const together = await Promise.all([alertCases(due), alertCases(due)]);
    expect(together.sort()).toEqual([0, 1]);
    expect(warn).toHaveBeenCalledTimes(1);
    // A case of its own listing's interval does not hold back another listing, or its own reopened request.
    const other = await page();
    const alone = await send(other.listingId);
    expect(await alertCases(new Date(due.getTime() + 2000), alone.number)).toBe(0); // alerted when it was reported, not due again yet
  });

  it('lifts only the item\'s own hold from a case, and leaves a hold it inherits from a page that is gone', async () => {
    const original = await page();
    const copy = await page(false, original.ref.id);
    const reporter = await person('Reporter');
    expect((await report(game({ listingId: copy.listingId, reason: 'scam' }, reporter))).status).toBe(200);
    const { number } = await prisma.discoverCase.findFirstOrThrow({ where: { listingId: copy.listingId } });
    expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
    expect((await change(number, 'hold')).status).toBe(200); // the copy has a hold of its own, besides the one it inherits
    await prisma.artifact.delete({ where: { id: original.ref.id } });
    const rows = () => prisma.discoverHold.count({ where: { sourceId: original.ref.id, releasedAt: null } });
    expect(await rows()).toBeGreaterThan(0);
    const shown = (await (await list()).json()).cases.find((row: { number: number }) => row.number === number);
    expect(shown).toMatchObject({ held: true, orphan: null });
    expect((await change(number, 'release')).status).toBe(200);
    // What the case showed is lifted. The other decision stays: the copy is still held, by a hold the case did not show.
    expect(await rows()).toBeGreaterThan(0);
    expect((await discoverStatus(copy.ref)).held).toBe(true);
    expect(await prisma.discoverItem.findUniqueOrThrow({ where: { id: copy.itemId } })).toMatchObject({ universeHold: null });
  });

  it('lifts an orphaned hold from its case even when the copy once had a hold of its own that was lifted', async () => {
    const original = await page();
    const copy = await page(false, original.ref.id);
    expect(await holdListing(copy.listingId, 'policy', huda.id)).toBe(true);
    expect(await releaseHold(copy.listingId, huda.id)).toBe(true); // the copy's own hold is history: its last event is a release
    await ready(copy.itemId, false, new Date(Date.now() + 3_600_000));
    expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
    await prisma.artifact.delete({ where: { id: original.ref.id } });
    expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
    const appeal = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: copy.itemId } });
    const shown = (await (await list()).json()).cases.find((row: { number: number }) => row.number === appeal.number);
    expect(shown).toMatchObject({ held: true, source: null, orphan: expect.any(String) });
    expect((await change(appeal.number, 'release', { orphan: shown.orphan })).status).toBe(200);
    expect(await prisma.discoverHold.count({ where: { sourceId: original.ref.id, releasedAt: null } })).toBe(0);
    expect((await discoverStatus(copy.ref)).state).toBe('checking');
  });

  it('treats a hold that reaches a copy from an original that was released and held again as a new request', async () => {
    const original = await page();
    const copy = await page(false, original.ref.id);
    expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
    expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
    const first = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: copy.itemId } });
    await prisma.discoverCase.update({ where: { number: first.number }, data: { acknowledgedAt: new Date(), nextAlertAt: null } });
    // The same hold: a retry
    warn.mockClear();
    expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
    expect(await read(first.number)).toMatchObject({ reviewAt: first.reviewAt, acknowledgedAt: expect.any(Date) });
    expect(warn).not.toHaveBeenCalled();
    // The original is released and held again: the hold that reaches the copy is another one
    expect(await releaseHold(original.listingId, huda.id)).toBe(true);
    await ready(original.itemId, false, new Date(Date.now() + 3_600_000));
    expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
    expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
    const second = await read(first.number);
    expect(second.reviewAt!.getTime()).toBeGreaterThan(first.reviewAt!.getTime());
    expect(second).toMatchObject({ acknowledgedAt: null, closedAt: null });
    expect(warn).toHaveBeenCalledWith('Discover case #' + first.number);
    expect(await prisma.discoverCase.count({ where: { itemId: copy.itemId } })).toBe(1);
  });

  it('answers a hold that was lifted as lifted when only bringing the copies in line failed on the guarded route, and keeps the plain route\'s retry answer', async () => {
    for (const route of ['plain', 'guarded'] as const) {
      const original = await page();
      await page(false, original.ref.id);
      expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
      const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      let calls = 0;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((...args: unknown[]) => {
        calls += 1;
        return calls === 2 ? Promise.reject(new Error('the copies could not be reached')) : real(...args);
      }) as never);
      const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const address = 'https://orbit.example.test/api/admin/discover/listings/' + original.listingId + '/hold';
        const gen = await holdsOf(original.itemId);
        const response = route === 'plain'
          ? await liftAll(new NextRequest(address, { method: 'DELETE' }), { params: Promise.resolve({ id: original.listingId }) })
          : await lift(new NextRequest(address + '/' + gen, { method: 'DELETE' }), { params: Promise.resolve({ id: original.listingId, holdGen: String(gen) }) });
        // The plain route has always answered 500 for this, so its callers ask again (and asking again finishes the job)
        expect(response.status).toBe(route === 'plain' ? 500 : 200);
        if (route === 'guarded') expect(await response.json()).toEqual({ released: true, reconciling: true });
      } finally {
        spy.mockRestore();
        log.mockRestore();
      }
      expect((await discoverStatus(original.ref)).held).toBeUndefined();
    }
  });

  it('does not let listings that cannot send fill the sweep batch', async () => {
    const waiting = await page();
    const blocked = await page();
    await send(waiting.listingId);
    await send(blocked.listingId);
    const huda2 = await person('Huda2');
    await report(game({ listingId: blocked.listingId, reason: 'other' }, huda2));
    await prisma.discoverCase.updateMany({ where: { closedAt: null, listingId: { notIn: [waiting.listingId, blocked.listingId] } }, data: { acknowledgedAt: new Date() } });
    const now = new Date(Date.now() + 60_000);
    // The blocked listing: one case alerted a moment ago (still inside its interval), another due long ago. The other listing is due later.
    const [first, second] = await prisma.discoverCase.findMany({ where: { listingId: blocked.listingId }, orderBy: { number: 'asc' } });
    await prisma.discoverCase.update({ where: { number: first.number }, data: { alertedAt: new Date(now.getTime() - 1000), nextAlertAt: new Date(now.getTime() + ESCALATION_MS), acknowledgedAt: null } });
    await prisma.discoverCase.update({ where: { number: second.number }, data: { alertedAt: null, nextAlertAt: new Date(now.getTime() - 3_600_000), acknowledgedAt: null } });
    const other = await prisma.discoverCase.findFirstOrThrow({ where: { listingId: waiting.listingId } });
    await prisma.discoverCase.update({ where: { number: other.number }, data: { alertedAt: null, nextAlertAt: new Date(now.getTime() - 1000), acknowledgedAt: null } });
    const before = { ...sweepLimits };
    sweepLimits.batch = 1;
    try {
      warn.mockClear();
      expect(await alertCases(now)).toBe(1);
      expect(warn.mock.calls).toEqual([['Discover case #' + other.number]]);
    } finally {
      Object.assign(sweepLimits, before);
    }
  });

  it('lifts exactly the orphaned holds the case showed: a page deleted after the check is not lifted with them', async () => {
    const ancestor = await page(); // B: still there, held
    const middle = await page(false, ancestor.ref.id); // A: will be deleted
    const copy = await page(false, middle.ref.id); // C: the copy with the appeal
    await prisma.artifact.update({ where: { id: copy.ref.id }, data: { copyAncestors: [middle.ref.id, ancestor.ref.id] } });
    expect(await holdListing(ancestor.listingId, 'policy', huda.id)).toBe(true);
    expect(await holdListing(middle.listingId, 'policy', huda.id)).toBe(true);
    await prisma.artifact.delete({ where: { id: middle.ref.id } });
    const shown = orphanToken(await orphanSources(prisma, copy.itemId));
    expect(shown).toMatch(/^[0-9a-f]{24}$/);
    const open = (source: string) => prisma.discoverHold.count({ where: { sourceId: source, releasedAt: null } });
    expect(await open(middle.ref.id)).toBeGreaterThan(0);
    // The other ancestor is deleted after the case's check and before the release reads what to lift
    const interleave = async () => { await prisma.artifact.delete({ where: { id: ancestor.ref.id } }); };
    const confirm = (sources: string[]) => orphanToken(sources) === shown;
    await expect(releaseHold(copy.listingId, huda.id, undefined, undefined, interleave, 'orphans', confirm)).rejects.toMatchObject({ status: 409 });
    expect(await open(middle.ref.id)).toBeGreaterThan(0);
    expect(await open(ancestor.ref.id)).toBeGreaterThan(0);
    expect((await discoverStatus(copy.ref)).held).toBe(true);
    // Looking again shows both, and lifting both is what the tool for that does
    expect(orphanToken(await orphanSources(prisma, copy.itemId))).not.toBe(shown);
  });

  it('refuses a case Release whose orphan token is not the set of holds now locked, and lifts nothing', async () => {
    const original = await page();
    const copy = await page(false, original.ref.id);
    expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
    await prisma.artifact.delete({ where: { id: original.ref.id } });
    expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
    const appeal = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: copy.itemId } });
    const shown = (await (await list()).json()).cases.find((row: { number: number }) => row.number === appeal.number);
    expect(shown.orphan).toMatch(/^[0-9a-f]{24}$/);
    const wrong = shown.orphan === '0'.repeat(24) ? '1'.repeat(24) : '0'.repeat(24);
    expect((await change(appeal.number, 'release', { orphan: wrong })).status).toBe(409);
    expect(await prisma.discoverHold.count({ where: { sourceId: original.ref.id, releasedAt: null } })).toBeGreaterThan(0);
    expect((await change(appeal.number, 'release', { orphan: shown.orphan })).status).toBe(200);
    expect(await prisma.discoverHold.count({ where: { sourceId: original.ref.id, releasedAt: null } })).toBe(0);
  });

  it('does not give an appeal about the item\'s own hold authority over holds from a page that is deleted later', async () => {
    const ancestor = await page();
    const copy = await page(false, ancestor.ref.id);
    await prisma.artifact.update({ where: { id: copy.ref.id }, data: { copyAncestors: [ancestor.ref.id] } });
    expect(await holdListing(ancestor.listingId, 'policy', huda.id)).toBe(true);
    expect(await holdListing(copy.listingId, 'policy', huda.id)).toBe(true);
    expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
    const appeal = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: copy.itemId } });
    expect(appeal.heldRev).toMatch(/^\d+$/); // opened for the copy's own hold
    // The copy's own hold is lifted, then the page that still holds it is deleted: the case is about neither
    expect(await releaseHold(copy.listingId, huda.id, undefined, undefined, undefined, 'own')).toBe(true);
    await prisma.artifact.delete({ where: { id: ancestor.ref.id } });
    const token = orphanToken(await orphanSources(prisma, copy.itemId));
    const shown = (await (await list()).json()).cases.find((row: { number: number }) => row.number === appeal.number);
    expect(shown).toMatchObject({ orphan: null, held: false });
    expect((await change(appeal.number, 'release', { orphan: token })).status).toBe(409);
    expect(await prisma.discoverHold.count({ where: { sourceId: ancestor.ref.id, releasedAt: null } })).toBeGreaterThan(0);
    expect((await prisma.discoverCase.findUniqueOrThrow({ where: { number: appeal.number } })).closedAt).toBeNull();
  });

  const guide = () => readFileSync(join(process.cwd(), 'docs/RELEASE-0.5.0-MIGRATIONS.md'), 'utf8');
  const queryOf = (label: string) => {
    const found = guide().match(new RegExp('\\*\\*' + label + ':\\*\\* `([^`]+)`'));
    expect(found).not.toBeNull();
    return found![1];
  };

  it('lists open cases with the inventory query of the rollback handoff, hiding the reason of the operator\'s own listings', async () => {
    const query = queryOf('Inventory query');
    expect(query).not.toMatch(/reporter_id|"text"/);
    expect(query).toContain("'<operator user id>'");
    const listing = await page();
    expect(await (await report(game({ listingId: listing.listingId, reason: 'scam', text: note }, omar))).json()).toEqual({ reported: true });
    const found = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: listing.itemId } });
    const run = async (operator: string) => {
      const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(query.replace('<operator user id>', operator));
      return rows.find((row) => row.number === found.number)!;
    };
    expect(Object.keys(await run(huda.id)).sort()).toEqual(['appeal', 'appeal_listing_id', 'created_at', 'listing_id', 'number', 'reason', 'shown_title', 'version']);
    expect(await run(huda.id)).toMatchObject({ reason: 'scam', listing_id: listing.listingId, appeal_listing_id: listing.listingId, version: 1 });
    // sara owns the page: her own listing shows no category, and the case is still there to be handed to someone else
    expect(await run(sara.id)).toMatchObject({ reason: null, listing_id: listing.listingId });
    expect(queryOf('Count query')).toMatch(/max\("number"\)/);
    expect(await prisma.$queryRawUnsafe<unknown[]>(queryOf('Count query'))).toHaveLength(1);
  });

  it('expires the new Discover events with the expiry query of the rollback guide, and only those the new sweeper would', async () => {
    const query = queryOf('Expiry query');
    const old = new Date(Date.now() - 40 * 86_400_000);
    const tag = 'expiry-' + id;
    const row = (action: string, at: Date) =>
      prisma.artifactFact.create({ data: { artifactId: tag, version: 1, action, occurredAt: at, ...(action === 'open' ? { surface: 'public', viewer: 'guest' } : {}) } });
    try {
      const gone = [await row('open', old), await row('impression', old), await row('template_impression', old), await row('discover_open', old), await row('template_open', old)];
      // a recent row, and a row that is a record. An Orbit from before the release has no sweeper at all, so `open` is in the query too
      const kept = [await row('impression', new Date()), await row('open', new Date()), await row('share', old)];
      await prisma.$executeRawUnsafe(query);
      expect(await prisma.artifactFact.count({ where: { id: { in: gone.map((one) => one.id) } } })).toBe(0);
      expect(await prisma.artifactFact.count({ where: { id: { in: kept.map((one) => one.id) } } })).toBe(3);
      // The verification query counts what is left and what is past the window, and reaches zero after the expiry query ran
      const verify = queryOf('Verification query');
      const mine = async () => {
        const [row] = await prisma.$queryRawUnsafe<Array<{ past_window: bigint; left: bigint }>>(verify);
        return { past: Number(row.past_window), left: Number(row.left) };
      };
      const stale = await row('impression', old);
      expect((await mine()).past).toBeGreaterThan(0);
      await prisma.$executeRawUnsafe(query);
      expect((await mine()).past).toBe(0);
      expect(await prisma.artifactFact.count({ where: { id: stale.id } })).toBe(0);
    } finally {
      await prisma.artifactFact.deleteMany({ where: { artifactId: tag } });
    }
  });

  it('shows the source listing and the hold count of the same hold when another admin replaces the hold while the panel reads', async () => {
    const original = await page();
    const copy = await page(false, original.ref.id);
    expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
    const before = await holdsOf(original.itemId);
    const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    let reads = 0;
    let replaced = false;
    const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((first: unknown, ...rest: unknown[]) => {
      if (typeof first !== 'function' || replaced) return real(first, ...rest);
      return real(async (tx: Record<string, unknown>) => {
        const model = tx.discoverItem as Record<string, unknown>;
        const find = model.findUnique as (...a: unknown[]) => Promise<unknown>;
        const wrapped = new Proxy(tx, {
          get(target, key, receiver) {
            if (key !== 'discoverItem') return Reflect.get(target, key, receiver);
            return new Proxy(model, {
              get(m, method, who) {
                if (method !== 'findUnique') return Reflect.get(m, method, who);
                return async (...args: unknown[]) => {
                  const result = await find.apply(m, args);
                  reads += 1;
                  // The second read is the source item: right after it, another admin lifts the hold and sets it again
                  if (reads === 2 && !replaced) {
                    replaced = true;
                    expect(await releaseHold(original.listingId, huda.id)).toBe(true);
                    await ready(original.itemId, false, new Date(Date.now() + 3_600_000));
                    expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
                  }
                  return result;
                };
              },
            });
          },
        });
        return (first as (t: unknown) => Promise<unknown>)(wrapped);
      }, ...rest);
    }) as never);
    let shown: Awaited<ReturnType<typeof reviewHoldSource>>;
    try {
      shown = await reviewHoldSource(copy.itemId);
    } finally {
      spy.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(await holdsOf(original.itemId)).toBeGreaterThan(before);
    // What it showed is the hold there was when it read, with the count of that same moment
    expect(shown?.source).toMatchObject({ id: original.listingId, holdGen: before });
  });

  it('does not let an appeal for one inherited hold release the hold that replaced it after the source was deleted', async () => {
    const original = await page();
    const copy = await page(false, original.ref.id);
    expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
    expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
    const appeal = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: copy.itemId } });
    expect(appeal.heldRev).toMatch(/^via:[^:]+:[^:]+:\d+$/);
    // Another admin lifts that hold and sets a new one (the source is still there), then the page is deleted: the new hold keeps reaching the copy
    expect(await releaseHold(original.listingId, huda.id)).toBe(true);
    await ready(original.itemId, false, new Date(Date.now() + 3_600_000));
    expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
    await prisma.artifact.delete({ where: { id: original.ref.id } });
    const token = orphanToken(await orphanSources(prisma, copy.itemId));
    const shown = (await (await list()).json()).cases.find((row: { number: number }) => row.number === appeal.number);
    expect(shown).toMatchObject({ orphan: null, held: false });
    expect((await change(appeal.number, 'release', { orphan: token })).status).toBe(409);
    expect(await prisma.discoverHold.count({ where: { sourceId: original.ref.id, releasedAt: null } })).toBeGreaterThan(0);
    expect((await read(appeal.number)).closedAt).toBeNull();
  });

  it('offers the release of orphaned holds beside a live source whatever order their ids sort in, and leaves the live hold held', async () => {
    for (const goneIsFirst of [true, false]) {
      const first = await page();
      const second = await page();
      const [low, high] = [first, second].sort((a, b) => (a.ref.id < b.ref.id ? -1 : 1));
      const [gone, live] = goneIsFirst ? [low, high] : [high, low];
      const copy = await page(false, low.ref.id);
      await prisma.artifact.update({ where: { id: copy.ref.id }, data: { copyAncestors: [low.ref.id, high.ref.id] } });
      expect(await holdListing(low.listingId, 'policy', huda.id)).toBe(true);
      expect(await holdListing(high.listingId, 'policy', huda.id)).toBe(true);
      expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
      const appeal = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: copy.itemId } });
      await prisma.artifact.delete({ where: { id: gone.ref.id } });
      const shown = (await (await list()).json()).cases.find((row: { number: number }) => row.number === appeal.number);
      // Both are shown: the live source to inspect and the release of what the deleted page held, with its confirmation
      expect(shown).toMatchObject({ held: true, orphan: expect.stringMatching(/^[0-9a-f]{24}$/), source: { id: live.listingId } });
      expect((await change(appeal.number, 'release', { orphan: shown.orphan })).status).toBe(200);
      expect(await prisma.discoverHold.count({ where: { sourceId: gone.ref.id, releasedAt: null } })).toBe(0);
      expect(await prisma.discoverHold.count({ where: { sourceId: live.ref.id, releasedAt: null } })).toBeGreaterThan(0);
      expect((await discoverStatus(copy.ref)).held).toBe(true);
    }
  });

  it('lifts a human hold from a case without erasing the check verdict kept under it, while the listing tool lifts both', async () => {
    const { ref, itemId, listingId } = await page(true); // a check said Needs changes
    const verdict = async () => (await prisma.discoverListing.findUniqueOrThrow({ where: { id: listingId } })).heldReason;
    expect(await verdict()).toBe('policy');
    expect(await holdListing(listingId, 'policy', huda.id)).toBe(true);
    expect(await verdict()).toBe('policy');
    expect(await (await review(game({ itemId }, sara))).json()).toEqual({ requested: true });
    const appeal = await prisma.discoverCase.findFirstOrThrow({ where: { itemId } });
    expect((await change(appeal.number, 'release')).status).toBe(200);
    // The human hold is lifted; the check's decision stays and is restored, not asked again
    expect(await verdict()).toBe('policy');
    expect(await prisma.discoverItem.findUniqueOrThrow({ where: { id: itemId } })).toMatchObject({ universeHold: null });
    expect(await discoverStatus(ref)).toMatchObject({ state: 'needs_changes' });
    // The listing tool says it lifts both: the hold and the verdict, and the version is checked again
    expect(await holdListing(listingId, 'policy', huda.id)).toBe(true);
    const address = 'https://orbit.example.test/api/admin/discover/listings/' + listingId + '/hold';
    expect((await liftAll(new NextRequest(address, { method: 'DELETE' }), { params: Promise.resolve({ id: listingId }) })).status).toBe(200);
    expect(await verdict()).toBeNull();
    expect(await discoverStatus(ref)).toMatchObject({ state: 'checking' });
  });

  it('refuses a case Release for an inherited appeal when the item has no hold of its own, even with a check verdict kept, and the case stays open', async () => {
    const original = await page();
    const copy = await page(true, original.ref.id); // the copy's check said Needs changes
    expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
    expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
    const appeal = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: copy.itemId } });
    expect(appeal.heldRev).toMatch(/^via:/);
    const events = () => prisma.discoverEvent.count({ where: { itemId: copy.itemId, kind: 'hold' } });
    const before = await events();
    expect((await change(appeal.number, 'release')).status).toBe(404);
    expect(await events()).toBe(before);
    expect(await read(appeal.number)).toMatchObject({ closedAt: null, acknowledgedAt: null, handledBy: null });
    expect((await read(appeal.number)).nextAlertAt).not.toBeNull();
    expect((await prisma.discoverListing.findUniqueOrThrow({ where: { id: copy.listingId } })).heldReason).toBe('policy');
    // The same through the source panel's guarded route for the copy itself
    const guarded = 'https://orbit.example.test/api/admin/discover/listings/' + copy.listingId + '/hold/' + (await holdsOf(copy.itemId));
    const response = await lift(new NextRequest(guarded, { method: 'DELETE' }), { params: Promise.resolve({ id: copy.listingId, holdGen: String(await holdsOf(copy.itemId)) }) });
    expect(await response.json()).toEqual({ released: false });
    expect(await events()).toBe(before);
  });

  it('takes eligibility and the hold revision of an appeal from one read: a hold lifted between the two reads cannot leave a case with no revision', async () => {
    const original = await page();
    const copy = await page(false, original.ref.id);
    expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
    const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    let fired = false;
    let lifting: Promise<boolean> | undefined;
    const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((first: unknown, ...rest: unknown[]) => {
      if (typeof first !== 'function') return real(first, ...rest);
      return real(async (tx: Record<string, unknown>) => {
        const holds = tx.discoverHold as Record<string, unknown>;
        const find = holds.findMany as (...a: unknown[]) => Promise<unknown>;
        const wrapped = new Proxy(tx, {
          get(target, key, receiver) {
            if (key !== 'discoverHold') return Reflect.get(target, key, receiver);
            return new Proxy(holds, {
              get(model, method, who) {
                if (method !== 'findMany') return Reflect.get(model, method, who);
                return async (...args: unknown[]) => {
                  const result = await find.apply(model, args);
                  if (!fired) {
                    fired = true;
                    // A moderator of the source lifts the hold right after the first read of the holds that reach the copy (not awaited: bringing
                    // the copy in line waits for the copy's lock, which this step holds)
                    lifting = releaseHold(original.listingId, huda.id);
                    for (let wait = 0; wait < 100 && (await prisma.discoverHold.count({ where: { sourceId: original.ref.id, releasedAt: null } })) > 0; wait++) await new Promise((done) => setTimeout(done, 50));
                  }
                  return result;
                };
              },
            });
          },
        });
        return (first as (t: unknown) => Promise<unknown>)(wrapped);
      }, ...rest);
    }) as never);
    try {
      expect((await review(game({ itemId: copy.itemId }, omar))).status).toBe(404);
    } finally {
      spy.mockRestore();
    }
    expect(fired).toBe(true);
    expect(await lifting).toBe(true);
    expect(await prisma.discoverCase.count({ where: { itemId: copy.itemId } })).toBe(0);
  });

  it('keeps a source from lifting the hold that reaches a copy until the appeal for it is written, and stores the revision it read', async () => {
    const original = await page();
    const copy = await page(false, original.ref.id);
    expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
    const before = await holdsOf(original.itemId);
    const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    let reads = 0;
    let lifting: Promise<boolean> | undefined;
    let releasedEarly = false;
    const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((first: unknown, ...rest: unknown[]) => {
      if (typeof first !== 'function') return real(first, ...rest);
      return real(async (tx: Record<string, unknown>) => {
        const holds = tx.discoverHold as Record<string, unknown>;
        const find = holds.findMany as (...a: unknown[]) => Promise<unknown>;
        const wrapped = new Proxy(tx, {
          get(target, key, receiver) {
            if (key !== 'discoverHold') return Reflect.get(target, key, receiver);
            return new Proxy(holds, {
              get(model, method, who) {
                if (method !== 'findMany') return Reflect.get(model, method, who);
                return async (...args: unknown[]) => {
                  const result = await find.apply(model, args);
                  reads += 1;
                  // After the read the appeal is decided on (the second one: the first only finds which rows to take), the source's moderator lifts the hold
                  if (reads === 2) {
                    lifting = releaseHold(original.listingId, huda.id);
                    // It waits for the rows this step holds for share: it must not get through while the appeal is being written
                    for (let wait = 0; wait < 20 && !releasedEarly; wait++) {
                      releasedEarly = (await prisma.discoverHold.count({ where: { sourceId: original.ref.id, releasedAt: null } })) === 0;
                      if (!releasedEarly) await new Promise((done) => setTimeout(done, 50));
                    }
                  }
                  return result;
                };
              },
            });
          },
        });
        return (first as (t: unknown) => Promise<unknown>)(wrapped);
      }, ...rest);
    }) as never);
    try {
      expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
    } finally {
      spy.mockRestore();
    }
    expect(releasedEarly).toBe(false);
    expect(await lifting).toBe(true); // it went on once the appeal was written
    const appeal = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: copy.itemId } });
    expect(appeal.heldRev).toMatch(new RegExp(':' + before + '$')); // the hold it read, not the one after the release
  });

  // Runs the next transactions with hooks at the three places an appeal's intake reads the holds that reach the copy: right before the statement
  // that takes the sources' rows for share, right after it, and right before the first count of a source's hold events.
  function intakeWith(hooks: { beforeShare?: () => Promise<void>; afterShare?: () => Promise<void>; beforeCount?: () => Promise<void> }) {
    const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    let shares = 0;
    let counted = false;
    return jest.spyOn(prisma, '$transaction').mockImplementation(((first: unknown, ...rest: unknown[]) => {
      if (typeof first !== 'function') return real(first, ...rest);
      return real(async (tx: Record<string, unknown>) => {
        const wrapped = new Proxy(tx, {
          get(target, key, receiver) {
            const value = Reflect.get(target, key, receiver);
            if (key === '$queryRaw') {
              return async (strings: TemplateStringsArray, ...values: unknown[]) => {
                const share = Array.isArray(strings) && strings.join('?').includes('FOR SHARE');
                const first = share && ++shares === 1;
                if (first) await hooks.beforeShare?.();
                const out = await (value as (...a: unknown[]) => Promise<unknown>).call(target, strings, ...values);
                if (first) await hooks.afterShare?.();
                return out;
              };
            }
            if (key === 'discoverEvent') {
              return new Proxy(value as Record<string, unknown>, {
                get(model, method, who) {
                  const found = Reflect.get(model, method, who);
                  if (method !== 'count' || typeof found !== 'function') return found;
                  return async (...args: unknown[]) => {
                    if (!counted) {
                      counted = true;
                      await hooks.beforeCount?.();
                    }
                    return (found as (...a: unknown[]) => Promise<unknown>).apply(model, args);
                  };
                },
              });
            }
            return value;
          },
        });
        return (first as (t: unknown) => Promise<unknown>)(wrapped);
      }, ...rest);
    }) as never);
  }
  const openHolds = (source: string) => prisma.discoverHold.count({ where: { sourceId: source, releasedAt: null } });
  async function until(done: () => Promise<boolean>, tries = 100) {
    for (let wait = 0; wait < tries && !(await done()); wait++) await new Promise((resolve) => setTimeout(resolve, 50));
    return done();
  }

  it('takes a source for share only when the statement returned its rows: a hold lifted and set again around it is read again, and a later lift waits', async () => {
    const original = await page();
    const copy = await page(false, original.ref.id);
    expect(await holdListing(original.listingId, 'policy', huda.id)).toBe(true);
    const pending: Array<Promise<unknown>> = [];
    let releasedAgain = false;
    const spy = intakeWith({
      // The hold is lifted before the statement: it matches no row of that source
      beforeShare: async () => {
        pending.push(releaseHold(original.listingId, huda.id));
        expect(await until(async () => (await openHolds(original.ref.id)) === 0)).toBe(true);
      },
      // ... and set again before the read that follows it: a new hold, not held by this step yet
      afterShare: async () => {
        await ready(original.itemId, false, new Date(Date.now() + 3_600_000));
        pending.push(holdListing(original.listingId, 'policy', huda.id));
        expect(await until(async () => (await openHolds(original.ref.id)) > 0)).toBe(true);
      },
      // The statement for the new hold has run by now (the step goes round again): this lift must wait for the appeal
      beforeCount: async () => {
        pending.push(releaseHold(original.listingId, huda.id));
        releasedAgain = await until(async () => (await openHolds(original.ref.id)) === 0, 20);
      },
    });
    try {
      expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
    } finally {
      spy.mockRestore();
    }
    expect(releasedAgain).toBe(false);
    const appeal = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: copy.itemId } });
    // events of the source: hold, lift, hold = 3 when the appeal was written (the lift that came after it is the fourth)
    expect(appeal.heldRev).toMatch(/:3$/);
    await Promise.allSettled(pending);
  });

  it('refuses to wait for the rows of a source that sorts below a source it already took, and answers busy', async () => {
    const first = await page();
    const second = await page();
    const [low, high] = [first, second].sort((a, b) => (a.ref.id < b.ref.id ? -1 : 1));
    const copy = await page(false, low.ref.id);
    await prisma.artifact.update({ where: { id: copy.ref.id }, data: { copyAncestors: [low.ref.id, high.ref.id] } });
    expect(await holdListing(high.listingId, 'policy', huda.id)).toBe(true);
    const pending: Array<Promise<unknown>> = [];
    const spy = intakeWith({
      // Before the rows are taken, the lower source is held as well: the step has only taken the higher one when it sees it
      beforeShare: async () => {
        pending.push(holdListing(low.listingId, 'policy', huda.id));
        expect(await until(async () => (await openHolds(low.ref.id)) > 0)).toBe(true);
      },
    });
    let status: number;
    try {
      status = (await review(game({ itemId: copy.itemId }, omar))).status;
    } finally {
      spy.mockRestore();
    }
    expect(status).toBe(409);
    expect(await prisma.discoverCase.count({ where: { itemId: copy.itemId } })).toBe(0);
    await Promise.allSettled(pending);
  });

  it('opens no case for a listing that is only held back by how it was copied, and tells the maker why', async () => {
    const copy = await page();
    await prisma.artifact.update({ where: { id: copy.ref.id }, data: { copyAncestors: Array.from({ length: 101 }, () => randomUUID()) } });
    expect(await discoverStatus(copy.ref)).toMatchObject({ held: true, state: 'needs_changes' });
    warn.mockClear();
    const response = await review(game({ itemId: copy.itemId }, sara));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'not_reviewable', message: expect.stringContaining('too long') });
    expect(await prisma.discoverCase.count({ where: { itemId: copy.itemId } })).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('records the listing an appeal is about apart from the report\'s, shows both, and writes Hold and Release against the appeal\'s listing', async () => {
    const { itemId, listingId: reported } = await page();
    const { number } = await send(reported);
    expect((await change(number, 'hold')).status).toBe(200); // the moderator held it for the report
    // A new version has a listing of its own, and the maker asks for a review of what is held
    const newer = await prisma.discoverListing.create({ data: { itemId, versionNumber: 2, state: 'off', reasonCode: 'new_version', shownTitle: 'Pixel Quiz, version two' } });
    expect(await (await review(game({ itemId }, sara))).json()).toEqual({ requested: true });
    expect(await read(number)).toMatchObject({ listingId: reported, reviewListingId: newer.id, closedAt: null });
    const shown = (await (await list()).json()).cases.find((row: { number: number }) => row.number === number);
    expect(shown).toMatchObject({ title: 'Pixel Quiz, version two', reportedTitle: title });
    expect((await change(number, 'release')).status).toBe(200);
    // The line the release wrote names the listing and version of the appeal, not the report's
    const line = await prisma.discoverEvent.findFirstOrThrow({ where: { itemId, kind: 'hold' }, orderBy: { createdAt: 'desc' } });
    expect(line).toMatchObject({ listingId: newer.id, data: { version: 2, released: true } });
  });

  it('moves an open appeal to the newer listing when the same request is made again, without paging again, and the rollback inventory names that listing', async () => {
    const { itemId, listingId: first } = await page();
    expect(await holdListing(first, 'policy', huda.id)).toBe(true);
    expect(await (await review(game({ itemId }, sara))).json()).toEqual({ requested: true });
    const appeal = await prisma.discoverCase.findFirstOrThrow({ where: { itemId } });
    expect(appeal.reviewListingId).toBe(first);
    // The maker publishes a newer version while the appeal is open and asks again: the same hold, the same request
    const newer = await prisma.discoverListing.create({ data: { itemId, versionNumber: 2, state: 'off', reasonCode: 'new_version', shownTitle: 'Pixel Quiz, version two' } });
    warn.mockClear();
    expect(await (await review(game({ itemId }, sara))).json()).toEqual({ requested: true });
    const kept = await read(appeal.number);
    expect(kept).toMatchObject({ reviewListingId: newer.id, listingId: first, closedAt: null });
    expect(kept.reviewAt!.getTime()).toBe(appeal.reviewAt!.getTime());
    expect(kept.nextAlertAt?.getTime()).toBe(appeal.nextAlertAt?.getTime());
    expect(kept.alertedAt?.getTime()).toBe(appeal.alertedAt?.getTime());
    expect(warn).not.toHaveBeenCalled();
    const shown = (await (await list()).json()).cases.find((row: { number: number }) => row.number === appeal.number);
    expect(shown).toMatchObject({ title: 'Pixel Quiz, version two', listingId: newer.id });
    // A tab that still shows the older listing is refused, whatever else it read, and nothing is written
    const linesBefore = await prisma.discoverEvent.count({ where: { itemId, kind: 'hold' } });
    expect((await change(appeal.number, 'release', { listingId: first })).status).toBe(409);
    expect(await prisma.discoverEvent.count({ where: { itemId, kind: 'hold' } })).toBe(linesBefore);
    expect(await read(appeal.number)).toMatchObject({ closedAt: null, acknowledgedAt: null });
    // The rollback inventory hands over the listing and version of the appeal
    const [inventory] = (await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(queryOf('Inventory query').replace('<operator user id>', huda.id))).filter((row) => row.number === appeal.number);
    expect(inventory).toMatchObject({ listing_id: first, appeal_listing_id: newer.id, version: 2, shown_title: 'Pixel Quiz, version two' });
    expect((await change(appeal.number, 'release')).status).toBe(200);
    expect(await prisma.discoverEvent.findFirstOrThrow({ where: { itemId, kind: 'hold' }, orderBy: { createdAt: 'desc' } })).toMatchObject({ listingId: newer.id, data: { version: 2, released: true } });
  });

  it('refuses an action whose appeal was moved to a newer listing after the action had read the case, and writes nothing', async () => {
    const { itemId, listingId: first } = await page();
    expect(await holdListing(first, 'policy', huda.id)).toBe(true);
    expect(await (await review(game({ itemId }, sara))).json()).toEqual({ requested: true });
    const appeal = await prisma.discoverCase.findFirstOrThrow({ where: { itemId } });
    const newer = await prisma.discoverListing.create({ data: { itemId, versionNumber: 2, state: 'off', reasonCode: 'new_version', shownTitle: 'Pixel Quiz, version two' } });
    const seen = { reviewAt: appeal.reviewAt!.toISOString(), heldAt: appeal.heldAt!.toISOString(), holdGen: await holdsOf(itemId), orphan: null, listingId: first };
    // The maker asks again (and the appeal moves to the newer listing) right after the action read the case and before it writes
    const read1 = prisma.discoverCase.findFirst.bind(prisma.discoverCase) as (...args: unknown[]) => Promise<unknown>;
    let moved = false;
    const spy = jest.spyOn(prisma.discoverCase, 'findFirst').mockImplementation(((...args: unknown[]) => {
      return read1(...args).then(async (found) => {
        if (!moved && found) {
          moved = true;
          await prisma.discoverCase.update({ where: { number: appeal.number }, data: { reviewListingId: newer.id } });
        }
        return found;
      });
    }) as never);
    const lines = await prisma.discoverEvent.count({ where: { itemId, kind: 'hold' } });
    try {
      const response = await PATCH(new NextRequest('https://orbit.example.test/api/admin/discover/cases', { method: 'PATCH', body: JSON.stringify({ number: appeal.number, action: 'release', ...seen }) }));
      expect(response.status).toBe(404);
    } finally {
      spy.mockRestore();
    }
    expect(moved).toBe(true);
    expect(await prisma.discoverEvent.count({ where: { itemId, kind: 'hold' } })).toBe(lines);
    expect(await prisma.discoverItem.findUniqueOrThrow({ where: { id: itemId } })).not.toMatchObject({ universeHold: null });
    expect(await read(appeal.number)).toMatchObject({ closedAt: null, acknowledgedAt: null });
  });

  it('keeps the whole revision of a hold that reaches a copy from many pages, and asks for a review with it', async () => {
    const sources = [];
    for (let index = 0; index < 6; index++) sources.push(await page());
    const copy = await page(false, sources[0].ref.id);
    await prisma.artifact.update({ where: { id: copy.ref.id }, data: { copyAncestors: sources.map((one) => one.ref.id) } });
    for (const one of sources) expect(await holdListing(one.listingId, 'policy', huda.id)).toBe(true);
    expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
    const appeal = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: copy.itemId } });
    expect(appeal.heldRev!.length).toBeGreaterThan(200);
    expect(appeal.heldRev!.split(',')).toHaveLength(6);
    // The same hold is a retry, whatever its length
    warn.mockClear();
    expect(await (await review(game({ itemId: copy.itemId }, omar))).json()).toEqual({ requested: true });
    expect(await prisma.discoverCase.count({ where: { itemId: copy.itemId } })).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('opens a case of its own when the maker asks for a review and the old case cannot come back beside the reporter\'s newer one', async () => {
    const { ref, itemId, listingId } = await page();
    const first = await send(listingId);
    expect((await change(first.number, 'hold')).status).toBe(200);
    expect((await change(first.number, 'close')).status).toBe(200);
    // The hold is lifted and the same version passes its new check; the same person reports again and holds the slot.
    expect(await releaseHold(listingId, huda.id)).toBe(true);
    await ready(itemId, false, new Date(Date.now() + 3_600_000));
    const second = await send(listingId);
    expect(second.number).not.toBe(first.number);
    expect(await holdListing(listingId, 'policy', huda.id)).toBe(true); // a hold that did not come from the second case
    const asked = await review(game({ itemId }, sara));
    expect(asked.status).toBe(200);
    expect(await asked.json()).toEqual({ requested: true });
    const appeal = await prisma.discoverCase.findFirstOrThrow({ where: { itemId, reason: 'review' } });
    expect(appeal).toMatchObject({ reporterId: null, text: null, closedAt: null, reviewAt: expect.any(Date), heldAt: expect.any(Date) });
    expect(appeal.number).not.toBe(first.number);
    expect(await read(first.number)).toMatchObject({ closedAt: expect.any(Date), reviewAt: null });
    expect(await read(second.number)).toMatchObject({ closedAt: null, reviewAt: null, reporterId: omar.id });
    // A second tap is the same request.
    expect(await (await review(game({ itemId }, sara))).json()).toEqual({ requested: true });
    expect(await prisma.discoverCase.count({ where: { itemId, reason: 'review' } })).toBe(1);
    expect((await discoverStatus(ref)).held).toBe(true);
  });
});
