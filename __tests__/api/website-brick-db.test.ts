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

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { getUniverseAiReplyLimits } from '@/lib/bot-limits';
import { checkReplyAllowance } from '@/lib/reply-limits';
import { askForReplies, carryOn, checkSite, listChats, readChat, saveWebsite, websiteView } from '@/lib/website-brick';
import {
  addVisitorFile,
  allowedSites,
  askForPerson,
  claimTurn,
  deleteVisitorChat,
  finishTurn,
  hashIp,
  openBytes,
  outbox,
  publicConfig,
  reportDelivery,
  sealBytes,
  startVisitor,
  sweepWebsiteChats,
  toldMore,
  visitorChat,
  type VisitorFiles,
} from '@/lib/website-visitors';
import { GET as getOwner, PUT as putOwner } from '@/app/api/bricks/[id]/website/route';
import { GET as getBubble } from '@/app/api/website/[key]/route';
import { GET as getPanel } from '@/app/w/[key]/route';
import { POST as claimRoute } from '@/app/api/website-brick/turns/route';
import { POST as reportUsage } from '@/app/api/bots/ai-usage/route';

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
    await prisma.websiteBrick.deleteMany({ where: { botId: brickId } });
    await prisma.websiteReply.deleteMany({ where: { botId: brickId } });
    await prisma.botsAiUsage.deleteMany({ where: { botId: brickId } });
    await prisma.meterRequest.deleteMany({ where: { personId: sara.id } });
    await prisma.user.update({ where: { id: sara.id }, data: { matrixChatId: `@sara-${tag}:example.test` } });
    await prisma.bot.update({ where: { id: brickId }, data: { enabled: true, chatInstructions: 'PRIVATE: my own instructions' } });
    siteKey = (await saveWebsite(brickId, sara.id, { sites: [SITE, `${HELP}/anything`], companyName: 'Lumen Tutors', instructions: 'Lessons are on weekdays.', payer: 'universe-ai' })).siteKey;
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
    await saveWebsite(brickId, sara.id, { payer: 'universe-ai' });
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
    await expect(saveWebsite(brickId, sara.id, { totalReplies: 5 })).rejects.toMatchObject({ code: 'total_needs_both' });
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

  it('stops one visitor at their limit, also from a fresh chat, and says when', async () => {
    await saveWebsite(brickId, sara.id, { perVisitorReplies: 2, perVisitorSeconds: 60 });
    const now = new Date();
    const token = await visitor('203.0.113.5', now);
    // A reply that failed is not counted
    const failed = await claimTurn(turn(token, '203.0.113.5'), now);
    if (failed.allowed) await finishTurn(failed.turnId, { failed: true, text: '' }, now);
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
    expect(await reportDelivery(plain.delivery.requestId, { outcome: 'sent', eventId: '$1' })).toEqual({ state: 'received' });

    const ticked = handoff(token, { includeChat: true, email: 'parent@mail.example' });
    const first = await askForPerson(ticked);
    if (first.state !== 'deliver') throw new Error('not handed over');
    expect(first.delivery.text).toContain('year 11');
    expect(first.delivery.text).toContain('parent@mail.example');
    // The same request again while it is being sent: nothing goes twice
    expect(await askForPerson(ticked)).toEqual({ state: 'pending' });
    expect(await reportDelivery(ticked.requestId, { outcome: 'unsure' })).toEqual({ state: 'pending' });
    const again = await askForPerson(ticked);
    expect(again.state === 'deliver' && again.delivery.transactionId).toBe(`website-handoff:${ticked.requestId}`);
    await reportDelivery(ticked.requestId, { outcome: 'sent' });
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
    await reportDelivery(unanswered.delivery.requestId, { outcome: 'sent' });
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
    await saveWebsite(brickId, sara.id, { filesOn: true });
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
    await toldMore(brickId);
    expect((await outbox()).told).toEqual([]);
  });
});
