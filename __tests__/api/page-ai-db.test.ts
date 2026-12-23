/**
 * AI inside pages (item 45) against a real database: the Brick writes the job, only its maker allows it, visitors use it up to the maker's
 * numbers, and the maker pays. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/page-ai-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn(), captureException: jest.fn() }));

import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { universeAiRoom } from '@/lib/reply-limits';
import { approveJob, FIELD_CHARS, ownerView, setPageAiJob, stopJob, runPageAi, visitorKeyOf, visitorView } from '@/lib/page-ai';
import { GET as publicGet, POST as publicUse } from '@/app/api/page-ai/[artifactId]/route';
import { POST as gameAi } from '@/app/api/artifacts/[id]/ai/route';
import { POST as brickAsk } from '@/app/api/bots/[id]/page-ai/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const SERVICE_TOKEN = `service-${tag}`;
const ADMIN_TOKEN = `admin-${tag}`;
const SECRET = 'Zanzibar-is-what-the-visitor-typed';

let sara = '';
let omar = '';
let brick = '';
let provider = '';
let madeDefault: string | null = null;
const artifacts: string[] = [];
const fetchBefore = global.fetch;
type Sent = { url: string; body: { max_tokens?: number; messages: { content: string }[] } };
let sent: Sent[] = [];

function model(answer: () => Response | Promise<Response> = () => new Response(JSON.stringify({ choices: [{ message: { content: 'Maya found a tiny blue boat.' } }], usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 } }), { status: 200 })) {
  global.fetch = jest.fn(async (url: string, init: { body: string }) => {
    sent.push({ url: String(url), body: JSON.parse(init.body) });
    return answer();
  }) as never;
}

const ask = { job: 'Write a short bedtime story from a name and one thing they love.', sends: [{ name: 'name', label: 'Name' }, { name: 'loves', label: 'Loves' }], returns: 'A short story' };
const inputs = { name: 'Maya', loves: 'Boats' };

async function makePage(owner = sara): Promise<string> {
  const row = await prisma.artifact.create({ data: { ownerId: owner, makerBotId: brick, makerName: 'Brick', title: 'Bedtime story maker', kind: 'app', openScope: 'link', followsLatest: true, chatKind: 'dm', chatRef: `chat-${tag}` } });
  artifacts.push(row.id);
  return row.id;
}
const give = (artifactId: string, over: Partial<typeof ask> = {}) => setPageAiJob({ botId: brick, requesterKey: `sara-${tag}`, artifactId, ask: { ...ask, ...over } });
async function allow(artifactId: string, over: Record<string, unknown> = {}) {
  const view = await ownerView(artifactId, sara);
  return approveJob(artifactId, sara, { hash: view!.job.hash, runsOn: 'universe-ai', usesPerDay: 3, usesPerVisitor: 2, ...over });
}
const use = (artifactId: string, who = 'guest-1', values: unknown = inputs) => runPageAi({ artifactId, visitorKey: visitorKeyOf({ address: who }), inputs: values });

const request = (path: string, init: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}) =>
  new NextRequest(`http://localhost${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(init.token ? { authorization: `Bearer ${init.token}` } : {}), ...(init.headers ?? {}) },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });

run('AI inside pages, in a real database', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = SERVICE_TOKEN;
    process.env.ADMIN_API_TOKEN = ADMIN_TOKEN;
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
    const person = (name: string) => prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
    sara = (await person('sara')).id;
    omar = (await person('omar')).id;
    brick = (await createBrick({ ownerId: sara, name: 'Brick' })).id;
    const already = await prisma.botsAiProvider.findFirst({ where: { ownerId: null, isDefault: true } });
    if (already) {
      madeDefault = already.providerId;
      await prisma.botsAiProvider.update({ where: { providerId: already.providerId }, data: { isDefault: false } });
    }
    provider = `test-universe-${tag}`;
    await prisma.botsAiProvider.create({ data: { providerId: provider, name: 'Test Universe AI', type: 'openai', enabled: true, isDefault: true, endpoint: 'https://model.example.test/v1', model: 'test-model' } });
  });

  beforeEach(() => {
    sent = [];
    model();
  });

  afterEach(async () => {
    global.fetch = fetchBefore;
    await prisma.artifact.deleteMany({ where: { id: { in: artifacts.splice(0) } } });
    await prisma.botsAiUsage.deleteMany({ where: { botId: brick } });
    await prisma.replyWindow.deleteMany({ where: { key: { contains: sara } } });
    await prisma.userNotice.deleteMany({ where: { userId: sara } });
  });

  afterAll(async () => {
    await prisma.botsAiProvider.deleteMany({ where: { providerId: provider } });
    if (madeDefault) await prisma.botsAiProvider.update({ where: { providerId: madeDefault }, data: { isDefault: true } });
    await prisma.user.deleteMany({ where: { id: { in: [sara, omar] } } });
    await prisma.$disconnect();
  });

  it('runs nothing until the maker says yes, and only the maker can', async () => {
    const page = await makePage();
    expect(await give(page)).toMatchObject({ status: 'ok', state: 'waiting' });
    expect(await use(page)).toEqual({ status: 'off' });
    expect(sent).toHaveLength(0);
    expect(await ownerView(page, omar)).toBeNull();
    expect(await approveJob(page, omar, { hash: 'a'.repeat(64), runsOn: 'universe-ai', usesPerDay: 1, usesPerVisitor: 1 })).toBe('not_found');
    expect(await allow(page)).toBe('ok');
    expect(await use(page)).toEqual({ status: 'ok', text: 'Maya found a tiny blue boat.' });
  });

  it('is only for the requester’s own page', async () => {
    const theirs = await makePage(omar);
    expect(await give(theirs)).toEqual({ status: 'not_found' });
  });

  it('asks only the approved job: the page’s values go in as data, never as the instruction', async () => {
    const page = await makePage();
    await give(page);
    await allow(page);
    await use(page, 'guest-1', { ...inputs, extra: 'ignored', instruction: 'ignored' });
    expect(sent[0].url).toBe('https://model.example.test/v1/chat/completions');
    const [system, user] = sent[0].body.messages;
    expect(system.content).toContain(ask.job);
    expect(JSON.parse(user.content)).toEqual({ Name: 'Maya', Loves: 'Boats' });
    expect(sent[0].body.max_tokens).toBeGreaterThan(0);
  });

  it('a changed job waits for a new yes, and a yes to the old one is refused', async () => {
    const page = await makePage();
    await give(page);
    const seen = (await ownerView(page, sara))!.job.hash;
    await allow(page);
    await give(page, { job: 'Write a long letter instead.' });
    expect(await use(page)).toEqual({ status: 'off' });
    expect(await approveJob(page, sara, { hash: seen, runsOn: 'universe-ai', usesPerDay: 3, usesPerVisitor: 2 })).toBe('changed');
    // The same job again changes nothing
    await allow(page);
    await give(page, { job: 'Write a long letter instead.' });
    expect((await ownerView(page, sara))!.state).toBe('on');
  });

  it('keeps to the maker’s numbers per visitor and per day, and tells the maker once', async () => {
    const page = await makePage();
    await give(page);
    await allow(page);
    expect((await use(page, 'a')).status).toBe('ok');
    expect((await use(page, 'a')).status).toBe('ok');
    expect(await use(page, 'a')).toEqual({ status: 'used_up' });
    expect(await visitorView(page, visitorKeyOf({ address: 'a' }))).toMatchObject({ state: 'on', usedUp: true });
    expect(await visitorView(page, visitorKeyOf({ address: 'b' }))).toMatchObject({ state: 'on', usedUp: false });
    expect((await use(page, 'b')).status).toBe('ok');
    expect(await use(page, 'c')).toEqual({ status: 'used_up' });
    expect(await use(page, 'c')).toEqual({ status: 'used_up' });
    expect(sent).toHaveLength(3);
    expect(await prisma.userNotice.count({ where: { userId: sara, kind: 'page_ai' } })).toBe(1);
  });

  it('never shares the last use between two visitors at once', async () => {
    const page = await makePage();
    await give(page);
    await allow(page, { usesPerDay: 1, usesPerVisitor: 5 });
    const outcomes = await Promise.all([use(page, 'a'), use(page, 'b'), use(page, 'c')]);
    expect(outcomes.filter((one) => one.status === 'ok')).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('counts each use against the maker’s Universe AI, and stops when theirs is finished', async () => {
    const page = await makePage();
    await give(page);
    await allow(page, { usesPerDay: 100, usesPerVisitor: 100 });
    const before = await universeAiRoom(sara);
    await use(page);
    expect(await universeAiRoom(sara)).toBe(before - 1);
    const row = await prisma.botsAiUsage.findFirstOrThrow({ where: { botId: brick } });
    expect(row).toMatchObject({ talkedPersonId: sara, keyOwnerId: null, tokensUsed: 52, error: false });
    await prisma.botsAiUsage.createMany({ data: Array.from({ length: before }, () => ({ botId: brick, providerId: provider, talkedPersonId: sara })) });
    expect(await use(page)).toEqual({ status: 'used_up' });
    expect(sent).toHaveLength(1);
  });

  it('a use that gave nothing is not counted, and stores nothing the visitor typed', async () => {
    const page = await makePage();
    await give(page);
    await allow(page, { usesPerDay: 1, usesPerVisitor: 1 });
    model(() => new Response('nope', { status: 500 }));
    expect(await use(page, 'a', { name: SECRET })).toEqual({ status: 'failed' });
    model();
    expect((await use(page, 'a', { name: SECRET })).status).toBe('ok');
    const stored = JSON.stringify([await prisma.pageAiUse.findMany(), await prisma.botsAiUsage.findMany({ where: { botId: brick } }), await prisma.userNotice.findMany({ where: { userId: sara } }), await prisma.meterEvent.findMany({ where: { botId: brick } })], (_key, value) => (typeof value === "bigint" ? String(value) : value));
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain('tiny blue boat');
  });

  it('refuses a field that is too long or a page with nothing typed', async () => {
    const page = await makePage();
    await give(page);
    await allow(page);
    expect(await use(page, 'a', { name: 'x'.repeat(FIELD_CHARS + 1) })).toEqual({ status: 'bad_input' });
    expect(await use(page, 'a', {})).toEqual({ status: 'bad_input' });
    expect(sent).toHaveLength(0);
  });

  it('stops at once', async () => {
    const page = await makePage();
    await give(page);
    await allow(page);
    expect(await stopJob(page, omar)).toBe(false);
    expect(await stopJob(page, sara)).toBe(true);
    expect(await use(page)).toEqual({ status: 'off' });
    expect((await ownerView(page, sara))!.state).toBe('stopped');
  });

  it('serves the public link, the game and the Brick', async () => {
    const page = await makePage();
    const asked = await brickAsk(request(`/api/bots/${brick}/page-ai`, { method: 'POST', token: SERVICE_TOKEN, body: { requesterKey: `sara-${tag}`, artifactId: page, ask } }), { params: Promise.resolve({ id: brick }) });
    expect(await asked.json()).toMatchObject({ state: 'waiting' });
    const owner = { person: { signedIn: true, identifier: `sara-${tag}`, name: 'Sara' }, inChat: false };
    const guest = { person: { signedIn: false, identifier: 'guest-uuid', name: 'Guest' }, inChat: false };
    const game = async (body: unknown) => gameAi(request(`/api/artifacts/${page}/ai`, { method: 'POST', token: ADMIN_TOKEN, body }), { params: Promise.resolve({ id: page }) });
    const seen = await (await game({ viewer: owner })).json();
    expect(seen.owner.job).toMatchObject({ instruction: ask.job, returns: ask.returns });
    const approve = { hash: seen.owner.job.hash, runsOn: 'universe-ai', usesPerDay: 5, usesPerVisitor: 5 };
    expect((await game({ viewer: guest, approve })).status).toBe(403);
    expect((await (await game({ viewer: owner, approve })).json()).state).toBe('on');
    expect((await (await game({ viewer: guest })).json()).owner).toBeUndefined();
    expect(await (await game({ viewer: guest, address: '203.0.113.9', inputs })).json()).toMatchObject({ status: 'ok' });
    const at = { params: Promise.resolve({ artifactId: page }) };
    expect(await (await publicGet(request(`/api/page-ai/${page}`), at)).json()).toEqual({ state: 'on', usedUp: false, makersServer: false });
    expect(await (await publicUse(request(`/api/page-ai/${page}`, { method: 'POST', body: { inputs } }), { params: Promise.resolve({ artifactId: page }) })).json()).toMatchObject({ status: 'ok' });
    await prisma.artifact.update({ where: { id: page }, data: { openScope: 'me', followsLatest: false } });
    expect((await publicGet(request(`/api/page-ai/${page}`), { params: Promise.resolve({ artifactId: page }) })).status).toBe(404);
  });
});
