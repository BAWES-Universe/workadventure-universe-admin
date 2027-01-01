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
// A person's own key is called through the address guard: no name is looked up and nothing leaves this machine in a test
jest.mock('@/lib/ai-key-fetch', () => ({
  ...jest.requireActual('@/lib/ai-key-fetch'),
  checkPublicHttpsUrl: jest.fn(async (url: string) => ({ url: new URL(url), address: '93.184.216.34', family: 4, addresses: [] })),
  safeRequest: jest.fn(),
  safeGet: jest.fn(),
}));

import { prisma } from '@/lib/db';
import { readFileSync } from 'node:fs';
import { safeGet, safeRequest } from '@/lib/ai-key-fetch';
import { kindInfo } from '@/lib/ai-key-kinds';
import { RECHECK_MS } from '@/lib/key-recheck';
import { lastAnswered } from '@/lib/ai-key-answered';
import { recordReply } from '@/lib/ai-key-health';
import { checkReplyAllowance } from '@/lib/reply-limits';
import { encryptApiKey } from '@/lib/encryption';
import { runPageAiSweep } from '@/lib/page-ai/sweep';
import { createBrick } from '@/lib/brick-create';
import { universeAiLeft } from '@/lib/reply-limits';
import { approveJob, askSchema, FIELD_CHARS, ownerView, setPageAiJob, stopJob, runPageAi, visitorKeyOf, visitorView } from '@/lib/page-ai';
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
  return approveJob(artifactId, sara, { hash: view!.job.hash, runsOn: 'universe-ai', usesPerDay: 3, usesPerVisitor: 2, triesPerVisitor: 10, ...over });
}
const tap = (artifactId: string, who = 'guest-1', values: unknown = inputs) => runPageAi({ artifactId, visitorKey: visitorKeyOf({ address: who }), inputs: values });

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
    expect(await tap(page)).toEqual({ status: 'off' });
    expect(sent).toHaveLength(0);
    expect(await ownerView(page, omar)).toBeNull();
    expect(await approveJob(page, omar, { hash: 'a'.repeat(64), runsOn: 'universe-ai', usesPerDay: 1, usesPerVisitor: 1, triesPerVisitor: 1 })).toBe('not_found');
    expect(await allow(page)).toBe('ok');
    expect(await tap(page)).toEqual({ status: 'ok', text: 'Maya found a tiny blue boat.' });
  });

  it('is only for the requester’s own page', async () => {
    const theirs = await makePage(omar);
    expect(await give(theirs)).toEqual({ status: 'not_found' });
  });

  it('asks only the approved job: the page’s values go in as data, never as the instruction', async () => {
    const page = await makePage();
    await give(page);
    await allow(page);
    await tap(page, 'guest-1', { ...inputs, extra: 'ignored', instruction: 'ignored' });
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
    // Nothing published: the page as it is now is the new one, and it waits
    await prisma.artifact.update({ where: { id: page }, data: { latestVersion: 2 } });
    await give(page, { job: 'Write a poem instead.' });
    await prisma.artifact.update({ where: { id: page }, data: { latestVersion: 3 } });
    await give(page, { job: 'Write a long letter instead.' });
    expect(await runPageAi({ artifactId: page, visitorKey: 'acct:x', inputs, seesLatest: true })).toEqual({ status: 'off' });
    expect(await approveJob(page, sara, { hash: seen, runsOn: 'universe-ai', usesPerDay: 3, usesPerVisitor: 2, triesPerVisitor: 10 })).toBe('changed');
    // The same job again changes nothing
    await allow(page);
    await give(page, { job: 'Write a long letter instead.' });
    expect((await ownerView(page, sara))!.state).toBe('on');
  });

  it('keeps to the maker’s numbers per visitor and per day, and tells the maker once', async () => {
    const page = await makePage();
    await give(page);
    await allow(page);
    expect((await tap(page, 'a')).status).toBe('ok');
    expect((await tap(page, 'a')).status).toBe('ok');
    expect(await tap(page, 'a')).toEqual({ status: 'used_up' });
    expect(await visitorView(page, visitorKeyOf({ address: 'a' }))).toMatchObject({ state: 'on', usedUp: true });
    expect(await visitorView(page, visitorKeyOf({ address: 'b' }))).toMatchObject({ state: 'on', usedUp: false });
    expect((await tap(page, 'b')).status).toBe('ok');
    expect(await tap(page, 'c')).toEqual({ status: 'used_up' });
    expect(await tap(page, 'c')).toEqual({ status: 'used_up' });
    expect(sent).toHaveLength(3);
    expect(await prisma.userNotice.count({ where: { userId: sara, kind: 'page_ai' } })).toBe(1);
  });

  it('never shares the last use between two visitors at once', async () => {
    const page = await makePage();
    await give(page);
    await allow(page, { usesPerDay: 1, usesPerVisitor: 5 });
    const outcomes = await Promise.all([tap(page, 'a'), tap(page, 'b'), tap(page, 'c')]);
    expect(outcomes.filter((one) => one.status === 'ok')).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('counts each use against the maker’s Universe AI, and stops when theirs is finished', async () => {
    const page = await makePage();
    await give(page);
    await allow(page, { usesPerDay: 100, usesPerVisitor: 100 });
    const before = (await universeAiLeft(sara)).left;
    await tap(page);
    expect((await universeAiLeft(sara)).left).toBe(before - 1);
    const row = await prisma.botsAiUsage.findFirstOrThrow({ where: { botId: brick } });
    expect(row).toMatchObject({ talkedPersonId: sara, keyOwnerId: null, tokensUsed: 52, error: false });
    await prisma.botsAiUsage.createMany({ data: Array.from({ length: before }, () => ({ botId: brick, providerId: provider, talkedPersonId: sara })) });
    expect(await tap(page)).toEqual({ status: 'used_up' });
    expect(sent).toHaveLength(1);
  });

  const uses = (page: string, counted?: boolean) => prisma.pageAiUse.count({ where: { job: { artifactId: page }, ...(counted === undefined ? {} : { counted }) } });
  const answered = (status: number, body = 'nope') => () => new Response(body, { status });

  const myRows = () => prisma.botsAiUsage.findMany({ where: { botId: brick } });

  it('counts every use that was sent against the page’s limits, except what was clearly refused, and stores nothing the visitor typed', async () => {
    const page = await makePage();
    await give(page);
    await allow(page, { usesPerDay: 100, usesPerVisitor: 100, triesPerVisitor: 100 });
    for (const status of [400, 401, 402, 403, 404, 429]) {
      model(answered(status));
      expect(await tap(page, 'a', { name: SECRET })).toEqual({ status: 'failed' });
    }
    expect(await uses(page, true)).toBe(0);
    const before = (await universeAiLeft(sara)).left;
    const billed = [
      answered(500),
      answered(502),
      answered(504),
      answered(200, 'x'.repeat(2_000_000)),
      answered(200, '{"choices":[]}'),
      () => Promise.reject(new TypeError('fetch failed: other side closed')),
    ];
    for (const one of billed) {
      model(one);
      expect(await tap(page, 'a', { name: SECRET })).toEqual({ status: 'failed' });
    }
    expect(await uses(page, true)).toBe(billed.length);
    // Universe AI failed, so the maker's allowance is as it was
    expect((await universeAiLeft(sara)).left).toBe(before);
    expect((await myRows()).every((row) => row.error)).toBe(true);
    const stored = JSON.stringify([await prisma.pageAiUse.findMany(), await prisma.botsAiUsage.findMany({ where: { botId: brick } }), await prisma.userNotice.findMany({ where: { userId: sara } }), await prisma.meterEvent.findMany({ where: { botId: brick } })], (_key, value) => (typeof value === 'bigint' ? String(value) : value));
    expect(stored).not.toContain(SECRET);
  });

  it('records what a failed Universe AI answer says it used, without taking it from the maker’s allowance', async () => {
    const page = await makePage();
    await give(page);
    await allow(page);
    const before = (await universeAiLeft(sara)).left;
    model(answered(200, JSON.stringify({ choices: [{ message: { content: '' } }], usage: { prompt_tokens: 40, completion_tokens: 2, total_tokens: 42 } })));
    expect(await tap(page)).toEqual({ status: 'failed' });
    expect((await universeAiLeft(sara)).left).toBe(before);
    expect(await myRows()).toMatchObject([{ error: true, tokensUsed: 42, inputTokens: 40, outputTokens: 2 }]);
    const books = await prisma.meterEvent.findMany({ where: { sourceRef: `bots_ai_usage:${(await myRows())[0].id}` } });
    expect(books).toMatchObject([{ detail: { error: true, tokensUsed: 42 } }]);
    expect(await uses(page, true)).toBe(1);
  });

  it('keeps one visitor to the maker’s number of tries, refused ones included', async () => {
    const page = await makePage();
    await give(page);
    await allow(page, { usesPerDay: 100, usesPerVisitor: 100, triesPerVisitor: 2 });
    model(answered(429));
    expect((await tap(page, 'a')).status).toBe('failed');
    expect((await tap(page, 'a')).status).toBe('failed');
    expect(await tap(page, 'a')).toEqual({ status: 'used_up' });
    expect(sent).toHaveLength(2);
    expect(await visitorView(page, visitorKeyOf({ address: 'a' }))).toMatchObject({ usedUp: true, makerOut: false });
    expect(await visitorView(page, visitorKeyOf({ address: 'b' }))).toMatchObject({ usedUp: false });
  });

  it('never shows a cut answer as a whole one, and counts it', async () => {
    const page = await makePage();
    await give(page);
    await allow(page);
    const before = (await universeAiLeft(sara)).left;
    model(answered(200, JSON.stringify({ choices: [{ message: { content: 'Maya found a' }, finish_reason: 'length' }], usage: { prompt_tokens: 40, completion_tokens: 12 } })));
    expect(await tap(page)).toEqual({ status: 'failed' });
    expect((await universeAiLeft(sara)).left).toBe(before - 1);
    expect(await uses(page, true)).toBe(1);
    expect(await prisma.botsAiUsage.findFirstOrThrow({ where: { botId: brick } })).toMatchObject({ outputTokens: 12, error: false });
  });

  it('asks for no longer an answer than the maker chose, and follows the reply limit when they chose none', async () => {
    const page = await makePage();
    await give(page);
    await allow(page);
    const most = (await ownerView(page, sara))!.answerMax;
    await tap(page);
    await allow(page, { answerTokens: 700 });
    await tap(page);
    await allow(page, { answerTokens: 1_000_000 });
    await tap(page, 'other');
    expect(sent.map((one) => one.body.max_tokens)).toEqual([most, 700, most]);
    expect((await ownerView(page, sara))!.answerTokens).toBe(1_000_000);
  });

  it('runs more uses at once than the database pool has connections', async () => {
    const page = await makePage();
    await give(page);
    await allow(page, { usesPerDay: 100, usesPerVisitor: 100, triesPerVisitor: 100 });
    const outcomes = await Promise.all(Array.from({ length: 25 }, (_, at) => tap(page, `v${at}`)));
    expect(outcomes.filter((one) => one.status === 'ok')).toHaveLength(25);
  }, 30_000);

  it('says so when the maker’s Universe AI is used up, and tells the maker once', async () => {
    const page = await makePage();
    await give(page);
    await allow(page, { usesPerDay: 100, usesPerVisitor: 100, triesPerVisitor: 100 });
    // The first use opens the usage window; the rest of it goes elsewhere
    expect((await tap(page, 'a')).status).toBe('ok');
    const left = (await universeAiLeft(sara)).left;
    await prisma.botsAiUsage.createMany({ data: Array.from({ length: left - 1 }, () => ({ botId: brick, providerId: provider, talkedPersonId: sara })) });
    expect((await tap(page, 'a')).status).toBe('ok');
    expect(await visitorView(page, visitorKeyOf({ address: 'b' }))).toMatchObject({ state: 'on', usedUp: true, makerOut: true });
    expect(await tap(page, 'b')).toEqual({ status: 'used_up' });
    const owner = (await ownerView(page, sara))!;
    expect(owner.universeLeft).toBe(0);
    expect(owner.universeResetsAt).not.toBeNull();
    expect(await prisma.userNotice.findMany({ where: { userId: sara, kind: 'page_ai' }, select: { title: true } })).toEqual([{ title: 'Your Universe AI is used up for now' }]);
  });

  it('never counts a page’s uses toward the Brick’s own limit per person', async () => {
    await prisma.bot.update({ where: { id: brick }, data: { dailyReplyCap: 1 } });
    try {
      const page = await makePage();
      await give(page);
      await allow(page);
      await tap(page, 'a');
      expect(await checkReplyAllowance(brick, { userId: `sara-${tag}`, source: 'universe-ai' })).toEqual({ allowed: true });
      // A reply in chat still counts toward it
      await prisma.botsAiUsage.create({ data: { botId: brick, providerId: provider, talkedPersonId: sara } });
      expect(await checkReplyAllowance(brick, { userId: `sara-${tag}`, source: 'universe-ai' })).toMatchObject({ allowed: false, limit: 'bot' });
    } finally {
      await prisma.bot.update({ where: { id: brick }, data: { dailyReplyCap: null } });
    }
  });

  it('keeps the published page on the job the maker allowed while a new one is a draft', async () => {
    const page = await makePage();
    await give(page);
    await allow(page, { usesPerDay: 100, usesPerVisitor: 100, triesPerVisitor: 100 });
    await prisma.artifact.update({ where: { id: page }, data: { publishedVersion: 1, followsLatest: false } });
    // A new version of the page, written with a new job
    await prisma.artifact.update({ where: { id: page }, data: { latestVersion: 2 } });
    await give(page, { job: 'Write a poem instead.' });
    const visit = () => tap(page, 'a');
    const latest = () => runPageAi({ artifactId: page, visitorKey: 'acct:x', inputs, seesLatest: true });
    expect((await visit()).status).toBe('ok');
    expect(sent[0].body.messages[0].content).toContain(ask.job);
    expect(await latest()).toEqual({ status: 'off' });
    expect(await ownerView(page, sara)).toMatchObject({ state: 'waiting', liveStillRuns: true });
    await allow(page, { usesPerDay: 100, usesPerVisitor: 100, triesPerVisitor: 100 });
    await visit();
    expect(sent[1].body.messages[0].content).toContain(ask.job);
    await latest();
    expect(sent[2].body.messages[0].content).toContain('Write a poem instead.');
    await prisma.artifact.update({ where: { id: page }, data: { publishedVersion: 2 } });
    await visit();
    expect(sent[3].body.messages[0].content).toContain('Write a poem instead.');
  });

  it('keeps the published page running when only the job changes, and not once a new page goes out without its yes', async () => {
    const page = await makePage();
    await give(page);
    await allow(page, { usesPerDay: 100, usesPerVisitor: 100, triesPerVisitor: 100 });
    // The page was changed and published without touching the job, then the job alone is reworded
    await prisma.artifact.update({ where: { id: page }, data: { latestVersion: 2, publishedVersion: 2, followsLatest: false } });
    await give(page, { job: 'Write a longer story.' });
    expect((await tap(page, 'a')).status).toBe('ok');
    expect(sent[0].body.messages[0].content).toContain(ask.job);
    await prisma.artifact.update({ where: { id: page }, data: { latestVersion: 3 } });
    await give(page, { job: 'Write a song.' });
    expect((await tap(page, 'a')).status).toBe('ok');
    await prisma.artifact.update({ where: { id: page }, data: { publishedVersion: 3 } });
    expect(await tap(page, 'a')).toEqual({ status: 'off' });
    expect(await visitorView(page, visitorKeyOf({ address: 'a' }))).toMatchObject({ state: 'waiting' });
    // Stop takes every allowed job with it
    expect(await stopJob(page, sara)).toBe(true);
    await prisma.artifact.update({ where: { id: page }, data: { publishedVersion: 2 } });
    expect(await tap(page, 'a')).toEqual({ status: 'off' });
  });

  it('wants a label of its own for each field', () => {
    expect(askSchema.safeParse({ ...ask, sends: [{ name: 'a', label: 'Name' }, { name: 'b', label: 'name' }] }).success).toBe(false);
    expect(askSchema.safeParse(ask).success).toBe(true);
  });

  async function ownKey(kind: string, type: 'openai' | 'lmstudio', endpoint: string) {
    return (await prisma.botsAiProvider.create({ data: { providerId: `key-${kind}-${randomUUID().slice(0, 8)}`, ownerId: sara, name: `${kind} key`, type, enabled: true, endpoint, model: 'm', apiKeyEncrypted: encryptApiKey('k'), settings: { kind } } })).providerId;
  }
  const keyAnswers = (answer: unknown) => (safeRequest as jest.Mock).mockReset().mockResolvedValue(answer);
  const good = { ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content: 'Yes.' } }] }) };

  it('requires HTTPS for Universe and personal page AI before sending any request', async () => {
    const page = await makePage();
    await give(page);
    await allow(page);
    const endpoint = 'http://model.example.test/v1';
    const key = await ownKey('openai', 'openai', endpoint);
    try {
      await prisma.botsAiProvider.update({ where: { providerId: provider }, data: { endpoint } });
      expect(await tap(page)).toMatchObject({ status: 'failed' });
      expect(sent).toHaveLength(0);
      await allow(page, { runsOn: key });
      keyAnswers(good);
      expect(await runPageAi({ artifactId: page, visitorKey: visitorKeyOf({ address: 'second' }), inputs, toldMakersServer: true })).toMatchObject({ status: 'failed' });
      expect(safeRequest).not.toHaveBeenCalled();
    } finally {
      await prisma.botsAiProvider.update({ where: { providerId: provider }, data: { endpoint: 'https://model.example.test/v1' } });
      await prisma.botsAiProvider.delete({ where: { providerId: key } });
    }
  });

  it('records the model that actually answered the page on the maker’s current key', async () => {
    const key = await ownKey('openai', 'openai', 'https://model.example.test/v1');
    try {
      const page = await makePage();
      await give(page);
      await allow(page, { runsOn: key });
      keyAnswers({ ...good, body: JSON.stringify({ model: 'actual-model', choices: [{ message: { content: 'Yes.' } }] }) });
      expect(await runPageAi({ artifactId: page, visitorKey: visitorKeyOf({ address: 'who' }), inputs, toldMakersServer: true })).toEqual({ status: 'ok', text: 'Yes.' });
      const answered = lastAnswered(await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId: key } }));
      expect(Object.keys(answered)).toEqual(['actual-model']);
    } finally {
      await prisma.botsAiProvider.delete({ where: { providerId: key } });
    }
  });

  it('marks the maker’s key down only for what is about the key', async () => {
    const key = await ownKey('openai', 'openai', 'https://api.openai.com/v1');
    try {
      const page = await makePage();
      await give(page);
      await allow(page, { runsOn: key, usesPerDay: 100, usesPerVisitor: 100, triesPerVisitor: 100 });
      for (const answer of [{ ok: true, status: 429, body: '' }, { ok: false, reason: 'timeout' }, { ok: true, status: 200, body: '{}' }, { ok: true, status: 503, body: '' }, { ok: false, reason: 'unreachable' }]) {
        keyAnswers(answer);
        await tap(page, 'a');
        await tap(page, 'a');
      }
      expect(await prisma.botsAiProvider.findUnique({ where: { providerId: key } })).toMatchObject({ downSince: null, failedReplies: 0 });
      keyAnswers({ ok: true, status: 401, body: '' });
      await tap(page, 'a');
      expect((await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId: key } })).downSince).not.toBeNull();
    } finally {
      await prisma.botsAiProvider.delete({ where: { providerId: key } });
    }
  });

  // The key check asks for a fixed reply of its own: it is told apart from a use of the page by what it sends
  const isCheck = (call: unknown[]) => (call[1] as { body: { messages: { content: string }[] } }).body.messages[0].content === 'Say ok.';
  const checks = () => (safeRequest as jest.Mock).mock.calls.filter(isCheck).length;
  function keyProvider(use: number, check: number, list = { ok: true, status: 200, body: JSON.stringify({ data: [{ id: 'm' }] }) }) {
    (safeGet as jest.Mock).mockReset().mockResolvedValue(list);
    (safeRequest as jest.Mock).mockReset().mockImplementation(async (...call: unknown[]) => {
      const status = isCheck(call) ? check : use;
      return status === 200 ? good : { ok: true, status, body: 'no' };
    });
  }
  const keyRow = (key: string) => prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId: key } });
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  async function until(done: () => Promise<boolean>) {
    for (let at = 0; at < 500; at += 1) {
      if (await done()) return;
      await pause(10);
    }
    throw new Error('The key check did not finish');
  }
  /** One use, a second in the past, so what the check writes afterwards is later than it. */
  async function useWithKey(page: string) {
    const at = new Date(Date.now() - 1_000);
    expect(await runPageAi({ artifactId: page, visitorKey: visitorKeyOf({ address: 'a' }), inputs }, at)).toEqual({ status: 'failed' });
    return at;
  }
  const checkedAfter = (key: string, at: Date) => until(async () => ((await keyRow(key)).healthCheckedAt?.getTime() ?? 0) > at.getTime());
  async function pageOnKey(key: string) {
    const page = await makePage();
    await give(page);
    await allow(page, { runsOn: key, usesPerDay: 100, usesPerVisitor: 100, triesPerVisitor: 100 });
    return page;
  }

  it.each([400, 403, 404])('keeps a key up after a %i when the key check passes, checking at most once every 5 minutes', async (status) => {
    const key = await ownKey('openai', 'openai', 'https://api.openai.com/v1');
    try {
      const page = await pageOnKey(key);
      keyProvider(status, 200);
      await checkedAfter(key, await useWithKey(page));
      expect(checks()).toBe(1);
      expect(await keyRow(key)).toMatchObject({ downSince: null, failedReplies: 0 });
      await useWithKey(page);
      await pause(100);
      expect(checks()).toBe(1);
      await prisma.botsAiProvider.update({ where: { providerId: key }, data: { healthCheckedAt: new Date(Date.now() - RECHECK_MS - 60_000) } });
      await checkedAfter(key, await useWithKey(page));
      expect(checks()).toBe(2);
    } finally {
      await prisma.botsAiProvider.delete({ where: { providerId: key } });
    }
  });

  it.each([
    [403, 403, 'rejected'],
    [404, 404, 'model'],
  ])('marks a key down after a %i only when the key check also fails, and then follows “If this is down”', async (use, check, reason) => {
    const key = await ownKey('openai', 'openai', 'https://api.openai.com/v1');
    try {
      const page = await pageOnKey(key);
      keyProvider(use, check);
      await useWithKey(page);
      await until(async () => (await keyRow(key)).downSince !== null);
      expect(await keyRow(key)).toMatchObject({ downReason: reason });
      expect(sent).toHaveLength(0);
      expect((await tap(page, 'a')).status).toBe('ok');
      expect(sent).toHaveLength(1);
    } finally {
      await prisma.botsAiProvider.delete({ where: { providerId: key } });
    }
  });

  it('leaves the key as it was when the key check gets no answer', async () => {
    const key = await ownKey('openai', 'openai', 'https://api.openai.com/v1');
    try {
      const page = await pageOnKey(key);
      keyProvider(403, 503);
      await checkedAfter(key, await useWithKey(page));
      expect(checks()).toBe(1);
      expect(await keyRow(key)).toMatchObject({ downSince: null, failedReplies: 0 });
    } finally {
      await prisma.botsAiProvider.delete({ where: { providerId: key } });
    }
  });

  it('leaves the key Working when a reply works while the page’s check of it is out', async () => {
    const key = await ownKey('openai', 'openai', 'https://api.openai.com/v1');
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    try {
      const page = await pageOnKey(key);
      keyProvider(403, 403);
      (safeRequest as jest.Mock).mockImplementation(async (...call: unknown[]) => {
        if (isCheck(call)) await held;
        return { ok: true, status: 403, body: 'no' };
      });
      await useWithKey(page);
      await until(async () => checks() === 1);
      await recordReply(key, { ok: true });
      release();
      await pause(500);
      expect(await keyRow(key)).toMatchObject({ downSince: null, downReason: null });
    } finally {
      release();
      await prisma.botsAiProvider.delete({ where: { providerId: key } });
    }
  });

  it.each([402, 403])('answers the visitor after a %i without waiting for a key check', async (status) => {
    const key = await ownKey('openai', 'openai', 'https://api.openai.com/v1');
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    try {
      const page = await pageOnKey(key);
      keyProvider(status, 200);
      (safeRequest as jest.Mock).mockImplementation(async (...call: unknown[]) => {
        if (!isCheck(call)) return { ok: true, status, body: 'no' };
        await held;
        return good;
      });
      // The check does not answer until after this has returned
      const at = await useWithKey(page);
      release();
      await until(async () => {
        const row = await keyRow(key);
        return row.downSince !== null || (row.healthCheckedAt?.getTime() ?? 0) > at.getTime();
      });
    } finally {
      release();
      await prisma.botsAiProvider.delete({ where: { providerId: key } });
    }
  });

  it('marks a Gemini key down when a 400 turns out to be the key itself', async () => {
    const key = await ownKey('gemini', 'openai', kindInfo('gemini')!.base!);
    try {
      const page = await pageOnKey(key);
      keyProvider(400, 400, { ok: true, status: 400, body: JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.' } }) });
      await useWithKey(page);
      await until(async () => (await keyRow(key)).downSince !== null);
      expect(await keyRow(key)).toMatchObject({ downReason: 'rejected' });
    } finally {
      await prisma.botsAiProvider.delete({ where: { providerId: key } });
    }
  });

  it('says where the words really go: any typed address is the maker’s server, and Universe AI while it is down', async () => {
    const nim = await ownKey('nim', 'openai', 'https://nim.example.com/v1');
    try {
      const page = await makePage();
      await give(page);
      await allow(page, { runsOn: nim, usesPerDay: 100, usesPerVisitor: 100, triesPerVisitor: 100 });
      keyAnswers(good);
      const who = visitorKeyOf({ address: 'a' });
      expect(await visitorView(page, who)).toMatchObject({ makersServer: true });
      // Someone whose line did not say so: nothing is sent to it
      expect(await tap(page, 'a')).toEqual({ status: 'failed' });
      expect(safeRequest).not.toHaveBeenCalled();
      expect(await uses(page)).toBe(0);
      expect((await runPageAi({ artifactId: page, visitorKey: who, inputs, toldMakersServer: true })).status).toBe('ok');
      await prisma.botsAiProvider.update({ where: { providerId: nim }, data: { downSince: new Date(), healthCheckedAt: new Date() } });
      expect(await visitorView(page, who)).toMatchObject({ makersServer: false });
      expect((await tap(page, 'a')).status).toBe('ok');
      expect(sent).toHaveLength(1);
    } finally {
      await prisma.botsAiProvider.delete({ where: { providerId: nim } });
    }
  });

  it('counts a guest by the address our proxy saw, not by one the caller wrote', async () => {
    const page = await makePage();
    await give(page);
    await allow(page, { usesPerDay: 100, usesPerVisitor: 1 });
    const from = (chain: string) => publicUse(request(`/api/page-ai/${page}`, { method: 'POST', body: { inputs }, headers: { 'x-forwarded-for': chain } }), { params: Promise.resolve({ artifactId: page }) });
    expect(await (await from('198.51.100.1, 203.0.113.7')).json()).toMatchObject({ status: 'ok' });
    expect(await (await from('198.51.100.2, 203.0.113.7')).json()).toEqual({ status: 'used_up' });
  });

  it('forgets who used a page once the day has passed', async () => {
    const page = await makePage();
    await give(page);
    await allow(page);
    await tap(page, 'a');
    await runPageAiSweep(new Date());
    expect(await uses(page)).toBe(1);
    await runPageAiSweep(new Date(Date.now() + 24 * 60 * 60 * 1000));
    expect(await uses(page)).toBe(0);
  });

  it('gives up on a lock instead of queuing on the tables everyone uses', () => {
    const sql = readFileSync('prisma/migrations/20270106092000_page_ai/migration.sql', 'utf8');
    expect(sql.indexOf("SET lock_timeout = '5s';")).toBeLessThan(sql.indexOf('CREATE TABLE'));
    expect(sql.trimEnd().endsWith('RESET lock_timeout;')).toBe(true);
  });

  it('refuses a field that is too long or a page with nothing typed', async () => {
    const page = await makePage();
    await give(page);
    await allow(page);
    expect(await tap(page, 'a', { name: 'x'.repeat(FIELD_CHARS + 1) })).toEqual({ status: 'bad_input' });
    expect(await tap(page, 'a', {})).toEqual({ status: 'bad_input' });
    expect(sent).toHaveLength(0);
  });

  it('stops at once', async () => {
    const page = await makePage();
    await give(page);
    await allow(page);
    expect(await stopJob(page, omar)).toBe(false);
    expect(await stopJob(page, sara)).toBe(true);
    expect(await tap(page)).toEqual({ status: 'off' });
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
    const approve = { hash: seen.owner.job.hash, runsOn: 'universe-ai', usesPerDay: 5, usesPerVisitor: 5, triesPerVisitor: 9 };
    expect((await game({ viewer: guest, approve })).status).toBe(403);
    expect((await (await game({ viewer: owner, approve })).json()).state).toBe('on');
    expect((await (await game({ viewer: guest })).json()).owner).toBeUndefined();
    expect(await (await game({ viewer: guest, address: '203.0.113.9', inputs })).json()).toMatchObject({ status: 'ok' });
    const at = { params: Promise.resolve({ artifactId: page }) };
    expect(await (await publicGet(request(`/api/page-ai/${page}`), at)).json()).toEqual({ state: 'on', usedUp: false, makerOut: false, makersServer: false });
    expect(await (await publicUse(request(`/api/page-ai/${page}`, { method: 'POST', body: { inputs } }), { params: Promise.resolve({ artifactId: page }) })).json()).toMatchObject({ status: 'ok' });
    await prisma.artifact.update({ where: { id: page }, data: { openScope: 'me', followsLatest: false } });
    expect((await publicGet(request(`/api/page-ai/${page}`), { params: Promise.resolve({ artifactId: page }) })).status).toBe(404);
  });
});
