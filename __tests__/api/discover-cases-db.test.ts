// ROLES_DB_TEST=yes against a migrated throwaway PostgreSQL database. Every identity and item is invented.
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { POST as report } from '@/app/api/discover/report/route';
import { POST as review } from '@/app/api/discover/review/route';
import { GET, PATCH } from '@/app/api/admin/discover/cases/route';
import { getSessionUser, type SessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { setOnDiscover, acceptCheckResult, holdListing, discoverStatus, listOnDiscover } from '@/lib/discover';
import { readArtifactDiscover } from '@/lib/artifact-service';
import { createBrick } from '@/lib/brick-create';
import { lookAtTemplate, shareTemplate, setTemplateDiscover, type ShareChoices } from '@/lib/brick-templates';
import { alertCases, ESCALATION_MS } from '@/lib/discover-case-alerts';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({
  withScope: (run: (scope: unknown) => void) => run({ clear: jest.fn(), addEventProcessor: mockProcessor }),
  captureMessage: jest.fn(), getClient: () => ({}), flush: jest.fn(async () => true),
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
const change = (number: number, action: string, reviewAt: string | null = null) => PATCH(new NextRequest(
  'https://orbit.example.test/api/admin/discover/cases',
  { method: 'PATCH', body: JSON.stringify({ number, action, reviewAt }) },
));
const read = (number: number) => prisma.discoverCase.findUniqueOrThrow({ where: { number } });

async function ready(itemId: string, reject = false) {
  items.push(itemId);
  const { id: listingId, epoch } = await prisma.discoverListing.findFirstOrThrow({ where: { itemId } });
  const result = await acceptCheckResult({ listingId, epoch, outcome: reject ? { kind: 'needs_changes', reason: 'policy' } : { kind: 'pass' } });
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
  beforeEach(() => {
    process.env.SUPER_ADMINS = huda.email!;
    session.mockResolvedValue(huda);
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.clearAllMocks();
  });
  afterEach(() => warn.mockRestore());
  afterAll(async () => {
    if (before === undefined) delete process.env.SUPER_ADMINS;
    else process.env.SUPER_ADMINS = before;
    await prisma.discoverCase.deleteMany({ where: { itemId: { in: items } } });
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
    expect(inbox.cases).toContainEqual(expect.objectContaining({ number, title, reporterId: null, text: null }));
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
    expect((await change(number, 'close')).status).toBe(404); // stale tab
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
      number: appeal.number, source: { id: original.listingId, shownTitle: title }, held: false,
    }));
    expect((await change(appeal.number, 'release', appeal.reviewAt!.toISOString())).status).toBe(404);
    expect((await discoverStatus(original.ref)).held).toBe(true);
    await prisma.artifact.delete({ where: { id: original.ref.id } });
    expect((await (await list()).json()).cases).toContainEqual(expect.objectContaining({
      number: appeal.number, source: null, held: true,
    }));
    expect((await change(appeal.number, 'release', appeal.reviewAt!.toISOString())).status).toBe(200);
    expect((await discoverStatus(copy.ref)).state).toBe('checking');
  });

  it('distinguishes automatic rejections from holds and supports existing admin holds', async () => {
    const { ref, itemId, listingId } = await page(true);
    expect((await discoverStatus(ref)).held).toBeUndefined();
    expect((await review(game({ itemId }, sara))).status).toBe(404);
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

  it('reports a template and only its maker can ask for a review', async () => {
    const brick = await createBrick({ ownerId: sara.id, name: 'Huda’s Recipes', description: 'Recipes', characterTextureId: 'brick-red', chatInstructions: 'Save recipes.', hello: 'Hi' });
    sources.push(brick.id);
    try {
      const choices: ShareChoices = { audience: 'everyone', leaveOutLook: false, routines: [], optionalNeeds: [] };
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
});
