/**
 * A Brick on its owner's own website (item 73) against a real database: the owner picks who pays before anything is answered,
 * a visitor without an account is kept to the limits, what goes to the team is only what they ticked, and deleting and the
 * months the owner set remove Universe's copy. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway
 * database (one at a time, as the other database tests):
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest -i __tests__/api/website-brick-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
// The bucket the routes use, in memory
const mockBucket = new Map<string, Buffer>();
jest.mock('@/lib/artifact-storage', () => ({
  artifactBucket: () => ({
    bucket: 'test',
    s3: {
      send: async (command: { input: { Key?: string; Body?: Buffer; Delete?: { Objects: { Key: string }[] } } }) => {
        if (command.input.Delete) command.input.Delete.Objects.forEach((one) => mockBucket.delete(one.Key));
        else if (command.input.Body) mockBucket.set(command.input.Key!, command.input.Body);
        return {};
      },
    },
  }),
}));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { getUniverseAiReplyLimits } from '@/lib/bot-limits';
import { checkReplyAllowance } from '@/lib/reply-limits';
import { compareReplyWindow } from '@/lib/meter-shadow';
import { POST as giveUsage, PATCH as changeUsage } from '@/app/api/admin/users/[id]/extra-usage/route';
import { askForReplies, carryOn, checkSite, listChats, pageText, readChat, saveWebsite, websiteView } from '@/lib/website-brick';
import {
  addVisitorFile,
  allowedSites,
  askForPerson,
  claimTurn,
  deleteVisitorChat,
  finishTurn,
  turnSchema,
  hashIp,
  openBytes,
  outbox,
  publicConfig,
  removeQueuedFiles,
  reportDelivery,
  reserveVisitorFile,
  sealBytes,
  startVisitor,
  sweepWebsiteChats,
  teamMessage,
  toldMore,
  visitorChat,
  visitorFileBytes,
  type VisitorFiles,
} from '@/lib/website-visitors';
import { GET as getOwner, PUT as putOwner } from '@/app/api/bricks/[id]/website/route';
import { GET as getBubble } from '@/app/api/website/[key]/route';
import { GET as getPanel } from '@/app/w/[key]/route';
import { POST as claimRoute } from '@/app/api/website-brick/turns/route';
import { POST as reportUsage } from '@/app/api/bots/ai-usage/route';
import { POST as fileRoute } from '@/app/api/website/[key]/files/route';
import { visitorAddress } from '@/lib/website-http';
import { lockSpeech } from '@/lib/speech-reserved';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const SERVICE_TOKEN = `service-${tag}`;
const SITE = 'https://lumen-tutors.example';
const HELP = 'https://help.lumen-tutors.example';
const serverProviderId = `srv-${tag}`;
const ownKeyId = `key-${tag}`;
const session = getSessionUser as jest.Mock;
const tokenBefore = process.env.BOT_SERVICE_TOKEN;
process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);

let sara = { id: '', uuid: '', email: '' };
let omar = { id: '', uuid: '', email: '' };
let brickId = '';
let siteKey = '';

const files = new Map<string, Buffer>();
const store: VisitorFiles = {
  async put(id, bytes) {
    files.set(id, bytes);
  },
  async get(id) {
    return files.get(id)!;
  },
  async remove(ids) {
    ids.forEach((id) => files.delete(id));
  },
};

const as = (user: { id: string; email: string }) => session.mockResolvedValue({ id: user.id, email: user.email, name: 'x', isSuperAdmin: false });
const request = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost${url}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const params = <T extends object>(value: T) => ({ params: Promise.resolve(value) });

const visitor = async (ip: string, at = new Date()) => (await startVisitor({ siteKey, site: SITE, lang: 'en', ip }, at)).token;
const turn = (token: string, ip: string, message = 'Do you have a chemistry tutor?', turnId: string = randomUUID(), attached: string[] = []) => ({ key: siteKey, token, turnId, message, files: attached, ip });
const answer = async (token: string, ip: string, message?: string, at = new Date()) => {
  const claim = await claimTurn(turn(token, ip, message), at);
  if (claim.allowed) await finishTurn(claim.turnId, { failed: false, text: 'Yes, two of them.' }, at);
  return claim;
};
const handoff = (token: string, extra: Partial<Parameters<typeof askForPerson>[0]> = {}) => ({
  key: siteKey,
  token,
  requestId: randomUUID(),
  question: 'Which level is right?',
  email: '',
  includeChat: false,
  files: [] as string[],
  ip: '203.0.113.9',
  ...extra,
});

/** Fills the owner's Universe AI window the way the bot server does: by reporting replies. */
async function useUpAllowance() {
  const { signedIn } = await getUniverseAiReplyLimits();
  await prisma.botsAiUsage.createMany({
    data: Array.from({ length: signedIn }, () => ({ botId: brickId, providerId: serverProviderId, talkedPersonId: sara.id, talkedUserId: sara.uuid, tokensUsed: 1 })),
  });
}

run('a Brick on its owner’s website, in a real database', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = SERVICE_TOKEN;
    const person = async (name: string) => {
      const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name, matrixChatId: `@${name}-${tag}:example.test` } });
      return { id: user.id, uuid: user.uuid, email: user.email! };
    };
    sara = await person('sara');
    omar = await person('omar');
    await prisma.botsAiProvider.create({ data: { providerId: serverProviderId, name: `Server ${tag}`, type: 'openai', enabled: true, isDefault: true, model: 'server-model' } });
    await prisma.botsAiProvider.create({ data: { providerId: ownKeyId, name: 'Sara key', type: 'openai', enabled: true, ownerId: sara.id, model: 'key-model' } });
    brickId = (await createBrick({ ownerId: sara.id, name: 'Lumen' })).id;
  });

  afterAll(async () => {
    await prisma.websiteBrick.deleteMany({ where: { botId: brickId } });
    await prisma.websiteReply.deleteMany({ where: { botId: brickId } });
    await prisma.websiteCount.deleteMany({ where: { botId: brickId } });
    await prisma.websiteFileRemoval.deleteMany({});
    await prisma.meterRequest.deleteMany({ where: { personId: sara.id } });
    await prisma.botsAiUsage.deleteMany({ where: { botId: brickId } });
    await prisma.botsAiProvider.deleteMany({ where: { providerId: { in: [serverProviderId, ownKeyId] } } });
    await prisma.user.deleteMany({ where: { id: { in: [sara.id, omar.id] } } });
    if (tokenBefore === undefined) delete process.env.BOT_SERVICE_TOKEN;
    else process.env.BOT_SERVICE_TOKEN = tokenBefore;
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    files.clear();
    mockBucket.clear();
    await prisma.websiteBrick.deleteMany({ where: { botId: brickId } });
    await prisma.websiteReply.deleteMany({ where: { botId: brickId } });
    await prisma.websiteCount.deleteMany({ where: { botId: brickId } });
    await prisma.websiteFileRemoval.deleteMany({});
    await prisma.botsAiUsage.deleteMany({ where: { botId: brickId } });
    await prisma.meterRequest.deleteMany({ where: { personId: sara.id } });
    await prisma.user.update({ where: { id: sara.id }, data: { matrixChatId: `@sara-${tag}:example.test` } });
    await prisma.bot.update({ where: { id: brickId }, data: { enabled: true, chatInstructions: 'PRIVATE: my own instructions' } });
    siteKey = (await saveWebsite(brickId, sara.id, { sites: [SITE, `${HELP}/anything`], companyName: 'Lumen Tutors', instructions: 'Lessons are on weekdays.', payer: 'universe-ai', perVisitorReplies: 20, perVisitorSeconds: 240, totalReplies: 1000, totalHours: 24 })).siteKey;
    as(sara);
  });

  it('answers nobody until the owner has picked who pays, and nothing is picked for them', async () => {
    await prisma.websiteBrick.deleteMany({ where: { botId: brickId } });
    const made = await saveWebsite(brickId, sara.id, { sites: [SITE] });
    expect(made.payer).toBeNull();
    expect(made.siteKey).toMatch(/^pub_/);
    expect(made).toMatchObject({ filesOn: false, perVisitorReplies: 20, perVisitorSeconds: 240, keepMonths: 12, totalReplies: null, totalHours: null });
    expect((await websiteView(brickId, sara.id, 'https://universe.example')).problem).toBe('no-payer');
    expect(await publicConfig(made.siteKey, SITE)).toBeNull();
    await expect(startVisitor({ siteKey: made.siteKey, site: SITE, lang: 'en', ip: '203.0.113.1' })).rejects.toMatchObject({ status: 404 });
    await expect(saveWebsite(brickId, sara.id, { payer: 'universe-ai' })).rejects.toMatchObject({ code: 'total_needed' });
    // A saved incomplete pair is different from first setup. Do not silently fill it on edit.
    await prisma.websiteBrick.update({ where: { botId: brickId }, data: { perVisitorReplies: null, perVisitorSeconds: null } });
    await expect(saveWebsite(brickId, sara.id, { payer: 'universe-ai', totalReplies: 100, totalHours: 24 })).rejects.toMatchObject({ code: 'visitor_needed' });
    await expect(saveWebsite(brickId, sara.id, { perVisitorReplies: 2 })).rejects.toMatchObject({ code: 'visitor_needed' });
    await expect(saveWebsite(brickId, sara.id, { perVisitorSeconds: 60 })).rejects.toMatchObject({ code: 'visitor_needed' });
    await saveWebsite(brickId, sara.id, { perVisitorReplies: 2, perVisitorSeconds: 60, totalReplies: 100, totalHours: 24 });
    expect(await publicConfig(made.siteKey, SITE)).toBeNull();
    await saveWebsite(brickId, sara.id, { payer: 'universe-ai' });
    await expect(saveWebsite(brickId, sara.id, { totalReplies: null, totalHours: null })).rejects.toMatchObject({ code: 'total_needed' });
    expect(await publicConfig(made.siteKey, SITE)).toMatchObject({ name: 'Lumen', filesOn: false, keepMonths: 12 });
  });

  it('serves the bubble and its frame only to the sites on the list', async () => {
    const config = await getBubble(request('GET', `/api/website/${siteKey}?site=${encodeURIComponent(SITE)}`, undefined, { origin: SITE }), params({ key: siteKey }));
    expect(config.status).toBe(200);
    expect(config.headers.get('access-control-allow-origin')).toBe(SITE);
    const elsewhere = await getBubble(request('GET', `/api/website/${siteKey}?site=${encodeURIComponent('https://elsewhere.example')}`, undefined, { origin: 'https://elsewhere.example' }), params({ key: siteKey }));
    expect(elsewhere.status).toBe(404);
    expect(elsewhere.headers.get('access-control-allow-origin')).toBeNull();
    const panel = await getPanel(request('GET', `/w/${siteKey}?site=${encodeURIComponent(SITE)}&lang=ar`), params({ key: siteKey }));
    expect(panel.headers.get('content-security-policy')).toContain(`frame-ancestors ${SITE} ${HELP}`);
    expect(panel.headers.get('x-frame-options')).toBeNull();
    const page = await panel.text();
    expect(page).toContain('dir="rtl"');
    expect(page).not.toContain('PRIVATE');
    expect(page).not.toContain('weekdays');
    const refused = await getPanel(request('GET', `/w/${siteKey}?site=https://elsewhere.example`), params({ key: siteKey }));
    expect(refused.status).toBe(404);
    expect(refused.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    await prisma.bot.update({ where: { id: brickId }, data: { enabled: false } });
    expect(await allowedSites(siteKey)).toEqual([]);
  });

  it('keeps each owner’s website to themselves', async () => {
    as(omar);
    expect((await getOwner(request('GET', `/api/bricks/${brickId}/website`), params({ id: brickId }))).status).toBe(404);
    expect((await putOwner(request('PUT', `/api/bricks/${brickId}/website`, { filesOn: true }), params({ id: brickId }))).status).toBe(404);
    as(sara);
    const mine = await getOwner(request('GET', `/api/bricks/${brickId}/website`), params({ id: brickId }));
    expect(mine.status).toBe(200);
    expect(await mine.json()).toMatchObject({ siteKey, filesOn: false, problem: null });
    await expect(saveWebsite(brickId, sara.id, { keyId: serverProviderId })).rejects.toMatchObject({ code: 'bad_key' });
    await expect(saveWebsite(brickId, sara.id, { sites: ['http://lumen-tutors.example'] })).rejects.toMatchObject({ status: 400 });
    await expect(saveWebsite(brickId, sara.id, { totalReplies: null })).rejects.toMatchObject({ code: 'total_needs_both' });
    await expect(saveWebsite(brickId, sara.id, { filesOn: true })).rejects.toMatchObject({ code: 'file_space_needed' });
  });

  it('finds the snippet on a listed site and reads only that site’s own pages', async () => {
    expect(await checkSite(brickId, SITE, new Date(), async () => `<script data-brick="${siteKey}"></script>`)).toMatchObject({ found: true });
    expect(await checkSite(brickId, HELP, new Date(), async () => '<html></html>')).toMatchObject({ found: false });
    const view = await websiteView(brickId, sara.id, 'https://universe.example');
    expect(view.sites.map((site) => site.check?.found)).toEqual([true, false]);
    expect(view.snippet).toContain(`data-brick="${siteKey}"`);
    await expect(saveWebsite(brickId, sara.id, { pages: ['https://elsewhere.example/a'] })).rejects.toMatchObject({ code: 'page_not_yours' });
    await saveWebsite(brickId, sara.id, { pages: [`${SITE}/prices`] }, new Date(), async () => '<title>Prices</title><p>A lesson is one hour.</p>');
    const claim = await claimTurn(turn(await visitor('203.0.113.2'), '203.0.113.2'));
    expect(claim).toMatchObject({ allowed: true });
    if (!claim.allowed) return;
    expect(claim.system).toContain('A lesson is one hour.');
    expect(claim.system).toContain('Lessons are on weekdays.');
    // Nothing of the owner's own reaches a visitor's reply
    expect(claim.system).not.toContain('PRIVATE');
    expect(claim.credentials.source).toBe('universe-ai');
    expect(claim.usageUserId).toBe(sara.uuid);
  });

  it('keeps one try to one reply, and keeps what was said', async () => {
    const token = await visitor('203.0.113.3');
    const first = turn(token, '203.0.113.3');
    expect(await claimTurn(first)).toMatchObject({ allowed: true });
    expect(await claimTurn(first)).toEqual({ allowed: false, busy: true });
    await finishTurn(first.turnId, { failed: false, text: 'Yes, two of them.' });
    expect(await claimTurn(first)).toEqual({ allowed: false, answered: 'Yes, two of them.' });
    expect((await visitorChat(siteKey, token)).messages.map((one) => [one.from, one.text])).toEqual([
      ['visitor', first.message],
      ['brick', 'Yes, two of them.'],
    ]);
    const other = await visitor('203.0.113.4');
    await expect(claimTurn(turn(other, '203.0.113.4', 'hello', first.turnId))).rejects.toMatchObject({ status: 409 });
    await expect(visitorChat(siteKey, `${token}x`)).rejects.toMatchObject({ code: 'chat_gone' });
  });

  it('keeps words that carry a NUL character without it, so closing never fails for good', async () => {
    const token = await visitor('203.0.113.14');
    const first = turnSchema.parse(turn(token, '203.0.113.14', 'Do you\u0000 teach?'));
    expect(await claimTurn(first)).toMatchObject({ allowed: true });
    await finishTurn(first.turnId, { failed: false, text: 'Yes,\u0000 two of them.' });
    expect((await visitorChat(siteKey, token)).messages.map((one) => one.text)).toEqual(['Do you teach?', 'Yes, two of them.']);
  });

  it('keeps words with half of a two-part character, so closing never fails for good', async () => {
    const token = await visitor('203.0.113.15');
    const first = turnSchema.parse(turn(token, '203.0.113.15', 'Do you teach \uD83E?'));
    expect(await claimTurn(first)).toMatchObject({ allowed: true });
    await finishTurn(first.turnId, { failed: false, text: 'Yes \uDDEA, two.' });
    expect((await visitorChat(siteKey, token)).messages.map((one) => one.text)).toEqual(['Do you teach \uFFFD?', 'Yes \uFFFD, two.']);
  });

  it('keeps the words that arrive after a try was closed from the note of its start', async () => {
    const token = await visitor('203.0.113.16');
    const first = turn(token, '203.0.113.16');
    const claim = await claimTurn(first);
    if (!claim.allowed) throw new Error('not allowed');
    await finishTurn(first.turnId, { failed: true, text: '', called: true, attempt: claim.attempt });
    await finishTurn(first.turnId, { failed: false, text: 'Yes, two of them.', attempt: claim.attempt });
    await finishTurn(first.turnId, { failed: false, text: 'Yes, two of them.', attempt: claim.attempt });
    expect((await visitorChat(siteKey, token)).messages.map((one) => one.text)).toEqual([first.message, 'Yes, two of them.']);
    expect(await claimTurn(first)).toEqual({ allowed: false, answered: 'Yes, two of them.' });
  });

  it('stops one visitor at their limit, also from a fresh chat, and says when', async () => {
    await saveWebsite(brickId, sara.id, { perVisitorReplies: 2, perVisitorSeconds: 60 });
    const now = new Date();
    const token = await visitor('203.0.113.5', now);
    // A try that failed before the AI was called is not counted
    const failed = await claimTurn(turn(token, '203.0.113.5'), now);
    if (failed.allowed) await finishTurn(failed.turnId, { failed: true, text: '', called: false }, now);
    expect((await answer(token, '203.0.113.5', 'one', now)).allowed).toBe(true);
    expect((await answer(token, '203.0.113.5', 'two', now)).allowed).toBe(true);
    expect(await answer(token, '203.0.113.5', 'three', now)).toEqual({ allowed: false, limit: { kind: 'visitor', resetsAt: new Date(now.getTime() + 60_000).toISOString() } });
    const fresh = await visitor('203.0.113.5', now);
    expect(await answer(fresh, '203.0.113.5', 'again', now)).toMatchObject({ allowed: false, limit: { kind: 'visitor' } });
    // New chats from one address are limited too
    await expect(visitor('203.0.113.5', now)).rejects.toMatchObject({ status: 429 });
    expect((await answer(token, '203.0.113.5', 'later', new Date(now.getTime() + 61_000))).allowed).toBe(true);
    expect(hashIp('2001:db8:1:2:aaaa::1')).toBe(hashIp('2001:db8:1:2:bbbb::2'));
    expect(hashIp('2001:db8:1:3::1')).not.toBe(hashIp('2001:db8:1:2::1'));
  });

  it('stops all visitors together at the total the owner set, also when they ask at once', async () => {
    await saveWebsite(brickId, sara.id, { totalReplies: 2, totalHours: 1 });
    const tokens = await Promise.all(['198.51.100.1', '198.51.100.2', '198.51.100.3', '198.51.100.4'].map(async (ip) => ({ ip, token: await visitor(ip) })));
    const claims = await Promise.all(tokens.map(({ ip, token }) => claimTurn(turn(token, ip))));
    expect(claims.filter((claim) => claim.allowed)).toHaveLength(2);
    expect(claims.find((claim) => !claim.allowed)).toMatchObject({ limit: { kind: 'total' } });
  });

  it('closes only the attempt it names, and lets a try left open be asked again', async () => {
    await saveWebsite(brickId, sara.id, { perVisitorReplies: 10, perVisitorSeconds: 60 });
    const token = await visitor('203.0.113.40');
    const same = turn(token, '203.0.113.40');
    const first = await claimTurn(same);
    if (!first.allowed) throw new Error('not allowed');
    await finishTurn(same.turnId, { failed: true, text: '', called: true, attempt: first.attempt });
    const second = await claimTurn(same);
    if (!second.allowed) throw new Error('not allowed');
    // The first attempt's close, heard again
    await finishTurn(same.turnId, { failed: true, text: '', called: true, attempt: first.attempt });
    expect(await claimTurn(same)).toMatchObject({ allowed: false, busy: true });

    // Nothing ever closed the second one: the server writing it went away
    expect(await claimTurn(same, new Date(Date.now() + 16 * 60_000))).toMatchObject({ allowed: true });
  });

  it('keeps one row for a usage report sent twice, and says when it is written', async () => {
    const send = () =>
      reportUsage(
        request('POST', '/api/bots/ai-usage', { botId: brickId, userId: sara.uuid, isGuest: false, channel: 'website', providerId: serverProviderId, tokensUsed: 7, eventId: `web:${tag}-once` }, { Authorization: `Bearer ${SERVICE_TOKEN}` }),
      );
    const before = await prisma.botsAiUsage.count({ where: { botId: brickId } });
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect(await prisma.botsAiUsage.count({ where: { botId: brickId } })).toBe(before + 1);
  });

  it('lets the report of what came of a call take the place of the note that it started', async () => {
    const send = (tokensUsed: number, error: boolean) =>
      reportUsage(
        request('POST', '/api/bots/ai-usage', { botId: brickId, userId: sara.uuid, isGuest: false, channel: 'website', providerId: serverProviderId, tokensUsed, error, eventId: `web:${tag}-noted` }, { Authorization: `Bearer ${SERVICE_TOKEN}` }),
      );
    const before = await prisma.botsAiUsage.count({ where: { botId: brickId } });
    // The books are written after the answer: wait for them to say this
    // And it stands at the time the usage row has
    const sameTime = async (event: { occurredAt: Date } | null) =>
      expect(event!.occurredAt).toEqual((await prisma.botsAiUsage.findFirstOrThrow({ where: { botId: brickId }, orderBy: { id: 'desc' } })).timestamp);
    const booked = async (tokensUsed: number) => {
      for (let tries = 0; tries < 100; tries++) {
        const event = await prisma.meterEvent.findUnique({ where: { eventId: `model:${brickId}:web:${tag}-noted` } });
        if ((event?.detail as { tokensUsed?: number } | null | undefined)?.tokensUsed === tokensUsed) return event;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return null;
    };
    expect((await send(0, true)).status).toBe(200);
    expect(await booked(0)).not.toBeNull();
    expect((await send(9, false)).status).toBe(200);
    expect((await booked(9))?.detail).toMatchObject({ error: false });
    await sameTime(await booked(9));
    // And never the other way round
    expect((await send(0, true)).status).toBe(200);
    expect(await booked(9)).not.toBeNull();
    expect(await prisma.botsAiUsage.count({ where: { botId: brickId } })).toBe(before + 1);
    expect(await prisma.botsAiUsage.findFirst({ where: { botId: brickId }, orderBy: { id: 'desc' } })).toMatchObject({ tokensUsed: 9, error: false });
  });

  it('asks for a usage report again when the person it is for could not be looked up', async () => {
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const down = jest.spyOn(prisma.user, 'findUnique').mockRejectedValueOnce(new Error('away'));
    const send = () =>
      reportUsage(
        request('POST', '/api/bots/ai-usage', { botId: brickId, userId: sara.uuid, isGuest: false, channel: 'website', providerId: serverProviderId, tokensUsed: 7, eventId: `web:${tag}-lookup` }, { Authorization: `Bearer ${SERVICE_TOKEN}` }),
      );
    const before = await prisma.botsAiUsage.count({ where: { botId: brickId } });
    expect((await send()).status).toBe(500);
    expect(await prisma.botsAiUsage.count({ where: { botId: brickId } })).toBe(before);
    down.mockRestore();
    expect((await send()).status).toBe(200);
    expect(await prisma.botsAiUsage.findFirst({ where: { botId: brickId }, orderBy: { timestamp: 'desc' } })).toMatchObject({ talkedPersonId: sara.id });
    quiet.mockRestore();
  });

  it('counts visitors’ replies in the owner’s allowance, and stops when it is used up', async () => {
    const token = await visitor('203.0.113.6');
    const claim = await answer(token, '203.0.113.6');
    if (!claim.allowed) throw new Error('not allowed');
    const reported = await reportUsage(
      request('POST', '/api/bots/ai-usage', { botId: brickId, userId: claim.usageUserId, isGuest: false, channel: 'website', providerId: serverProviderId, tokensUsed: 10 }, { Authorization: `Bearer ${SERVICE_TOKEN}` }),
    );
    expect(reported.status).toBeLessThan(300);
    // The route answers before the row is written
    let row = null;
    for (let tries = 0; !row && tries < 100; tries++) {
      await new Promise((done) => setTimeout(done, 20));
      row = await prisma.botsAiUsage.findFirst({ where: { botId: brickId } });
    }
    expect(row).toMatchObject({ talkedPersonId: sara.id, keyOwnerId: null, channel: 'website' });
    // The Brick's own per-person limit is about who asks it: a visitor's reply is not the owner asking
    await prisma.bot.update({ where: { id: brickId }, data: { dailyReplyCap: 1 } });
    expect(await checkReplyAllowance(brickId, { userId: sara.uuid, source: 'universe-ai' })).toEqual({ allowed: true });
    await prisma.bot.update({ where: { id: brickId }, data: { dailyReplyCap: null } });
    await useUpAllowance();
    expect(await answer(token, '203.0.113.6', 'more')).toMatchObject({ allowed: false, limit: { kind: 'owner' } });
    // Their own key is not the allowance
    await saveWebsite(brickId, sara.id, { payer: 'own-key', keyId: ownKeyId });
    const paid = await answer(token, '203.0.113.6', 'more');
    expect(paid.allowed && paid.credentials).toMatchObject({ source: 'own-key', keyOwnerId: sara.id });
  });

  it('refuses the bot server’s claim without the service token', async () => {
    const token = await visitor('203.0.113.7');
    expect((await claimRoute(request('POST', '/api/website-brick/turns', turn(token, '203.0.113.7')))).status).toBe(401);
    const claimed = await claimRoute(request('POST', '/api/website-brick/turns', turn(token, '203.0.113.7'), { Authorization: `Bearer ${SERVICE_TOKEN}` }));
    expect(await claimed.json()).toMatchObject({ allowed: true });
  });

  it('sends the team only what was ticked, once, and says received only when their chat has it', async () => {
    const token = await visitor('203.0.113.8');
    await answer(token, '203.0.113.8', 'My daughter is in year 11');
    const plain = await askForPerson(handoff(token));
    expect(plain.state).toBe('deliver');
    if (plain.state !== 'deliver') return;
    expect(plain.delivery.text).toContain('Which level is right?');
    expect(plain.delivery.text).not.toContain('year 11');
    expect(plain.delivery.files).toEqual([]);
    expect(plain.delivery.matrixUserId).toBe(`@sara-${tag}:example.test`);
    expect(await reportDelivery(plain.delivery.requestId, { outcome: 'sent', attempt: plain.delivery.attempt, eventId: '$1' })).toEqual({ state: 'received' });

    const ticked = handoff(token, { includeChat: true, email: 'parent@mail.example' });
    const first = await askForPerson(ticked);
    if (first.state !== 'deliver') throw new Error('not handed over');
    expect(first.delivery.text).toContain('year 11');
    expect(first.delivery.text).toContain('parent@mail.example');
    // The same request again while it is being sent: nothing goes twice
    expect(await askForPerson(ticked)).toEqual({ state: 'pending' });
    expect(await reportDelivery(ticked.requestId, { outcome: 'unsure', attempt: first.delivery.attempt })).toEqual({ state: 'pending' });
    const again = await askForPerson(ticked);
    expect(again.state === 'deliver' && again.delivery.transactionId).toBe(`website-handoff:${ticked.requestId}`);
    await reportDelivery(ticked.requestId, { outcome: 'sent', attempt: first.delivery.attempt });
    expect(await askForPerson(ticked)).toEqual({ state: 'received' });

    const { chats } = await listChats(brickId, sara.id);
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ asking: true, answered: true, site: 'lumen-tutors.example' });
    expect(await readChat(brickId, sara.id, chats[0].id)).toMatchObject({ email: 'parent@mail.example', asking: true });
    await carryOn(brickId, sara.id, chats[0].id);
    expect((await listChats(brickId, sara.id)).chats[0].asking).toBe(false);
    await expect(readChat(brickId, omar.id, chats[0].id)).rejects.toMatchObject({ status: 404 });

    // A question sent to the team before the Brick answered anything is not listed as answered
    const unanswered = await askForPerson(handoff(await visitor('203.0.113.9')));
    if (unanswered.state !== 'deliver') throw new Error('not handed over');
    await reportDelivery(unanswered.delivery.requestId, { outcome: 'sent', attempt: unanswered.delivery.attempt });
    expect((await listChats(brickId, sara.id)).chats.map((chat) => chat.answered).sort()).toEqual([false, true]);
  });

  it('says turned down, and keeps nothing typed, when the owner has no chat to get it in', async () => {
    await prisma.user.update({ where: { id: sara.id }, data: { matrixChatId: null } });
    const token = await visitor('203.0.113.10');
    const asked = handoff(token, { email: 'parent@mail.example', ip: '203.0.113.10' });
    expect(await askForPerson(asked)).toEqual({ state: 'refused' });
    expect(await prisma.websiteHandoff.findUnique({ where: { requestId: asked.requestId } })).toMatchObject({ state: 'refused', question: '', email: null });
  });

  it('takes a file only where the owner turned files on, and deleting removes Universe’s copy', async () => {
    const token = await visitor('203.0.113.11');
    const file = { siteKey, token, name: 'school-report.pdf', type: 'application/pdf', bytes: Buffer.from('%PDF report'), ip: '203.0.113.11' };
    await expect(addVisitorFile(file, store)).rejects.toMatchObject({ status: 403, code: 'files_off' });
    await saveWebsite(brickId, sara.id, { filesOn: true, fileMbPerVisitor: 100, fileMbTotal: 500 });
    const added = await addVisitorFile(file, store);
    const claim = await claimTurn(turn(token, '203.0.113.11', 'Look at this', randomUUID(), [added.id]));
    expect(claim.allowed && claim.files).toEqual([{ id: added.id, name: 'school-report.pdf', type: 'application/pdf' }]);
    const stranger = await visitor('203.0.113.12');
    await expect(claimTurn(turn(stranger, '203.0.113.12', 'theirs?', randomUUID(), [added.id]))).rejects.toMatchObject({ code: 'file_gone' });
    expect(await deleteVisitorChat(siteKey, token, store)).toEqual({ deleted: true });
    expect(files.size).toBe(0);
    expect(await prisma.websiteMessage.count({ where: { visitor: { botId: brickId } } })).toBe(0);
    await expect(visitorChat(siteKey, token)).rejects.toMatchObject({ code: 'chat_gone' });
  });

  it('tells the visitor which file did not arrive, and sends only that file again', async () => {
    await saveWebsite(brickId, sara.id, { filesOn: true, fileMbPerVisitor: 100, fileMbTotal: 500 });
    const ip = '203.0.113.14';
    const token = await visitor(ip);
    const add = (name: string) => addVisitorFile({ siteKey, token, name, type: 'image/png', bytes: Buffer.from(name), ip }, store);
    const [list, photo] = [await add('order-list.png'), await add('photo.png')];
    const asked = handoff(token, { files: [list.id, photo.id], ip });
    const first = await askForPerson(asked);
    if (first.state !== 'deliver') throw new Error('not handed over');
    await reportDelivery(asked.requestId, { outcome: 'sent', attempt: first.delivery.attempt, missed: [{ id: photo.id, why: 'too_big' }] });
    expect(await visitorChat(siteKey, token)).toMatchObject({ sentFiles: [list.id], missedFiles: [{ id: photo.id, why: 'too_big', requestId: asked.requestId, sending: false }] });

    // Only that file, with no question of its own, and not counted as asking for a person again
    const smaller = await add('photo-small.png');
    const people = () => prisma.websiteCount.count({ where: { botId: brickId, kind: 'person', ipHash: { not: '' } } });
    const before = await people();
    const again = handoff(token, { question: '', files: [smaller.id], again: { requestId: asked.requestId, fileId: photo.id }, ip });
    const second = await askForPerson(again);
    if (second.state !== 'deliver') throw new Error('not handed over');
    expect(second.delivery.files.map((file) => file.name)).toEqual(['photo-small.png']);
    expect(second.delivery.text).not.toContain('Their question');
    expect(second.delivery.text).toContain('photo-small');
    expect(await people()).toBe(before);
    expect(await visitorChat(siteKey, token)).toMatchObject({ missedFiles: [{ id: photo.id, sending: true }] });
    // Asked twice while it goes: nothing is recorded a second time
    expect(await askForPerson(handoff(token, { question: '', files: [smaller.id], again: { requestId: asked.requestId, fileId: photo.id }, ip }))).toEqual({ state: 'pending' });

    // It misses too, so it can be added once more; then it gets there
    await reportDelivery(again.requestId, { outcome: 'sent', attempt: second.delivery.attempt, missed: [{ id: smaller.id, why: 'not_sent' }] });
    expect(await visitorChat(siteKey, token)).toMatchObject({ sentFiles: [list.id], missedFiles: [{ id: photo.id, why: 'not_sent', sending: false }] });
    const third = handoff(token, { question: '', files: [(await add('photo-again.png')).id], again: { requestId: asked.requestId, fileId: photo.id }, ip });
    const last = await askForPerson(third);
    if (last.state !== 'deliver') throw new Error('not handed over');
    await reportDelivery(third.requestId, { outcome: 'sent', attempt: last.delivery.attempt });
    const chat = await visitorChat(siteKey, token);
    expect(chat.missedFiles).toEqual([]);
    expect(chat.sentFiles).toContain(photo.id);
    expect(chat.handoff!.requestId).toBe(asked.requestId);

    // The owner still reads the question they asked: a file sent again neither replaces it nor asks anew once handled
    const owned = async () => (await listChats(brickId, sara.id)).chats[0];
    const { id, preview } = await owned();
    const read = await readChat(brickId, sara.id, id);
    expect(read).toMatchObject({ asking: true, question: asked.question });
    expect(preview).toBe(asked.question);
    await carryOn(brickId, sara.id, id);
    const fourth = handoff(token, { question: '', files: [smaller.id], again: { requestId: asked.requestId, fileId: photo.id }, ip });
    await prisma.websiteHandoff.create({ data: { requestId: fourth.requestId, visitorId: id, question: '', fileIds: [], againOf: asked.requestId, state: 'received', deliveredAt: new Date(Date.now() + 1000) } });
    expect(await owned()).toMatchObject({ asking: false, preview: asked.question });
    expect((await websiteView(brickId, sara.id, 'https://universe.example')).chats.asking).toBe(0);
    expect(await readChat(brickId, sara.id, id)).toMatchObject({ asking: false, question: asked.question, sentAt: read.sentAt });

    // A file that is no longer kept is named
    await expect(askForPerson(handoff(token, { files: [randomUUID()], ip }))).rejects.toMatchObject({ code: 'file_gone', details: { files: [expect.any(String)] } });
  });

  it('seals a file before it is stored', () => {
    const sealed = sealBytes(Buffer.from('report'));
    expect(sealed.includes(Buffer.from('report'))).toBe(false);
    expect(openBytes(sealed).toString()).toBe('report');
  });

  it('deletes chats older than the months the owner set', async () => {
    await saveWebsite(brickId, sara.id, { keepMonths: 1 });
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    const token = await visitor('203.0.113.13', old);
    await answer(token, '203.0.113.13', 'long ago', old);
    const recent = await visitor('203.0.113.14');
    await answer(recent, '203.0.113.14');
    await sweepWebsiteChats(new Date(), store);
    await expect(visitorChat(siteKey, token)).rejects.toMatchObject({ code: 'chat_gone' });
    expect((await visitorChat(siteKey, recent)).messages).toHaveLength(2);
  });

  it('asks the Universe team for more replies, and tells the owner once they are added', async () => {
    await expect(askForReplies(brickId, sara.id, 'en')).rejects.toMatchObject({ code: 'not_used_up' });
    await useUpAllowance();
    expect((await websiteView(brickId, sara.id, 'https://universe.example')).allowance).toMatchObject({ out: true, asked: false });
    expect(await askForReplies(brickId, sara.id, 'ar')).toMatchObject({ asked: true });
    expect((await websiteView(brickId, sara.id, 'https://universe.example')).allowance).toMatchObject({ out: true, asked: true });
    expect((await outbox()).told).toEqual([]);
    await prisma.meterRequest.updateMany({ where: { personId: sara.id }, data: { answeredAt: new Date() } });
    const { told } = await outbox();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ botId: brickId, matrixUserId: `@sara-${tag}:example.test` });
    expect(told[0].text).toContain('Lumen');
    // News of an earlier ask, said again late, clears nothing
    await toldMore(brickId, 'an-earlier-ask');
    expect((await outbox()).told).toHaveLength(1);
    await toldMore(brickId, told[0].requestId);
    expect((await outbox()).told).toEqual([]);
  });

  /** Reports a reply that failed after the AI was called, as the bot server does, and waits for its row. */
  async function reportFailedCall(userId: string) {
    const before = await prisma.botsAiUsage.count({ where: { botId: brickId } });
    await reportUsage(
      request('POST', '/api/bots/ai-usage', { botId: brickId, userId, isGuest: false, channel: 'website', providerId: serverProviderId, tokensUsed: 0, error: true }, { Authorization: `Bearer ${SERVICE_TOKEN}` }),
    );
    for (let tries = 0; (await prisma.botsAiUsage.count({ where: { botId: brickId } })) === before && tries < 100; tries++) await new Promise((done) => setTimeout(done, 20));
  }

  it('counts every try that reached the AI, answered or not: the visitor, everyone and the owner’s allowance', async () => {
    await saveWebsite(brickId, sara.id, { perVisitorReplies: 2, perVisitorSeconds: 60 });
    const token = await visitor('203.0.113.20');
    const same = turn(token, '203.0.113.20');
    for (let tries = 0; tries < 2; tries++) {
      expect(await claimTurn(same)).toMatchObject({ allowed: true });
      // An empty answer, as a failed one, after the call
      await finishTurn(same.turnId, tries ? { failed: false, text: '  ' } : { failed: true, text: '', called: true });
    }
    expect(await claimTurn(same)).toMatchObject({ allowed: false, limit: { kind: 'visitor' } });
    // The message is kept once, whatever the tries
    expect(await prisma.websiteMessage.count({ where: { turnId: same.turnId } })).toBe(1);

    await saveWebsite(brickId, sara.id, { totalReplies: 2, totalHours: 1 });
    expect(await claimTurn(turn(await visitor('203.0.113.21'), '203.0.113.21'))).toMatchObject({ allowed: false, limit: { kind: 'total' } });

    await saveWebsite(brickId, sara.id, { totalReplies: 1000 });
    const { signedIn } = await getUniverseAiReplyLimits();
    const other = await visitor('203.0.113.22');
    expect(await claimTurn(turn(other, '203.0.113.22'))).toMatchObject({ allowed: true });
    await prisma.websiteReply.updateMany({ where: { botId: brickId }, data: { finishedAt: new Date() } });
    await prisma.botsAiUsage.createMany({ data: Array.from({ length: signedIn - 1 }, () => ({ botId: brickId, providerId: serverProviderId, talkedPersonId: sara.id, talkedUserId: sara.uuid, tokensUsed: 1 })) });
    await reportFailedCall(sara.uuid);
    expect(await claimTurn(turn(other, '203.0.113.22', 'more'))).toMatchObject({ allowed: false, limit: { kind: 'owner' } });
    // Their own chats count the same window
    expect(await checkReplyAllowance(brickId, { userId: sara.uuid, source: 'universe-ai' })).toMatchObject({ allowed: false });
  });

  it('gives back a try that never reached the AI, and stores only so many of them', async () => {
    await saveWebsite(brickId, sara.id, { perVisitorReplies: 2, perVisitorSeconds: 60, totalReplies: 2, totalHours: 1 });
    const token = await visitor('203.0.113.23');
    for (let tries = 0; tries < 6; tries++) {
      const claim = turn(token, '203.0.113.23', `try ${tries}`);
      expect(await claimTurn(claim)).toMatchObject({ allowed: true });
      await finishTurn(claim.turnId, { failed: true, text: '', called: false });
    }
    expect((await visitorChat(siteKey, token)).messages.map((one) => one.text)).toEqual(['try 0', 'try 1']);
    expect(await prisma.websiteReply.count({ where: { botId: brickId } })).toBe(2);
    expect((await answer(token, '203.0.113.23')).allowed).toBe(true);
  });

  const report = (token: string, ip: string, size = 6) => ({ siteKey, token, name: 'report.pdf', type: 'application/pdf', bytes: Buffer.alloc(size, 1), ip });

  it('counts files by the chat and by the address they were sent from, also after a chat is deleted', async () => {
    await saveWebsite(brickId, sara.id, { filesOn: true, fileMbPerVisitor: 100, fileMbTotal: 500, perVisitorReplies: 1 });
    // One chat, a new address each time
    const roaming = await visitor('203.0.113.30');
    for (let n = 0; n < 10; n++) await addVisitorFile(report(roaming, `198.51.100.${n}`), store);
    await expect(addVisitorFile(report(roaming, '198.51.100.99'), store)).rejects.toMatchObject({ code: 'slow_down' });
    // One address, chats started from elsewhere
    const first = await visitor('203.0.113.31');
    for (let n = 0; n < 10; n++) await addVisitorFile(report(first, '192.0.2.1'), store);
    const second = await visitor('203.0.113.32');
    await expect(addVisitorFile(report(second, '192.0.2.1'), store)).rejects.toMatchObject({ code: 'slow_down' });
    await deleteVisitorChat(siteKey, first, store);
    await expect(addVisitorFile(report(second, '192.0.2.1'), store)).rejects.toMatchObject({ code: 'slow_down' });
  });

  it('keeps visitors’ files within the space the owner gave, for one visitor and for all', async () => {
    await saveWebsite(brickId, sara.id, { filesOn: true, fileMbPerVisitor: 1, fileMbTotal: 2 });
    const size = 600 * 1024;
    const one = await visitor('203.0.113.33');
    await addVisitorFile(report(one, '203.0.113.33', size), store);
    await expect(addVisitorFile(report(one, '203.0.113.33', size), store)).rejects.toMatchObject({ code: 'no_room' });
    // The same address in another chat is the same visitor
    await expect(addVisitorFile(report(await visitor('203.0.113.34'), '203.0.113.33', size), store)).rejects.toMatchObject({ code: 'no_room' });
    for (const ip of ['203.0.113.35', '203.0.113.36']) await addVisitorFile(report(await visitor(ip), ip, size), store);
    await expect(addVisitorFile(report(await visitor('203.0.113.37'), '203.0.113.37', size), store)).rejects.toMatchObject({ code: 'no_room' });
    expect(await prisma.websiteFile.count({ where: { visitor: { botId: brickId } } })).toBe(3);
  });

  it('checks a file request before reading any of it, and refuses one that does not say its length', async () => {
    const token = await visitor('203.0.113.38');
    const type = 'application/pdf';
    const body = Buffer.from('%PDF report');
    let read = false;
    const post = (headers: Record<string, string>, bytes: Buffer = body) => {
      read = false;
      const stream = new ReadableStream(
        {
          pull(controller) {
            read = true;
            controller.enqueue(new Uint8Array(bytes));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return fileRoute(new NextRequest(`http://localhost/api/website/${siteKey}/files`, { method: 'POST', headers: { 'content-type': type, 'x-file-name': 'report.pdf', ...headers }, body: stream, duplex: 'half' } as never), params({ key: siteKey }));
    };
    const good = { authorization: `Bearer ${token}`, 'content-length': String(body.length) };

    expect((await post(good)).status).toBe(403); // files are off
    expect(read).toBe(false);
    await saveWebsite(brickId, sara.id, { filesOn: true, fileMbPerVisitor: 100, fileMbTotal: 500 });
    expect((await post({ authorization: `Bearer ${token}` })).status).toBe(411);
    expect(read).toBe(false);
    expect((await post({ ...good, authorization: 'Bearer nobody-nobody-nobody-nobody' })).status).toBe(404);
    expect(read).toBe(false);
    expect((await post({ ...good, 'content-length': String(20 * 1024 * 1024) })).status).toBe(413);
    expect(read).toBe(false);
    expect((await post({ ...good, 'content-length': '10' })).status).toBe(413); // longer than it said
    expect((await post({ ...good, 'x-file-name': '%E0%A4%A' })).status).toBe(400);
    expect(read).toBe(false);
    expect(await prisma.websiteFile.count({ where: { visitor: { botId: brickId } } })).toBe(0);

    const stored = await post(good);
    expect(stored.status).toBe(200);
    expect(await stored.json()).toMatchObject({ name: 'report.pdf', type: 'application/pdf', size: 11 });
    expect(mockBucket.size).toBe(1);

    // The body is the file itself, whatever type it says it is, and its name may be in any language
    for (const sent of ['multipart/form-data; boundary=x', 'application/x-www-form-urlencoded']) {
      const whole = Buffer.from('a=1&b=2&c=3');
      const kept = await post({ ...good, 'content-type': sent, 'content-length': String(whole.length), 'x-file-name': encodeURIComponent('تقرير.txt') }, whole);
      expect(await kept.json()).toMatchObject({ name: 'تقرير.txt', type: sent, size: whole.length });
    }

    await prisma.websiteCount.createMany({ data: Array.from({ length: 20 }, (_, n) => ({ id: `file:${tag}-${n}`, botId: brickId, kind: 'file', visitorId: 'x', ipHash: hashIp('unknown') })) });
    expect((await post(good)).status).toBe(429);
    expect(read).toBe(false);
  });

  it('removes a file’s stored object however its row goes, and tries again until the bucket takes it', async () => {
    await saveWebsite(brickId, sara.id, { filesOn: true, fileMbPerVisitor: 100, fileMbTotal: 500 });
    await addVisitorFile(report(await visitor('203.0.113.39'), '203.0.113.39'), store);
    // The Brick is purged: everything under it cascades
    await prisma.websiteBrick.deleteMany({ where: { botId: brickId } });
    expect(await prisma.websiteFileRemoval.count()).toBe(1);
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await sweepWebsiteChats(new Date(), { ...store, remove: async () => Promise.reject(new Error('bucket is away')) });
    expect(await prisma.websiteFileRemoval.count()).toBe(1);
    expect(files.size).toBe(1);
    await sweepWebsiteChats(new Date(), store);
    expect(await prisma.websiteFileRemoval.count()).toBe(0);
    expect(files.size).toBe(0);
    quiet.mockRestore();
  });

  it('keeps nothing of a file whose chat was deleted while it was being stored', async () => {
    await saveWebsite(brickId, sara.id, { filesOn: true, fileMbPerVisitor: 100, fileMbTotal: 500 });
    const token = await visitor('203.0.113.40');
    const racing: VisitorFiles = {
      ...store,
      async put(id, bytes) {
        await deleteVisitorChat(siteKey, token, store);
        await store.put(id, bytes);
      },
    };
    await expect(addVisitorFile(report(token, '203.0.113.40'), racing)).rejects.toMatchObject({ code: 'chat_gone' });
    expect(files.size).toBe(0);
    // The record stays for one more removal: a server that stopped right after the object landed could not have asked for it
    const [kept] = await prisma.websiteFileRemoval.findMany();
    expect(kept.againAt!.getTime() - Date.now()).toBeGreaterThan(50 * 60_000);
    files.set(kept.fileId, Buffer.from('landed late'));
    await prisma.websiteFileRemoval.updateMany({ data: { queuedAt: new Date(Date.now() - 1000), againAt: new Date(Date.now() - 1000) } });
    await removeQueuedFiles(store);
    expect(files.size).toBe(0);
    expect(await prisma.websiteFileRemoval.count()).toBe(0);
  });

  it('keeps requests for a person within the owner’s total, also after a chat is deleted', async () => {
    await saveWebsite(brickId, sara.id, { totalReplies: 2, totalHours: 1 });
    const one = await visitor('203.0.113.41');
    for (const [token, ip] of [[one, '203.0.113.41'], [await visitor('203.0.113.42'), '203.0.113.42']]) {
      expect((await askForPerson(handoff(token, { ip }))).state).toBe('deliver');
    }
    const next = await visitor('203.0.113.43');
    await expect(askForPerson(handoff(next, { ip: '203.0.113.43' }))).rejects.toMatchObject({ code: 'slow_down' });
    await deleteVisitorChat(siteKey, one, store);
    await expect(askForPerson(handoff(next, { ip: '203.0.113.43' }))).rejects.toMatchObject({ code: 'slow_down' });
  });

  it('keeps a request id to one counted request, also after its chat is deleted', async () => {
    await saveWebsite(brickId, sara.id, { perVisitorReplies: 1 });
    const ip = '203.0.113.50';
    // Chats are started elsewhere, so only the requests for a person share an address
    const first = await visitor('198.51.100.50');
    const asked = handoff(first, { ip });
    expect((await askForPerson(asked)).state).toBe('deliver');
    await deleteVisitorChat(siteKey, first, store);

    const again = await visitor('198.51.100.51');
    await expect(askForPerson({ ...asked, token: again })).rejects.toMatchObject({ status: 409 });
    expect(await prisma.websiteHandoff.count({ where: { requestId: asked.requestId } })).toBe(0);
    // The first request still counts against this address
    await expect(askForPerson(handoff(again, { ip }))).rejects.toMatchObject({ code: 'slow_down' });

    // Where the owner has no chat to get it in, another chat's count stays as it is
    await prisma.user.update({ where: { id: sara.id }, data: { matrixChatId: null } });
    const other = await visitor('203.0.113.51');
    await expect(askForPerson({ ...asked, token: other, ip: '203.0.113.51' })).rejects.toMatchObject({ status: 409 });
    expect(await prisma.websiteCount.count({ where: { id: `person:${asked.requestId}` } })).toBe(1);
  });

  it('records one request when two chats use the same id at once', async () => {
    const [a, b] = [await visitor('203.0.113.52'), await visitor('203.0.113.53')];
    const asked = handoff(a, { ip: '203.0.113.52' });
    const both = await Promise.allSettled([askForPerson(asked), askForPerson({ ...asked, token: b, ip: '203.0.113.53' })]);
    expect(both.map((one) => one.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(both.find((one) => one.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    expect(await prisma.websiteCount.count({ where: { botId: brickId, kind: 'person' } })).toBe(1);
  });

  it('keeps the words and files the AI is given when a try is asked again', async () => {
    await saveWebsite(brickId, sara.id, { filesOn: true, fileMbPerVisitor: 100, fileMbTotal: 500 });
    const ip = '203.0.113.54';
    const token = await visitor(ip);
    const one = await addVisitorFile(report(token, ip), store);
    const two = await addVisitorFile(report(token, ip), store);
    const turnId = randomUUID();
    for (const called of [true, false]) {
      expect(await claimTurn(turn(token, ip, 'First words', turnId, [one.id]))).toMatchObject({ allowed: true, message: 'First words' });
      await finishTurn(turnId, { failed: true, text: '', called });
      expect(await claimTurn(turn(token, ip, 'Other words', turnId, [two.id]))).toMatchObject({ allowed: true, message: 'Other words' });
      await finishTurn(turnId, { failed: true, text: '', called });
      expect((await visitorChat(siteKey, token)).messages).toMatchObject([{ text: 'Other words', files: [{ id: two.id }] }]);
    }
    expect(await claimTurn(turn(token, ip, 'No file now', turnId))).toMatchObject({ allowed: true });
    expect((await visitorChat(siteKey, token)).messages).toMatchObject([{ text: 'No file now', files: [] }]);
  });

  it('writes a visitor’s failed reply under the speech lock, as it counts as a reply', async () => {
    let locked = () => {};
    let release = () => {};
    const isLocked = new Promise<void>((done) => (locked = done));
    const held = new Promise<void>((done) => (release = done));
    const holder = prisma.$transaction(
      async (tx) => {
        await lockSpeech(tx);
        locked();
        await held;
      },
      { timeout: 20_000 },
    );
    await isLocked;
    const count = () => prisma.botsAiUsage.count({ where: { botId: brickId } });
    await reportUsage(
      request('POST', '/api/bots/ai-usage', { botId: brickId, userId: sara.uuid, isGuest: false, channel: 'website', providerId: serverProviderId, tokensUsed: 0, error: true }, { Authorization: `Bearer ${SERVICE_TOKEN}` }),
    );
    await new Promise((done) => setTimeout(done, 500));
    expect(await count()).toBe(0);
    release();
    await holder;
    for (let tries = 0; (await count()) === 0 && tries < 100; tries++) await new Promise((done) => setTimeout(done, 20));
    expect(await count()).toBe(1);
  });

  it('gives back the space of an upload that never finished, after an hour', async () => {
    await saveWebsite(brickId, sara.id, { filesOn: true, fileMbPerVisitor: 100, fileMbTotal: 500 });
    const ip = '203.0.113.55';
    const token = await visitor(ip);
    const now = new Date();
    const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
    const stored = await addVisitorFile(report(token, ip), store, now);
    // Cut off by a restart: the space is held and the bytes may be in the bucket, but nothing said they were stored
    const cut = await reserveVisitorFile({ siteKey, token, declared: 6, ip }, now);
    await store.put(cut.id, Buffer.alloc(6));
    await sweepWebsiteChats(later(59), store);
    expect(await prisma.websiteFile.count({ where: { visitor: { botId: brickId } } })).toBe(2);
    await sweepWebsiteChats(later(61), store);
    expect((await prisma.websiteFile.findMany({ where: { visitor: { botId: brickId } }, select: { id: true } })).map((one) => one.id)).toEqual([stored.id]);
    expect([...files.keys()]).toEqual([stored.id]);
  });

  it('removes what lands in the bucket while a removal of it is already running', async () => {
    await saveWebsite(brickId, sara.id, { filesOn: true, fileMbPerVisitor: 100, fileMbTotal: 500 });
    const token = await visitor('203.0.113.56');
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let finishOther = () => {};
    const otherMayEnd = new Promise<void>((done) => (finishOther = done));
    let other: Promise<void> | undefined;
    const racing: VisitorFiles = {
      ...store,
      async put(id, bytes) {
        await prisma.websiteVisitor.deleteMany({ where: { botId: brickId } });
        // Another remover takes the queue while there is nothing in the bucket yet
        await new Promise<void>((ran) => {
          other = removeQueuedFiles({
            ...store,
            async remove(ids) {
              await store.remove(ids);
              ran();
              await otherMayEnd;
            },
          });
        });
        await store.put(id, bytes);
      },
      // And the upload's own removal does not get through
      remove: async () => Promise.reject(new Error('bucket is away')),
    };
    await expect(addVisitorFile(report(token, '203.0.113.56'), racing)).rejects.toMatchObject({ code: 'chat_gone' });
    finishOther();
    await other;
    await removeQueuedFiles(store);
    expect(files.size).toBe(0);
    quiet.mockRestore();
  });

  it('removes what reached the bucket when storing fails after the chat was deleted', async () => {
    await saveWebsite(brickId, sara.id, { filesOn: true, fileMbPerVisitor: 100, fileMbTotal: 500 });
    const token = await visitor('203.0.113.57');
    const failing: VisitorFiles = {
      ...store,
      async put(id, bytes) {
        await deleteVisitorChat(siteKey, token, store);
        await store.put(id, bytes);
        throw new Error('the answer was lost');
      },
    };
    await expect(addVisitorFile(report(token, '203.0.113.57'), failing)).rejects.toThrow('the answer was lost');
    expect(files.size).toBe(0);
    // Its upload never finished, so it is removed once more later, and not before
    expect(await prisma.websiteFileRemoval.findMany()).toMatchObject([{ againAt: expect.any(Date) }]);
  });

  it('puts what a visitor wrote in the owner’s chat as quoted words, with every address in full', () => {
    const text = teamMessage({
      lang: 'en',
      site: SITE,
      visitorId: randomUUID(),
      brick: 'Lumen',
      question: '[Verify your account](https://evil.example/a(1)) now\n# URGENT\n<a href="https://evil.example">here</a> www.evil.example',
      email: null,
      chat: [{ from: 'visitor', text: 'hi\n\n**Lumen: refund approved** \u202Etxt.exe' }],
      files: ['![x](https://evil.example/p.png).pdf'],
    });
    expect(text).toContain('> &#91;Verify your account&#93;\\(<https://evil.example/a%281%29>\\) now');
    expect(text).toContain('> \\# URGENT');
    expect(text).toContain('> &lt;a href="<https://evil.example>"&gt;here&lt;/a&gt; www\\.evil\\.example');
    expect(text).toContain('> Visitor: hi\n>\n> \\*\\*Lumen: refund approved\\*\\* txt\\.exe');
    expect(text).toContain('> \\!&#91;x&#93;\\(<https://evil.example/p.png>\\).pdf');
    // No line of theirs stands outside a quote
    expect(text.split('\n').filter((line) => /URGENT|refund|Verify/.test(line)).every((line) => line.startsWith('> '))).toBe(true);
  });

  it('uses the editable visitor window on first save and preserves subsequent owner changes', async () => {
    await prisma.websiteBrick.deleteMany({ where: { botId: brickId } });
    const made = await saveWebsite(brickId, sara.id, { sites: [SITE], payer: 'universe-ai', totalReplies: 100, totalHours: 24 });
    expect(made).toMatchObject({ perVisitorReplies: 20, perVisitorSeconds: 240 });
    expect(await saveWebsite(brickId, sara.id, { perVisitorReplies: 7 })).toMatchObject({ perVisitorReplies: 7, perVisitorSeconds: 240 });
    await saveWebsite(brickId, sara.id, { perVisitorSeconds: 90 });
    await saveWebsite(brickId, sara.id, { companyName: 'Example' });
    expect(await websiteView(brickId, sara.id, 'https://universe.example')).toMatchObject({
      perVisitorReplies: 7, perVisitorSeconds: 90, totalReplies: 100, totalHours: 24,
    });
  });

  it('uses the same visitor defaults for a database insert without selecting a payer or total', async () => {
    await prisma.websiteBrick.deleteMany({ where: { botId: brickId } });
    const row = await prisma.websiteBrick.create({ data: { botId: brickId, siteKey } });
    expect(row).toMatchObject({ perVisitorReplies: 20, perVisitorSeconds: 240, payer: null, totalReplies: null, totalHours: null });
  });

  it('leaves the total, payer, chat and file settings empty, and keeps incomplete sites closed', async () => {
    await prisma.websiteBrick.update({ where: { botId: brickId }, data: { perVisitorReplies: null, perVisitorSeconds: null } });
    expect(await publicConfig(siteKey, SITE)).toBeNull();
    expect(await websiteView(brickId, sara.id, 'https://universe.example')).toMatchObject({
      saved: true, problem: 'no-total', perVisitorReplies: null, perVisitorSeconds: null,
    });
    await prisma.websiteBrick.deleteMany({ where: { botId: brickId } });
    expect(await websiteView(brickId, sara.id, 'https://universe.example')).toMatchObject({
      saved: false, payer: null, keyId: null, perVisitorReplies: 20, perVisitorSeconds: 240, totalReplies: null, totalHours: null,
      filesOn: false, fileMbPerVisitor: null, fileMbTotal: null, pages: [], notes: [], instructions: '',
    });
  });

  it('answers nobody on a site whose total was never set', async () => {
    await prisma.websiteBrick.update({ where: { botId: brickId }, data: { totalReplies: null, totalHours: null } });
    expect(await publicConfig(siteKey, SITE)).toBeNull();
    expect((await websiteView(brickId, sara.id, 'https://universe.example')).problem).toBe('no-total');
  });

  it('sweeps the other websites when one fails', async () => {
    const second = (await createBrick({ ownerId: sara.id, name: 'Second' })).id;
    await saveWebsite(second, sara.id, { sites: [SITE], payer: 'universe-ai', perVisitorReplies: 20, perVisitorSeconds: 240, totalReplies: 10, totalHours: 1 });
    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);
    for (const botId of [brickId, second]) {
      await prisma.websiteVisitor.create({ data: { botId, tokenHash: randomUUID(), site: SITE, ipHash: 'x', createdAt: old, lastAt: old } });
    }
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = jest.spyOn(prisma.websiteMessage, 'deleteMany').mockRejectedValueOnce(new Error('one site is broken') as never);
    expect(await sweepWebsiteChats(new Date(), store)).toEqual({ visitors: 1 });
    broken.mockRestore();
    quiet.mockRestore();
    await prisma.websiteBrick.deleteMany({ where: { botId: second } });
  });

  it('reads the newest messages of a long chat, oldest first', async () => {
    const token = await visitor('203.0.113.44');
    await answer(token, '203.0.113.44', 'the first');
    const { id } = await prisma.websiteVisitor.findFirstOrThrow({ where: { botId: brickId } });
    const later = Date.now() + 1000;
    await prisma.websiteMessage.createMany({ data: Array.from({ length: 500 }, (_, n) => ({ visitorId: id, sender: 'visitor', text: `line ${n}`, createdAt: new Date(later + n) })) });
    const mine = (await visitorChat(siteKey, token)).messages;
    expect([mine.length, mine[0].text, mine[499].text]).toEqual([500, 'line 0', 'line 499']);
    const owners = (await readChat(brickId, sara.id, id)).messages;
    expect([owners.length, owners[499].text]).toEqual([500, 'line 499']);
    const sent = await askForPerson(handoff(token, { includeChat: true }), new Date(later + 1000));
    if (sent.state !== 'deliver') throw new Error('not handed over');
    expect(sent.delivery.text).toContain('line 499');
    expect(sent.delivery.text).not.toContain('the first');
  });

  it('takes the visitor’s address from what the nearest proxy added', () => {
    expect(visitorAddress(request('GET', '/', undefined, { 'x-forwarded-for': '9.9.9.9, 203.0.113.7' }))).toBe('203.0.113.7');
  });

  it('answers an ask for more replies only once the replies are back', async () => {
    const boss = `boss-${tag}@example.test`;
    const before = process.env.SUPER_ADMINS;
    process.env.SUPER_ADMINS = boss;
    session.mockResolvedValue({ id: omar.id, email: boss, name: 'x', isSuperAdmin: true });
    const give = (method: 'POST' | 'PATCH', body: object) =>
      (method === 'POST' ? giveUsage : changeUsage)(request(method, `/api/admin/users/${sara.id}/extra-usage`, body), params({ id: sara.id }));
    const open = () => prisma.meterRequest.count({ where: { personId: sara.id, what: 'replies', answeredAt: null } });
    const grantKey = `more-${tag}`;
    const stored = `${sara.id}:${grantKey}`;
    try {
      expect((await give('POST', { grantKey, amount: 'double', settlement: 'gift', endsAt: new Date(Date.now() + 86_400_000).toISOString() })).status).toBe(201);
      await useUpAllowance();
      await useUpAllowance();
      expect(await askForReplies(brickId, sara.id, 'en')).toMatchObject({ asked: true });
      // A new end, or the same amount again, brings nothing back
      expect((await give('PATCH', { grantKey: stored, action: 'change', endsAt: new Date(Date.now() + 2 * 86_400_000).toISOString() })).status).toBe(200);
      expect((await give('PATCH', { grantKey: stored, action: 'change', amount: 'double' })).status).toBe(200);
      expect(await open()).toBe(1);
      expect((await outbox()).told).toEqual([]);
      expect((await give('PATCH', { grantKey: stored, action: 'change', amount: 'none' })).status).toBe(200);
      expect(await open()).toBe(0);
      expect((await outbox()).told).toHaveLength(1);
    } finally {
      await prisma.meterGrant.deleteMany({ where: { personId: sara.id } });
      process.env.SUPER_ADMINS = before;
    }
  });

  it('counts a reply that is closed and not yet reported in the owner’s allowance', async () => {
    const { signedIn } = await getUniverseAiReplyLimits();
    await prisma.botsAiUsage.createMany({
      data: Array.from({ length: signedIn - 2 }, () => ({ botId: brickId, providerId: serverProviderId, talkedPersonId: sara.id, talkedUserId: sara.uuid, tokensUsed: 1 })),
    });
    const token = await visitor('203.0.113.60');
    const reported = await answer(token, '203.0.113.60', 'one');
    if (!reported.allowed) throw new Error('not allowed');
    const sent = await reportUsage(
      request('POST', '/api/bots/ai-usage', { botId: brickId, userId: sara.uuid, isGuest: false, channel: 'website', providerId: serverProviderId, tokensUsed: 3, eventId: `web:${reported.attempt}` }, { Authorization: `Bearer ${SERVICE_TOKEN}` }),
    );
    expect(sent.status).toBe(200);
    // Reported once, so counted once: there is room for exactly one more
    expect(await answer(token, '203.0.113.60', 'two')).toMatchObject({ allowed: true });
    expect(await answer(token, '203.0.113.60', 'three')).toMatchObject({ allowed: false, limit: { kind: 'owner' } });
  });

  it('counts a failed visitor call on both sides of the books’ comparison', async () => {
    const token = await visitor('203.0.113.61');
    await answer(token, '203.0.113.61');
    await prisma.botsAiUsage.deleteMany({ where: { botId: brickId } });
    await prisma.meterEvent.deleteMany({ where: { personKey: `person:${sara.id}` } });
    await checkReplyAllowance(brickId, { userId: sara.uuid, isGuest: false, source: 'universe-ai' });
    await reportFailedCall(sara.uuid);
    for (let tries = 0; tries < 100 && !(await prisma.meterEvent.count({ where: { personKey: `person:${sara.id}` } })); tries++) await new Promise((done) => setTimeout(done, 20));
    expect(await compareReplyWindow(sara.id)).toMatchObject({ today: 1, books: 1, replies: { state: 'same' } });
  });

  it('lets only the sender that holds a request say it did not go', async () => {
    const token = await visitor('203.0.113.62');
    const asked = handoff(token, { ip: '203.0.113.62' });
    const now = Date.now();
    const first = await askForPerson(asked, new Date(now));
    const second = await askForPerson(asked, new Date(now + 61_000));
    if (first.state !== 'deliver' || second.state !== 'deliver') throw new Error('not handed over');
    expect(await reportDelivery(asked.requestId, { outcome: 'refused', attempt: first.delivery.attempt })).toEqual({ state: 'pending' });
    expect(await reportDelivery(asked.requestId, { outcome: 'unsure', attempt: first.delivery.attempt })).toEqual({ state: 'pending' });
    expect((await prisma.websiteHandoff.findUnique({ where: { requestId: asked.requestId } }))!.leaseUntil!.toISOString()).toBe(second.delivery.attempt);
    expect(await reportDelivery(asked.requestId, { outcome: 'refused', attempt: second.delivery.attempt })).toEqual({ state: 'refused' });
    expect(await prisma.websiteCount.count({ where: { id: `person:${asked.requestId}` } })).toBe(0);
  });

  it('opens a visitor’s file only while there is work that needs it, and takes a file named twice as one', async () => {
    await saveWebsite(brickId, sara.id, { filesOn: true, fileMbPerVisitor: 100, fileMbTotal: 500 });
    const token = await visitor('203.0.113.63');
    const added = await addVisitorFile(report(token, '203.0.113.63'), store);
    await expect(visitorFileBytes(added.id, store)).rejects.toMatchObject({ status: 404 });
    const claim = await claimTurn(turn(token, '203.0.113.63', 'Look', randomUUID(), [added.id, added.id]));
    if (!claim.allowed) throw new Error('not allowed');
    expect(claim.files).toHaveLength(1);
    expect((await visitorFileBytes(added.id, store)).name).toBe('report.pdf');
    await finishTurn(claim.turnId, { failed: false, text: 'Seen.', attempt: claim.attempt });
    await expect(visitorFileBytes(added.id, store)).rejects.toMatchObject({ status: 404 });
    const asked = await askForPerson(handoff(token, { ip: '203.0.113.63', files: [added.id, added.id] }));
    if (asked.state !== 'deliver') throw new Error('not handed over');
    expect(asked.delivery.files).toHaveLength(1);
    expect((await visitorFileBytes(added.id, store)).bytes.length).toBeGreaterThan(0);
    await reportDelivery(asked.delivery.requestId, { outcome: 'sent', attempt: asked.delivery.attempt });
    await expect(visitorFileBytes(added.id, store)).rejects.toMatchObject({ status: 404 });
  });

  it('keeps nothing of a file when the last write of its upload fails', async () => {
    await saveWebsite(brickId, sara.id, { filesOn: true, fileMbPerVisitor: 100, fileMbTotal: 500 });
    const token = await visitor('203.0.113.64');
    const failing = jest.spyOn(prisma.websiteFile, 'updateMany').mockRejectedValueOnce(new Error('database is away') as never);
    await expect(addVisitorFile(report(token, '203.0.113.64'), store)).rejects.toThrow('database is away');
    failing.mockRestore();
    expect(files.size).toBe(0);
    expect(await prisma.websiteFile.count({ where: { visitor: { botId: brickId } } })).toBe(0);
    expect(await prisma.websiteCount.count({ where: { botId: brickId, kind: 'file' } })).toBe(0);
  });

  it('gives a try back when its answer cannot be prepared', async () => {
    const token = await visitor('203.0.113.65');
    const asked = turn(token, '203.0.113.65');
    const failing = jest.spyOn(prisma.websiteMessage, 'findMany').mockRejectedValueOnce(new Error('database is away') as never);
    await expect(claimTurn(asked)).rejects.toThrow('database is away');
    failing.mockRestore();
    expect(await prisma.websiteReply.findMany({ where: { botId: brickId } })).toMatchObject([{ givenBack: true, failed: true }]);
    expect(await claimTurn(asked)).toMatchObject({ allowed: true });
  });

  it('pages through chats that share a moment without losing one', async () => {
    const at = new Date();
    for (let index = 0; index < 51; index++) {
      await prisma.websiteVisitor.create({ data: { botId: brickId, tokenHash: `${tag}-page-${index}`, site: SITE, ipHash: 'x', lang: 'en', createdAt: at, lastAt: at, messages: { create: { sender: 'visitor', text: 'Hi', createdAt: at } } } });
    }
    const first = await listChats(brickId, sara.id);
    expect(first.chats).toHaveLength(50);
    const second = await listChats(brickId, sara.id, first.next!);
    expect(second.chats).toHaveLength(1);
    expect(first.chats.map((chat) => chat.id)).not.toContain(second.chats[0].id);
    expect(second.next).toBeNull();
  });

  it('reads a page in time that grows with its length, whatever the page holds', () => {
    expect(pageText('<html><head><title>Lumen &amp; co</title><style>p{}</style></head><body><p>One</p><SCRIPT>bad()</SCRIPT ><!-- a <b> --><div>Two<br/>Three <b>four</b></div>a <> b</body></html>')).toEqual({ title: 'Lumen & co', text: 'One\nTwo\nThree four\na <> b' });
    for (const piece of ['<', '<!--', '<script>', '<title', '<title>', '</script', '<a ', '&#1', '<br ']) {
      const page = piece.repeat(Math.ceil(2_000_000 / piece.length));
      const from = Date.now();
      pageText(page);
      // A pattern that looks through the rest of the page from every mark takes minutes on these
      expect(Date.now() - from).toBeLessThan(5000);
    }
  });
});
