/**
 * Brick reports (mock "Brick reports inbox", slices 1-3), against a real database: a Brick's product-only note is counted into a problem,
 * capped per Brick and day, answered with the same receipt when sent again, given the person's own words only when they send them, read
 * back and taken back with the chat's key, and ranked in the super admin's inbox with counts only.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const mockUser: { current: { id: string; email?: string | null } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: (email: string | null) => email === 'boss@example.test' }));

import * as Sentry from '@sentry/nextjs';
import * as alerts from '@/lib/computer-alerts';
import { prisma } from '@/lib/db';
import { POST as work } from '@/app/api/bricks/reports/work/route';
import { issuePreview } from '@/lib/report-codes';
import { reportHeadline } from '@/lib/report-words';
jest.mock('@/lib/github/api', () => ({ gitHubRequest: jest.fn() }));
jest.mock('@sentry/nextjs', () => {
  const real = jest.requireActual('@sentry/nextjs');
  return { ...real, getClient: jest.fn(real.getClient) };
});
jest.mock('@/lib/computer-alerts', () => {
  const real = jest.requireActual('@/lib/computer-alerts');
  return { ...real, tellSentry: jest.fn(real.tellSentry) };
});
// The operator's connection is the real one (none, in these tests) unless a test gives them one
jest.mock('@/lib/github/connection', () => {
  const real = jest.requireActual('@/lib/github/connection');
  return { ...real, existingGitHub: jest.fn(real.existingGitHub) };
});
jest.mock('@/lib/github/access', () => {
  const real = jest.requireActual('@/lib/github/access');
  return { ...real, tokenForRepo: jest.fn(real.tokenForRepo) };
});
import { gitHubRequest } from '@/lib/github/api';
import { tokenForRepo } from '@/lib/github/access';
import { existingGitHub } from '@/lib/github/connection';
import { createBrick } from '@/lib/brick-create';
import { changeReadyMadeApps } from '@/lib/app-adapter/settings';
import {
  NOTES_PER_BRICK_PER_DAY,
  RECEIPT_WAIT_MS,
  TAKE_BACK_MS,
  confirmReportReceipts,
  forgetReportWordsOf,
  recordReportNote,
  reportInbox,
  reportNoteStatus,
  reportProblem,
  answerPair,
  moveProblem,
  setLevelByHand,
  takeBackReportNote,
  withdrawUndelivered,
} from '@/lib/brick-reports';
import { acknowledgeFix, claimFixNotice, LIVE_HOLD_MS, NOTICE_HOLD_MS } from '@/lib/report-delivery';
import { DETAILS_KEPT_DAYS, forgetOldDetails, markOrbitFixesLive, ORBIT_HOLD_MS, sweepReports, tellAdmins } from '@/lib/report-triage';
import { POST as sendNote } from '@/app/api/bricks/reports/route';
import { POST as takeBack } from '@/app/api/me/brick-reports/take-back/route';
import { POST as addWords } from '@/app/api/me/brick-reports/words/route';
import { POST as readStatus } from '@/app/api/me/brick-reports/status/route';
import { POST as confirmDelivered } from '@/app/api/bricks/reports/delivered/route';
import { GET as inboxGet } from '@/app/api/admin/brick-reports/route';
import { GET as problemGet, PATCH as problemPatch } from '@/app/api/admin/brick-reports/[id]/route';
import { POST as openIssue } from '@/app/api/admin/brick-reports/[id]/issue/route';
import { GET as byNumber } from '@/app/api/admin/brick-reports/report/[number]/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
// Letters only, so it fits in a tool name (what ran): each test's notes have their own, so they never join another run's problems
const tag = randomUUID().slice(0, 8).replace(/\d/g, (digit) => 'ghijklmnop'[Number(digit)]);
const SERVICE_TOKEN = `service-${tag}`;
const request = (path: string, init: { method?: string; body?: unknown; token?: string; language?: string } = {}) =>
  new NextRequest(`http://localhost${path}`, {
    method: init.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      ...(init.language ? { 'accept-language': init.language } : {}),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });

let sara = '';
let omar = '';
let boss = '';
let saraBrick = '';
let omarBrick = '';
const envBefore = process.env.BOT_SERVICE_TOKEN;
const keyBefore = process.env.ENCRYPTION_KEY;
const problems = new Set<string>();
const bricks = new Set<string>();
/** Every note this run kept, by id: a note whose Brick was deleted has no Brick left to find it by. */
const notes = new Set<string>();
const keep = (problemId: string | null | undefined) => {
  if (problemId) problems.add(problemId);
};
const problemOf = async (id: unknown) => (await prisma.brickReportNote.findUniqueOrThrow({ where: { id: id as string }, select: { problemId: true } })).problemId!;

/** One move by hand, as the operator routes make it: a named release is the game's. */
const setReportState = (id: string, state: 'new' | 'working' | 'fixed' | 'not_a_problem', now: Date = new Date(), over: { issue?: string; release?: string; since?: Date } = {}) =>
  moveProblem(
    id,
    state === 'working' ? { to: state, issue: over.issue } : state === 'fixed' ? { to: state, ...(over.release ? { by: 'game' as const, release: over.release } : {}), since: over.since ?? null } : { to: state },
    null,
    now,
  );
/** Whether the list holds this problem under this tab. */
const listed = async (tab: 'new' | 'working' | 'closed', problemId: string) => (await reportInbox()).problems.some((row) => row.id === problemId && row.tab === tab);

/** Moves a closing past the hour in which nobody is told yet. */
const anHourOn = (id: string) => prisma.brickReportProblem.update({ where: { id }, data: { closedAt: new Date(Date.now() - NOTICE_HOLD_MS - 1000) } });

/** Marks a case fixed the way the operator page does: with the working state it read. */
const markFixed = async (problemId: string, release: string, now?: Date) =>
  setReportState(problemId, 'fixed', now, { release, since: (await prisma.brickReportProblem.findUniqueOrThrow({ where: { id: problemId }, select: { stateAt: true } })).stateAt ?? undefined });

const ref = () => randomBytes(32).toString('hex');
/** A product-only note: `step` names what ran (a tool of this run only), so each test counts into problems of its own. */
const note = (botId: string, step: string, over: Record<string, unknown> = {}) => ({
  botId,
  personKey: `person:${botId}`,
  ref: ref(),
  kind: 'problem',
  area: 'pages',
  operation: `${step}_${tag}`,
  failure: 'failed',
  retried: false,
  effect: 'stopped',
  ...over,
});
const idea = (botId: string, step: string) => ({ botId, ref: ref(), kind: 'idea' as const, area: 'other' as const, operation: `${step}_${tag}`, failure: 'idea' as const, retried: false, effect: 'idea' as const });
/** New Bricks for Sara and Omar: a Brick sends at most so many notes a day, so a long test starts with Bricks that sent none. */
async function freshPair(): Promise<[string, string]> {
  const pair: [string, string] = [(await createBrick({ ownerId: sara, name: 'Stay' })).id, (await createBrick({ ownerId: omar, name: 'Chef' })).id];
  pair.forEach((id) => bricks.add(id));
  return pair;
}
const me = (path: string, body: unknown) => request(path, { method: 'POST', body });

let lostReceipt = false;
async function send(body: Record<string, unknown>) {
  const response = await sendNote(request('/api/bricks/reports', { method: 'POST', body, token: SERVICE_TOKEN }));
  const json = (await response.json()) as Record<string, unknown>;
  if (json.sent === true) {
    notes.add(json.id as string);
    const row = await prisma.brickReportNote.findUnique({ where: { id: json.id as string }, select: { problemId: true } });
    keep(row?.problemId);
  }
  // The chat got its receipt (the bot server says so once its message went out), unless a test is about a lost one
  if (json.sent === true && !lostReceipt) await confirmReportReceipts(body.botId as string, [json.id as string]);
  return { status: response.status, json };
}

run('Brick reports', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = SERVICE_TOKEN;
    // The take-back key is kept sealed, to hand the same receipt back when a note is sent again
    process.env.ENCRYPTION_KEY = keyBefore || 'a'.repeat(64);
    const person = (name: string, email?: string) => prisma.user.create({ data: { uuid: `${name}-${tag}`, email: email ?? `${name}-${tag}@example.test`, name } });
    sara = (await person('sara')).id;
    omar = (await person('omar')).id;
    boss = (await person('boss', 'boss@example.test')).id;
    saraBrick = (await createBrick({ ownerId: sara, name: 'Stay' })).id;
    omarBrick = (await createBrick({ ownerId: omar, name: 'Chef' })).id;
    bricks.add(saraBrick).add(omarBrick);
  });
  afterAll(async () => {
    if (envBefore === undefined) delete process.env.BOT_SERVICE_TOKEN;
    else process.env.BOT_SERVICE_TOKEN = envBefore;
    if (keyBefore === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = keyBefore;
    // Only this run's own notes, then only the problems no other run's notes still hold (Universe's own GitHub is one shared problem,
    // app:github, which another run on the same database may be using)
    await prisma.brickReportNote.deleteMany({ where: { OR: [{ botId: { in: [...bricks] } }, { id: { in: [...notes] } }] } });
    await prisma.brickReportProblem.deleteMany({ where: { id: { in: [...problems] }, notes: { none: {} } } });
    await prisma.user.deleteMany({ where: { id: { in: [sara, omar, boss] } } });
    await prisma.$disconnect();
  });

  it('counts only accepted notes, once per occurrence, without submitted words in the operator response', async () => {
    const [brick] = await freshPair();
    const payload = { ...idea(brick, 'receipt'), area: 'pages' as const };
    const one = await recordReportNote(payload);
    if (!one.sent) throw new Error('not sent');
    const problemId = await problemOf(one.id);
    keep(problemId);
    expect(await reportProblem(problemId)).toBeNull();
    await Promise.all([confirmReportReceipts(brick, [one.id]), confirmReportReceipts(brick, [one.id])]);
    expect(await recordReportNote(payload)).toMatchObject({ id: one.id, again: true });
    await addWords(me('/api/me/brick-reports/words', { id: one.id, key: one.takeBackKey, words: 'synthetic_secret' }));
    mockUser.current = { id: boss, email: 'boss@example.test' };
    const result = await (await problemGet(request('/api/admin/brick-reports/' + problemId), params({ id: problemId }))).json();
    expect(result).toMatchObject({ times: 1, events: 0, withWords: 1 });
    expect(JSON.stringify(result)).not.toContain('synthetic_secret');
  });

  it('only the bot server can send a note, and only product-only fields', async () => {
    const response = await sendNote(request('/api/bricks/reports', { method: 'POST', body: note(saraBrick, 'open_link'), token: 'wrong' }));
    expect(response.status).toBe(401);
    // No free text from the chat: a title, or words as "what ran", are refused
    expect((await send({ ...note(saraBrick, 'open_link'), title: 'Cannot open Blue Plover binder' })).status).toBe(400);
    expect((await send({ ...note(saraBrick, 'open_link'), operation: 'Cannot open Blue Plover binder' })).status).toBe(400);
    expect((await send({ ...note(saraBrick, 'open_link'), ref: 'not-a-ref' })).status).toBe(400);
    // Context holds no words either: only own key or not, the game's version and a model id
    expect((await send({ ...note(saraBrick, 'open_link'), context: { model: 'Blue Plover binder' } })).status).toBe(400);
    expect((await send({ ...note(saraBrick, 'open_link'), context: { tools: ['Blue Plover binder'] } })).status).toBe(400);
    expect((await send({ ...note(saraBrick, 'open_link'), context: { gameVersion: 'Blue Plover binder' } })).status).toBe(400);
  });

  it('a cut-off page or file is its own case, named as cut off', async () => {
    const [brick] = await freshPair();
    const cut = note(brick, 'cut', { area: 'pages', operation: 'make_artifact', code: 'make_artifact_cut_off' });
    const one = await send(cut);
    expect(one.json.sent).toBe(true);
    mockUser.current = { id: boss, email: 'boss@example.test' };
    const problemId = await problemOf(one.json.id as string);
    const shown = await (await problemGet(request('/api/admin/brick-reports/' + problemId), params({ id: problemId }))).json();
    // The screen's headline comes from the code (CaseSummary)
    expect(shown.code).toBe('make_artifact_cut_off');
    expect(reportHeadline({ code: shown.code, tool: shown.operation, failure: shown.failure, area: shown.area })).toBe('Making a page: cut off');
    const two = await send({ ...cut, ref: ref(), code: 'make_artifact_failed' });
    expect(await problemOf(two.json.id as string)).not.toBe(await problemOf(one.json.id as string));
    // The reason belongs to the tools that can be cut off, and to no other
    expect((await send({ ...cut, ref: ref(), operation: 'set_reminder', code: 'set_reminder_cut_off' })).status).toBe(400);
    // Their diagnostics are not left waiting for the tests that claim the queue
    await prisma.brickReportNote.deleteMany({ where: { botId: brick } });
  });

  it('keeps the model on Universe AI, and on an owner\'s own key only a model Universe runs itself', async () => {
    const [brick] = await freshPair();
    const providerId = `srv-${tag}`;
    await prisma.botsAiProvider.create({ data: { providerId, name: providerId, type: 'openai', model: `known-model-${tag}` } });
    try {
      const kept = async (context: Record<string, unknown>) => {
        const { json } = await send({ ...idea(brick, 'model'), ref: ref(), context });
        return (await prisma.brickReportNote.findUniqueOrThrow({ where: { id: json.id as string }, select: { context: true } })).context;
      };
      expect(await kept({ ownKey: false, model: 'vendor/server-model:v2' })).toEqual({ ownKey: false, model: 'vendor/server-model:v2' });
      expect(await kept({ ownKey: true, model: `known-model-${tag}` })).toEqual({ ownKey: true, model: `known-model-${tag}` });
      // A private name (their own server, a trained copy) is not stored at all
      expect(await kept({ ownKey: true, model: 'ft:sara-private-copy' })).toEqual({ ownKey: true });
      // How a cut-off reply was used: counts only
      const reply = { used: 8192, limit: 8192, thinking: 5900 };
      expect(await kept({ ownKey: false, reply })).toEqual({ ownKey: false, reply });
      expect((await send({ ...idea(brick, 'model'), ref: ref(), context: { reply: { used: 1, words: 'Blue Plover' } } })).status).toBe(400);
      // Not said whose key it ran on: treated as the owner's
      expect(await kept({ model: 'ft:sara-private-copy' })).toEqual({});
    } finally {
      await prisma.botsAiProvider.delete({ where: { providerId } });
    }
  });

  it('opens a report by the number on its receipt, with its facts, and gives nothing for one taken back', async () => {
    const [brick] = await freshPair();
    const facts = {
      ownKey: false,
      gameVersion: 'v9.9.9',
      model: 'vendor/server-model',
      reply: { used: 8192, limit: 8192, thinking: 5900, by: 'universe' },
      ai: { type: 'openai', custom: false },
      run: { ms: 41000, firstMs: 900, http: 503, before: ['read_page', 'app'], workedLater: false, unconfirmed: false },
    };
    const sent = await send(note(brick, 'number', { area: 'pages', operation: 'change_artifact', code: 'change_artifact_cut_off', context: facts }));
    const id = sent.json.id as string;
    await send({ ...idea(brick, 'older'), ref: ref(), context: { gameVersion: 'v1.0.0' } });
    await prisma.brickReportNote.updateMany({ where: { botId: brick }, data: { deliveredAt: new Date() } });
    const number = 'RC-' + createHash('sha256').update(id).digest('hex').slice(0, 8).toUpperCase();
    const look = (typed: string) => byNumber(request('/api/admin/brick-reports/report/x'), params({ number: typed }));
    mockUser.current = { id: sara, email: 'sara@example.test' };
    expect((await look(number)).status).toBe(403);
    mockUser.current = { id: boss, email: 'boss@example.test' };
    for (const typed of [number, number.toLowerCase(), '#' + number.slice(3), number.slice(3)]) {
      const found = await (await look(typed)).json();
      expect(found.report).toMatchObject({ reference: number, model: facts.model, ownKey: false, reply: facts.reply, ai: facts.ai, run: facts.run, version: 'v9.9.9' });
      expect(found.problem).toMatchObject({ code: 'change_artifact_cut_off', firstVersion: 'v9.9.9' });
    }
    // Nothing but the closed facts gets in
    for (const context of [{ run: { before: ['Blue Plover'] } }, { run: { error: 'Blue Plover' } }, { ai: { type: 'openai', custom: true, address: 'x' } }, { reply: { used: 1, by: 'sara' } }]) {
      expect((await send({ ...idea(brick, 'number'), ref: ref(), context })).status).toBe(400);
    }
    for (const typed of ['RC-00000000', 'nonsense', '']) expect((await look(typed)).status).toBe(404);
    await prisma.brickReportNote.update({ where: { id }, data: { takenBackAt: new Date() } });
    expect((await look(number)).status).toBe(404);
    await prisma.brickReportNote.deleteMany({ where: { botId: brick } });
  });

  it('keeps a note with no words: its title is built from fixed words, and draft words only come back cleaned, not kept', async () => {
    const { json } = await send(
      note(saraBrick, 'open_link', {
        area: 'files',
        failure: 'timed_out',
        retried: true,
        draftWords: 'Sent https://booking.example.com/x?id=1 and bawes.net/stay to @khalid, call +965 5555 1234. Order 1234567 failed',
      }),
    );
    expect(json.sent).toBe(true);
    expect(json.note).toEqual({ kind: 'problem', area: 'files', title: 'Timed out: Files', operation: `open_link_${tag}`, failure: 'timed_out', retried: true, effect: 'stopped' });
    expect(json.wordsPreview).toBe('Sent and to, call. Order failed');
    const row = await prisma.brickReportNote.findUniqueOrThrow({ where: { id: json.id as string } });
    expect(row.words).toBe('');
    expect(JSON.stringify(row)).not.toContain('Order');
    // The person is only a one-way hash (marked only as signed in or guest), and the take-back key is never kept as it is
    expect(row.personKey).toMatch(/^p:[0-9a-f]{32}$/);
    expect(row.personKey).not.toContain(saraBrick);
    expect(row.takeBackHash).not.toBe(json.takeBackKey);
    expect(row.takeBackSealed).not.toContain(json.takeBackKey as string);
  });

  it('an App is named only when it is in the catalog; any other App is just "an App"', async () => {
    const [saraBrick] = await freshPair();
    const key = `rep-${tag}`;
    await prisma.appCatalogEntry.create({ data: { key, name: 'Report Mail', blurb: 'Test', serverUrl: 'https://example.test/mcp' } });
    try {
      const known = await send(note(saraBrick, 'x', { area: 'apps', operation: `app:${key}`, failure: 'signed_out' }));
      expect(known.json.note).toMatchObject({ operation: `app:${key}`, title: 'Signed out: Report Mail App' });
      const unknown = await send(note(saraBrick, 'x', { area: 'apps', operation: `app:private-${tag}`, failure: 'signed_out' }));
      expect(unknown.json.note).toMatchObject({ operation: 'app', title: 'Signed out: an App' });
      // Known only by its connection: named by the catalog App it came from, never by the name the person gave it
      const fromCatalog = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Blue Plover binder', serverUrl: 'https://example.test/mcp', catalogKey: key } });
      const own = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Blue Plover binder', serverUrl: 'https://example.test/own' } });
      const viaCatalog = await send(note(saraBrick, 'x', { area: 'apps', operation: 'app', appConnectionId: fromCatalog.id, failure: 'failed' }));
      expect(viaCatalog.json.note).toMatchObject({ operation: `app:${key}`, title: 'Failed: Report Mail App' });
      const viaOwn = await send(note(saraBrick, 'x', { area: 'apps', operation: 'app', appConnectionId: own.id, failure: 'failed' }));
      expect(viaOwn.json.note).toMatchObject({ operation: 'app', title: 'Failed: an App' });
      for (const sent of [viaCatalog, viaOwn]) {
        const row = await prisma.brickReportNote.findUniqueOrThrow({ where: { id: sent.json.id as string } });
        expect(JSON.stringify(row)).not.toContain('Blue Plover');
        expect(JSON.stringify(row)).not.toContain(own.id);
      }
      await prisma.appConnection.deleteMany({ where: { id: { in: [fromCatalog.id, own.id] } } });
    } finally {
      await prisma.appCatalogEntry.delete({ where: { key } });
    }
  });

  it('GitHub and a ready-made App are named from Universe\'s own lists, by key or by connection; one no list knows is just "an App"', async () => {
    const [saraBrick] = await freshPair();
    const toolkit = `ready${tag}`;
    await prisma.providerApp.create({
      data: { key: toolkit, name: 'Ready Mail', nameKey: 'readymail', slugKey: toolkit, categories: [], groups: [], connect: 'oauth', authSchemes: [], providerOrder: 1 },
    });
    const github = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Sara GitHub', serverUrl: 'https://example.test/gh', catalogKey: '@github' } });
    const readyMade = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Blue Plover binder', serverUrl: 'https://example.test/rm', providerToolkit: toolkit } });
    const unknownToolkit = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Mine', serverUrl: 'https://example.test/u', providerToolkit: `nolist${tag}` } });
    try {
      const byKey = await send(note(saraBrick, 'gh1', { area: 'apps', operation: 'app:github', failure: 'not_allowed' }));
      expect(byKey.json.note).toMatchObject({ operation: 'app:github', title: 'Not allowed: GitHub App' });
      const byConnection = await send(note(saraBrick, 'gh2', { area: 'apps', operation: 'app', appConnectionId: github.id, failure: 'not_allowed' }));
      expect(byConnection.json.note).toMatchObject({ operation: 'app:github', title: 'Not allowed: GitHub App' });
      const ready = await send(note(saraBrick, 'rm1', { area: 'apps', operation: `app:${toolkit}`, appConnectionId: readyMade.id, failure: 'signed_out' }));
      expect(ready.json.note).toMatchObject({ operation: `app:${toolkit}`, title: 'Signed out: Ready Mail App' });
      const readyByConnection = await send(note(saraBrick, 'rm2', { area: 'apps', operation: 'app', appConnectionId: readyMade.id, failure: 'failed' }));
      expect(readyByConnection.json.note).toMatchObject({ operation: `app:${toolkit}`, title: 'Failed: Ready Mail App' });
      // Neither the name a person gave nor an unlisted key is kept
      const unlisted = await send(note(saraBrick, 'rm3', { area: 'apps', operation: 'app', appConnectionId: unknownToolkit.id, failure: 'failed' }));
      expect(unlisted.json.note).toMatchObject({ operation: 'app', title: 'Failed: an App' });
      const unlistedKey = await send(note(saraBrick, 'rm4', { area: 'apps', operation: `app:nolist${tag}`, failure: 'failed' }));
      expect(unlistedKey.json.note).toMatchObject({ operation: 'app', title: 'Failed: an App' });
      for (const sent of [byConnection, ready, readyByConnection, unlisted]) {
        const row = await prisma.brickReportNote.findUniqueOrThrow({ where: { id: sent.json.id as string } });
        expect(JSON.stringify(row)).not.toContain('Blue Plover');
        expect(JSON.stringify(row)).not.toContain(readyMade.id);
      }
    } finally {
      await prisma.appConnection.deleteMany({ where: { id: { in: [github.id, readyMade.id, unknownToolkit.id] } } });
      await prisma.providerApp.delete({ where: { key: toolkit } });
    }
  });

  it('a connection only names an App for its own Brick owner; a stale catalog key does not hide the ready-made App; names are cut by whole characters (Opus)', async () => {
    const [saraBrick, omarBrick] = await freshPair();
    const toolkit = `stale${tag}`;
    await prisma.providerApp.create({
      data: { key: toolkit, name: 'Stale Mail', nameKey: 'stalemail', slugKey: toolkit, categories: [], groups: [], connect: 'oauth', authSchemes: [], providerOrder: 1 },
    });
    const saras = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Mine', serverUrl: 'https://example.test/s', catalogKey: `gone-${tag}`, providerToolkit: toolkit } });
    try {
      // Her own Brick: the catalog key is not listed any more, the toolkit is, so the App is still named
      const own = await send(note(saraBrick, 'st1', { area: 'apps', operation: 'app', appConnectionId: saras.id, failure: 'failed' }));
      expect(own.json.note).toMatchObject({ operation: `app:${toolkit}`, title: 'Failed: Stale Mail App' });
      // Someone else's Brick naming her connection learns nothing about it
      const other = await send(note(omarBrick, 'st2', { area: 'apps', operation: 'app', appConnectionId: saras.id, failure: 'failed' }));
      expect(other.json.note).toMatchObject({ operation: 'app', title: 'Failed: an App' });
    } finally {
      await prisma.appConnection.delete({ where: { id: saras.id } });
      await prisma.providerApp.delete({ where: { key: toolkit } });
    }
  });

  it('GitHub sent as @github, a name that comes only from a super admin, a key that fails the pattern, and a long name with an emoji (Opus)', async () => {
    const [saraBrick] = await freshPair();
    const key = `byhand${tag}`;
    // The route only lets a key of letters, digits and . _ - through: @github is for the lib (the bot server sends app:github), and a bad key is refused
    const direct = await recordReportNote({ botId: saraBrick, personKey: `person:${saraBrick}`, ref: ref(), kind: 'problem', area: 'apps', operation: 'app:@github', failure: 'not_allowed', retried: false, effect: 'stopped' });
    expect(direct).toMatchObject({ sent: true, note: { operation: 'app:github', title: 'Not allowed: GitHub App' } });
    if (direct.sent) await confirmReportReceipts(saraBrick, [direct.id]);
    for (const operation of ['app:Bad Key', 'app:UPPER', `app:${'k'.repeat(61)}`, 'app:']) {
      expect((await send(note(saraBrick, 'bad', { area: 'apps', operation, failure: 'failed' }))).status).toBe(400);
    }
    // In the lib (past the route) a key that fails the pattern is never looked up: an App with no name
    const badKey = await recordReportNote({ botId: saraBrick, personKey: `person:${saraBrick}`, ref: ref(), kind: 'problem', area: 'apps', operation: 'app:Bad Key', failure: 'failed', retried: false, effect: 'stopped' });
    expect(badKey).toMatchObject({ sent: true, note: { operation: 'app', title: 'Failed: an App' } });
    if (badKey.sent) await confirmReportReceipts(saraBrick, [badKey.id]);
    // A name only a super admin set (no row in the provider's list), 39 letters then two emoji: cut at 40 characters, the second emoji dropped whole
    const name = `${'n'.repeat(39)}😀😀`;
    await changeReadyMadeApps({ apps: { [key]: { name } } }, boss);
    try {
      const sent = await send(note(saraBrick, 'by_hand', { area: 'apps', operation: `app:${key}`, failure: 'failed' }));
      expect(sent.json.note).toMatchObject({ operation: `app:${key}`, title: `Failed: ${'n'.repeat(39)}😀 App` });
      expect(JSON.stringify(sent.json.note)).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    } finally {
      await changeReadyMadeApps({ apps: { [key]: null } }, boss);
    }
  });

  it('a ready-made App whose key starts with an underscore is named by its connection; a title of long emoji names is cut by whole characters (CodeRabbit)', async () => {
    const [saraBrick] = await freshPair();
    const toolkit = `_${tag}1`;
    await prisma.providerApp.create({
      data: { key: toolkit, name: 'Under Mail', nameKey: 'undermail', slugKey: `x${tag}1`, categories: [], groups: [], connect: 'oauth', authSchemes: [], providerOrder: 1 },
    });
    const connection = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Mine', serverUrl: 'https://example.test/_', providerToolkit: toolkit } });
    const emoji = `e${tag}`;
    const longName = '😀'.repeat(40);
    await prisma.providerApp.create({
      data: { key: emoji, name: longName, nameKey: emoji, slugKey: emoji, categories: [], groups: [], connect: 'oauth', authSchemes: [], providerOrder: 2 },
    });
    try {
      // The route does not let a key start with an underscore, so this goes through the connection
      const named = await send(note(saraBrick, 'us1', { area: 'apps', operation: 'app', appConnectionId: connection.id, failure: 'failed' }));
      expect(named.json.note).toMatchObject({ operation: `app:${toolkit}`, title: 'Failed: Under Mail App' });
      // 40 emoji are 80 UTF-16 units: the whole title ("Not allowed: " + name + " App") is cut by characters and never ends on half of one
      const sent = await send(note(saraBrick, 'us2', { area: 'apps', operation: `app:${emoji}`, failure: 'not_allowed' }));
      const title = (sent.json.note as { title: string }).title;
      expect(title.startsWith('Not allowed: 😀')).toBe(true);
      expect(Array.from(title).length).toBeLessThanOrEqual(80);
      expect(title).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    } finally {
      await prisma.appConnection.delete({ where: { id: connection.id } });
      await prisma.providerApp.deleteMany({ where: { key: { in: [toolkit, emoji] } } });
    }
  });

  it('Universe’s own GitHub is named "GitHub App" (it is no catalog entry), never "an App" (permission card, 7 Dec 2026)', async () => {
    const [saraBrick] = await freshPair();
    const github = await prisma.appConnection.create({ data: { ownerId: sara, name: 'GitHub', serverUrl: 'https://api.github.com', source: 'github', catalogKey: '@github' } });
    try {
      const first = note(saraBrick, 'x', { area: 'apps', operation: 'app', appConnectionId: github.id, failure: 'not_allowed' });
      const sent = await send(first);
      expect(sent.json.note).toMatchObject({ operation: 'app:github', title: 'Not allowed: GitHub App' });
      // Sent by the name it is kept under: the same operation and title
      const byName = await send(note(saraBrick, 'x_by_name', { area: 'apps', operation: 'app:github', failure: 'not_allowed' }));
      expect(byName.json.note).toMatchObject({ operation: 'app:github', title: 'Not allowed: GitHub App' });
      // GitHub disconnected, then the same note sent again: the receipt keeps the first title
      await prisma.appConnection.delete({ where: { id: github.id } });
      const again = await send(first);
      expect(again.json.again).toBe(true);
      expect(again.json.note).toMatchObject({ operation: 'app:github', title: 'Not allowed: GitHub App' });
    } finally {
      await prisma.appConnection.deleteMany({ where: { id: github.id } });
    }
  });

  it('sent again after its App was renamed in the catalog and its connection removed, the receipt keeps the first title (CodeRabbit)', async () => {
    const [saraBrick] = await freshPair();
    const key = `ren-${tag}`;
    await prisma.appCatalogEntry.create({ data: { key, name: 'Report Mail', blurb: 'Test', serverUrl: 'https://example.test/mcp' } });
    const connection = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Mine', serverUrl: 'https://example.test/mcp', catalogKey: key } });
    try {
      const first = note(saraBrick, 'renamed', { area: 'apps', operation: 'app', appConnectionId: connection.id, failure: 'failed' });
      expect((await send(first)).json.note).toMatchObject({ operation: `app:${key}`, title: 'Failed: Report Mail App' });
      await prisma.appConnection.delete({ where: { id: connection.id } });
      await prisma.appCatalogEntry.update({ where: { key }, data: { name: 'Other Mail' } });
      const again = await send(first);
      expect(again.json.again).toBe(true);
      expect(again.json.note).toMatchObject({ operation: `app:${key}`, title: 'Failed: Report Mail App' });
    } finally {
      await prisma.appConnection.deleteMany({ where: { id: connection.id } });
      await prisma.appCatalogEntry.delete({ where: { key } });
    }
  });

  it('sent again, a receipt keeps its own first title: App renamed while its connection stays, or a later note retitled the problem (CodeRabbit)', async () => {
    const [saraBrick] = await freshPair();
    const key = `own-${tag}`;
    await prisma.appCatalogEntry.create({ data: { key, name: 'First Mail', blurb: 'Test', serverUrl: 'https://example.test/mcp' } });
    const connection = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Mine', serverUrl: 'https://example.test/mcp', catalogKey: key } });
    try {
      const first = note(saraBrick, 'own_title', { area: 'apps', operation: 'app', appConnectionId: connection.id, failure: 'failed' });
      expect((await send(first)).json.note).toMatchObject({ title: 'Failed: First Mail App' });
      expect((await prisma.brickReportNote.findFirstOrThrow({ where: { botId: saraBrick, ref: first.ref as string } })).title).toBe('Failed: First Mail App');
      // Renamed while the connection stays: the same operation, a new name today, the first receipt unchanged
      await prisma.appCatalogEntry.update({ where: { key }, data: { name: 'Second Mail' } });
      expect((await send(first)).json.note).toMatchObject({ title: 'Failed: First Mail App' });
      // Another note retitles the shared problem, then the connection goes: still the first title, not the problem's newer one
      expect((await send(note(saraBrick, 'own_title_later', { area: 'apps', operation: `app:${key}`, failure: 'failed' }))).json.note).toMatchObject({ title: 'Failed: Second Mail App' });
      await prisma.appConnection.delete({ where: { id: connection.id } });
      const again = await send(first);
      expect(again.json.again).toBe(true);
      expect(again.json.note).toMatchObject({ operation: `app:${key}`, title: 'Failed: First Mail App' });
    } finally {
      await prisma.appConnection.deleteMany({ where: { id: connection.id } });
      await prisma.appCatalogEntry.delete({ where: { key } });
    }
  });

  it('a note kept before titles were stored still answers as before: its problem’s title', async () => {
    const [saraBrick] = await freshPair();
    const key = `old-${tag}`;
    await prisma.appCatalogEntry.create({ data: { key, name: 'Old Mail', blurb: 'Test', serverUrl: 'https://example.test/mcp' } });
    const connection = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Mine', serverUrl: 'https://example.test/mcp', catalogKey: key } });
    try {
      const first = note(saraBrick, 'old_title', { area: 'apps', operation: 'app', appConnectionId: connection.id, failure: 'failed' });
      const sent = await send(first);
      await prisma.brickReportNote.update({ where: { id: sent.json.id as string }, data: { title: null } });
      await prisma.appConnection.delete({ where: { id: connection.id } });
      expect((await send(first)).json.note).toMatchObject({ operation: `app:${key}`, title: 'Failed: Old Mail App' });
    } finally {
      await prisma.appConnection.deleteMany({ where: { id: connection.id } });
      await prisma.appCatalogEntry.delete({ where: { key } });
    }
  });

  it('an App with the longest catalog key (60) is kept with its name, by key or by connection (Sentry)', async () => {
    const [saraBrick] = await freshPair();
    const key = `long-${tag}-`.padEnd(60, 'k');
    expect(key).toHaveLength(60);
    await prisma.appCatalogEntry.create({ data: { key, name: 'Long Mail', blurb: 'Test', serverUrl: 'https://example.test/mcp' } });
    const connection = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Mine', serverUrl: 'https://example.test/mcp', catalogKey: key } });
    try {
      const byKey = await send(note(saraBrick, 'long', { area: 'apps', operation: `app:${key}`, failure: 'failed' }));
      expect(byKey.status).toBe(200);
      expect(byKey.json.note).toMatchObject({ operation: `app:${key}`, title: 'Failed: Long Mail App' });
      const byConnection = await send(note(saraBrick, 'long_connection', { area: 'apps', operation: 'app', appConnectionId: connection.id, failure: 'timed_out' }));
      expect(byConnection.status).toBe(200);
      expect(byConnection.json.note).toMatchObject({ operation: `app:${key}` });
    } finally {
      await prisma.appConnection.deleteMany({ where: { id: connection.id } });
      await prisma.appCatalogEntry.delete({ where: { key } });
    }
  });

  it('sent again with the same reference, it answers the same receipt and keeps nothing new', async () => {
    const body = note(saraBrick, 'resend');
    const first = await send(body);
    const again = await send(body);
    expect(again.json).toMatchObject({ sent: true, id: first.json.id, takeBackKey: first.json.takeBackKey, note: first.json.note, again: true });
    expect(await prisma.brickReportNote.count({ where: { botId: saraBrick, ref: body.ref } })).toBe(1);
    expect((await reportProblem(await problemOf(first.json.id)))?.times).toBe(1);
    // Taken back, it still answers the same receipt, marked taken back, and starts nothing new
    expect(await takeBackReportNote(first.json.id as string, first.json.takeBackKey as string)).toEqual({ takenBack: true });
    const late = await send(body);
    expect(late.json).toMatchObject({ sent: true, id: first.json.id, again: true, takenBack: true });
    expect(await prisma.brickReportNote.count({ where: { botId: saraBrick, ref: body.ref } })).toBe(1);
    // Many at once with one reference still keep one note
    const twin = note(omarBrick, 'resend_twin');
    const all = await Promise.all([send(twin), send(twin), send(twin)]);
    expect(new Set(all.map((one) => one.json.id)).size).toBe(1);
    expect(await prisma.brickReportNote.count({ where: { botId: omarBrick, ref: twin.ref } })).toBe(1);
  });

  it('notes alike (kind, area, what ran, how it failed) join one problem; any other starts its own', async () => {
    const first = await send(note(saraBrick, 'links'));
    const second = await send(note(omarBrick, 'links', { personKey: `person:omar-${tag}`, retried: true }));
    const otherArea = await send(note(omarBrick, 'links', { area: 'chat' }));
    const otherFailure = await send(note(omarBrick, 'links', { failure: 'no_result' }));
    const otherStep = await send(note(omarBrick, 'voice'));
    expect(await problemOf(second.json.id)).toBe(await problemOf(first.json.id));
    for (const other of [otherArea, otherFailure, otherStep]) expect(await problemOf(other.json.id)).not.toBe(await problemOf(first.json.id));
    const detail = await reportProblem(await problemOf(first.json.id));
    expect(detail).toMatchObject({ bricks: 2, people: 2, times: 2, stoppedWork: true, retried: 1, withWords: 0 });
  });

  it('the person adds their own words only by sending them, cleaned the same way the chat showed them', async () => {
    const { json } = await send(note(saraBrick, 'words', { draftWords: 'The share button at www.example.com does nothing' }));
    const id = json.id as string;
    const key = json.takeBackKey as string;
    expect(json.wordsPreview).toBe('The share button at does nothing');
    mockUser.current = null;
    const wrong = await addWords(me('/api/me/brick-reports/words', { id, key: `${key.slice(0, -2)}xx`, words: 'Hello there' }));
    expect(await wrong.json()).toEqual({ added: false, reason: 'not_found' });
    expect(await (await addWords(me('/api/me/brick-reports/words', { id, key, words: 'https://example.com' }))).json()).toEqual({ added: false, reason: 'empty' });
    const added = await addWords(me('/api/me/brick-reports/words', { id, key, words: 'The share button at www.example.com does nothing' }));
    expect(await added.json()).toEqual({ added: true, words: json.wordsPreview });
    expect((await prisma.brickReportNote.findUniqueOrThrow({ where: { id } })).words).toBe(json.wordsPreview);
    const detail = await reportProblem(await problemOf(id));
    expect(detail).toMatchObject({ withWords: 1 });
    expect(detail).not.toHaveProperty('sample');
    const created = (await prisma.brickReportNote.findUniqueOrThrow({ where: { id } })).createdAt;
    const { addReportWords } = await import('@/lib/brick-reports');
    expect(await addReportWords(id, key, 'Later words', new Date(created.getTime() + TAKE_BACK_MS + 1000))).toEqual({ added: false, reason: 'too_late' });
  });

  it('the chat reads what became of a note with its key, on any device', async () => {
    const { json } = await send(note(saraBrick, 'status'));
    const id = json.id as string;
    const key = json.takeBackKey as string;
    mockUser.current = null;
    expect(await (await readStatus(me('/api/me/brick-reports/status', { id, key: `${key.slice(0, -2)}xx` }))).json()).toEqual({ state: 'not_found' });
    expect(await (await readStatus(me('/api/me/brick-reports/status', { id, key }))).json()).toEqual({ state: 'live', words: '', canTakeBack: true, receipt: { reference: expect.stringMatching(/^RC-[A-F0-9]{8}$/), status: 'new', frequency: 'recorded' } });
    await takeBackReportNote(id, key);
    expect(await (await readStatus(me('/api/me/brick-reports/status', { id, key }))).json()).toEqual({ state: 'taken_back', words: '', canTakeBack: false });
    expect(await (await addWords(me('/api/me/brick-reports/words', { id, key, words: 'Too late now' }))).json()).toEqual({ added: false, reason: 'taken_back' });
  });

  it('a note whose receipt never reached its chat is withdrawn after a fixed time, like Take it back; a confirmed one stays', async () => {
    const [brick, other] = await freshPair();
    lostReceipt = true;
    try {
      const lost = await send(note(brick, 'lost_receipt', { draftWords: 'Never shown' }));
      const kept = await send(note(brick, 'lost_receipt_kept'));
      const opened = await send(note(brick, 'lost_receipt_opened'));
      // Only the bot server, with its token, and only for its own Brick's notes
      const wrongToken = await confirmDelivered(request('/api/bricks/reports/delivered', { method: 'POST', body: { botId: brick, ids: [kept.json.id] }, token: 'wrong' }));
      expect(wrongToken.status).toBe(401);
      const confirm = await confirmDelivered(request('/api/bricks/reports/delivered', { method: 'POST', body: { botId: other, ids: [kept.json.id] }, token: SERVICE_TOKEN }));
      expect(await confirm.json()).toEqual({ confirmed: 0 });
      const mine = await confirmDelivered(request('/api/bricks/reports/delivered', { method: 'POST', body: { botId: brick, ids: [kept.json.id] }, token: SERVICE_TOKEN }));
      expect(await mine.json()).toEqual({ confirmed: 1 });
      // A chat that reads its note proves it got the receipt
      mockUser.current = null;
      await readStatus(me('/api/me/brick-reports/status', { id: opened.json.id, key: opened.json.takeBackKey }));
      const lostProblem = await problemOf(lost.json.id);
      // Not yet: it waits a while for the bot server's word
      const created = (await prisma.brickReportNote.findUniqueOrThrow({ where: { id: lost.json.id as string } })).createdAt;
      expect(await withdrawUndelivered(new Date(created.getTime() + RECEIPT_WAIT_MS - 1000))).toBe(0);
      // Then it is withdrawn, emptied like Take it back, and its problem (only it) goes; the confirmed and the opened ones stay
      await withdrawUndelivered(new Date(created.getTime() + RECEIPT_WAIT_MS + 1000));
      const gone = await prisma.brickReportNote.findUniqueOrThrow({ where: { id: lost.json.id as string } });
      expect(gone).toMatchObject({ words: '', context: null, personKey: null, problemId: null });
      expect(gone.takenBackAt).not.toBeNull();
      expect(await prisma.brickReportProblem.count({ where: { id: lostProblem } })).toBe(0);
      for (const live of [kept, opened]) expect((await prisma.brickReportNote.findUniqueOrThrow({ where: { id: live.json.id as string } })).takenBackAt).toBeNull();
      // Sent again with the same reference, it answers "taken back" and keeps nothing new
      expect((await send({ ...note(brick, 'lost_receipt'), ref: (await prisma.brickReportNote.findUniqueOrThrow({ where: { id: lost.json.id as string } })).ref })).json).toMatchObject({ id: lost.json.id, takenBack: true });
    } finally {
      lostReceipt = false;
    }
  });

  it('a receipt confirmed after the lost notes were listed keeps its note (Sentry)', async () => {
    const [brick] = await freshPair();
    lostReceipt = true;
    try {
      const late = await send(note(brick, 'late_receipt'));
      const created = (await prisma.brickReportNote.findUniqueOrThrow({ where: { id: late.json.id as string } })).createdAt;
      // The bot server's word lands just after the withdrawal listed the note as lost, before it empties it
      const list = prisma.brickReportNote.findMany.bind(prisma.brickReportNote);
      const listed = jest.spyOn(prisma.brickReportNote, 'findMany').mockImplementationOnce((async (args: Parameters<typeof list>[0]) => {
        const rows = await list(args);
        await confirmReportReceipts(brick, [late.json.id as string]);
        return rows;
      }) as never);
      try {
        expect(await withdrawUndelivered(new Date(created.getTime() + RECEIPT_WAIT_MS + 1000))).toBe(0);
      } finally {
        listed.mockRestore();
      }
      const row = await prisma.brickReportNote.findUniqueOrThrow({ where: { id: late.json.id as string } });
      expect(row.takenBackAt).toBeNull();
      expect(row.deliveredAt).not.toBeNull();
      expect(row.problemId).not.toBeNull();
    } finally {
      lostReceipt = false;
    }
  });

  it('deleting a person’s account empties the words they sent; their notes stay counted', async () => {
    const [brick] = await freshPair();
    const uuid = `leaver-${tag}`;
    const { json } = await send(note(brick, 'leaver', { personKey: `person:${uuid}` }));
    mockUser.current = null;
    await addWords(me('/api/me/brick-reports/words', { id: json.id, key: json.takeBackKey, words: 'My own words here' }));
    expect((await prisma.brickReportNote.findUniqueOrThrow({ where: { id: json.id as string } })).words).toBe('My own words here');
    expect(await forgetReportWordsOf(uuid)).toBe(1);
    const row = await prisma.brickReportNote.findUniqueOrThrow({ where: { id: json.id as string } });
    expect(row).toMatchObject({ words: '', wordsAt: null, takenBackAt: null });
    expect(await reportProblem(await problemOf(json.id))).toMatchObject({ times: 1, withWords: 0 });
  });

  it('a Brick sends at most so many notes a day, whatever key it runs on', async () => {
    const day = new Date('2030-01-02T10:00:00Z');
    const brick = (await createBrick({ ownerId: sara, name: 'Busy' })).id;
    bricks.add(brick);
    for (let i = 0; i < NOTES_PER_BRICK_PER_DAY; i++) {
      const outcome = await recordReportNote(idea(brick, `weekly_${i}`), day);
      expect(outcome.sent).toBe(true);
      if (outcome.sent) keep(await problemOf(outcome.id));
    }
    expect(await recordReportNote(idea(brick, 'one_more'), day)).toEqual({ sent: false, reason: 'limit' });
    // The next day it can again
    const next = await recordReportNote(idea(brick, 'next_day'), new Date('2030-01-03T10:00:00Z'));
    expect(next.sent).toBe(true);
    if (next.sent) keep(await problemOf(next.id));
  });

  it('refuses a note from a Brick that is not there, a room bot or a deleted Brick', async () => {
    expect((await send(note(randomUUID(), 'gone'))).json).toEqual({ sent: false, reason: 'unknown_brick' });
    const universe = await prisma.universe.create({ data: { slug: `r-${tag}`, name: 'Report test', ownerId: sara } });
    try {
      const world = await prisma.world.create({ data: { universeId: universe.id, slug: 'hq', name: 'HQ' } });
      const room = await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
      const roomBot = await prisma.bot.create({ data: { roomId: room.id, name: 'Room bot', createdById: sara, behaviorConfig: {} } });
      expect((await send(note(roomBot.id, 'room'))).json).toEqual({ sent: false, reason: 'unknown_brick' });
    } finally {
      await prisma.universe.delete({ where: { id: universe.id } });
    }
    const gone = (await createBrick({ ownerId: sara, name: 'Gone' })).id;
    bricks.add(gone);
    await prisma.bot.update({ where: { id: gone }, data: { deletedAt: new Date(), goneAt: new Date(Date.now() + 86_400_000), enabledBeforeDelete: true, enabled: false } });
    expect((await send(note(gone, 'deleted'))).json).toEqual({ sent: false, reason: 'unknown_brick' });
  });

  it('the chat takes a note back with its key within 24 hours; a wrong key or too late does nothing', async () => {
    const { json } = await send(note(saraBrick, 'take_back', { area: 'map' }));
    const id = json.id as string;
    const key = json.takeBackKey as string;
    // Nobody signed in (a guest's chat): the key is the proof
    mockUser.current = null;
    const wrong = await takeBack(request('/api/me/brick-reports/take-back', { method: 'POST', body: { id, key: `${key.slice(0, -2)}xx` } }));
    expect(await wrong.json()).toEqual({ takenBack: false, reason: 'not_found' });
    const created = (await prisma.brickReportNote.findUniqueOrThrow({ where: { id } })).createdAt;
    expect(await takeBackReportNote(id, key, new Date(created.getTime() + TAKE_BACK_MS + 1000))).toEqual({ takenBack: false, reason: 'too_late' });
    const right = await takeBack(request('/api/me/brick-reports/take-back', { method: 'POST', body: { id, key } }));
    expect(await right.json()).toEqual({ takenBack: true });
    expect(await takeBackReportNote(id, key)).toEqual({ takenBack: true });
    // Its words, context and person go at once; the row stays, empty, for the day's count. A problem it alone made goes with it
    const emptied = await prisma.brickReportNote.findUniqueOrThrow({ where: { id } });
    expect(emptied).toMatchObject({ words: '', wordsAt: null, context: null, personKey: null, problemId: null });
    expect(emptied.takenBackAt).not.toBeNull();
    expect(await prisma.brickReportProblem.count({ where: { operation: `take_back_${tag}` } })).toBe(0);
  });

  it('two Bricks whose checks repeated an alert are one problem, "Repeated an alert" in "Checks and goals", with no words (mock "tell once", frame 6)', async () => {
    const [saraBrick, omarBrick] = await freshPair();
    const first = await send(note(saraBrick, 'none', { area: 'tasks', failure: 'repeated', effect: 'slowed' }));
    expect(first.status).toBe(200);
    expect(first.json.note).toMatchObject({ kind: 'problem', area: 'tasks', failure: 'repeated', title: 'Repeated an alert' });
    const second = await send(note(omarBrick, 'none', { area: 'tasks', failure: 'repeated', effect: 'slowed', personKey: `person:omar-${tag}` }));
    const problemId = await problemOf(first.json.id);
    expect(await problemOf(second.json.id)).toBe(problemId);
    expect(await reportProblem(problemId)).toMatchObject({ title: 'Repeated an alert', area: 'tasks', bricks: 2 });
  });

  it('a problem a taken-back note started reads as the notes left', async () => {
    const [saraBrick, omarBrick] = await freshPair();
    const opener = await send(note(saraBrick, 'share', { kind: 'cant_do', failure: 'missing_ability' }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const later = await send(note(omarBrick, 'share', { kind: 'cant_do', failure: 'missing_ability', personKey: `person:omar-${tag}` }));
    const problemId = await problemOf(opener.json.id);
    expect(await problemOf(later.json.id)).toBe(problemId);
    expect(await takeBackReportNote(opener.json.id as string, opener.json.takeBackKey as string)).toEqual({ takenBack: true });
    const left = await prisma.brickReportProblem.findUniqueOrThrow({ where: { id: problemId } });
    expect(left.lastSeenAt.getTime()).toBe((await prisma.brickReportNote.findUniqueOrThrow({ where: { id: later.json.id as string } })).createdAt.getTime());
    expect(await reportProblem(problemId)).toMatchObject({ title: 'Can’t do it yet: Pages', operation: 'other', times: 1, bricks: 1 });
  });

  it('deleting the Brick keeps its notes counted, product-only, with no link to the Brick', async () => {
    const brick = (await createBrick({ ownerId: sara, name: 'Leaving' })).id;
    const { json } = await send(note(brick, 'leaving'));
    const problemId = await problemOf(json.id);
    await prisma.bot.delete({ where: { id: brick } });
    const row = await prisma.brickReportNote.findUniqueOrThrow({ where: { id: json.id as string } });
    expect(row.botId).toBeNull();
    expect(await reportProblem(problemId)).toMatchObject({ times: 1 });
  });

  it('one person cannot push a problem to High alone: Bricks of one owner count once, and so do the guests at one owner’s Bricks', async () => {
    const own: string[] = [];
    for (const name of ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine']) own.push((await createBrick({ ownerId: sara, name })).id);
    own.forEach((id) => bricks.add(id));
    for (const [i, id] of own.entries()) await send(note(id, 'voice_drop', { area: 'voice', personKey: `guest:g${i}-${tag}` }));
    const problemId = await problemOf((await prisma.brickReportNote.findFirstOrThrow({ where: { botId: own[0] }, select: { id: true } })).id);
    expect(await reportProblem(problemId)).toMatchObject({ bricks: 9, people: 1, times: 9, stoppedPeople: 1, level: 'medium', why: 'stopped' });
    // Guests at a second and a third owner's Bricks are two more people: three, so High
    const [, omarsFirst] = await freshPair();
    const third = (await createBrick({ ownerId: boss, name: 'Third' })).id;
    bricks.add(third);
    await send(note(omarsFirst, 'voice_drop', { area: 'voice', personKey: `guest:h-${tag}` }));
    await send(note(third, 'voice_drop', { area: 'voice', personKey: `guest:i-${tag}` }));
    expect(await reportProblem(problemId)).toMatchObject({ people: 3, stoppedPeople: 3, level: 'high', why: 'three' });
  });

  it('the list is for super admins, carries each problem’s level, and never says who sent a note', async () => {
    const [saraBrick, omarBrick] = await freshPair();
    const big = await send(note(saraBrick, 'sign_out', { area: 'apps', draftWords: 'Tools vanish' }));
    await send(note(omarBrick, 'sign_out', { area: 'apps', personKey: `person:omar-${tag}` }));
    const small = await send(note(saraBrick, 'weekly', { kind: 'idea', area: 'apps', effect: 'idea', failure: 'idea' }));
    mockUser.current = { id: sara, email: `sara-${tag}@example.test` };
    expect((await inboxGet(request('/api/admin/brick-reports'))).status).toBe(403);
    mockUser.current = { id: boss, email: 'boss@example.test' };
    const response = await inboxGet(request('/api/admin/brick-reports'));
    expect(response.status).toBe(200);
    const body = await response.json();
    const text = JSON.stringify(body);
    for (const secret of [saraBrick, omarBrick, sara, omar, 'personKey', 'botId', 'takeBack']) expect(text).not.toContain(secret);
    const bigProblem = await problemOf(big.json.id);
    const smallProblem = await problemOf(small.json.id);
    const rows = body.problems as Array<{ id: string; level: string | null; tab: string }>;
    expect(rows.find((row) => row.id === bigProblem)).toMatchObject({ level: 'medium', tab: 'new' });
    expect(rows.find((row) => row.id === smallProblem)).toMatchObject({ level: null, tab: 'new' });

    const detail = await problemGet(request(`/api/admin/brick-reports/${bigProblem}`), params({ id: bigProblem }));
    const shown = await detail.json();
    expect(shown).toMatchObject({ bricks: 2, people: 2, times: 2, level: 'medium', stoppedReports: 2 });
    // Draft words were never sent, so nothing to show
    expect(shown).toMatchObject({ withWords: 0 });
    expect(shown).not.toHaveProperty('sample');
    for (const secret of [saraBrick, omarBrick, 'personKey', 'botId']) expect(JSON.stringify(shown)).not.toContain(secret);
  });

  it('back to Fixed once every note from after the fix is taken back, in either order; a move by hand stands', async () => {
    const [saraBrick, omarBrick] = await freshPair();
    const first = await send(note(saraBrick, 'order', { area: 'memory' }));
    const problemId = await problemOf(first.json.id);
    for (const takeOpenerFirst of [true, false]) {
      await setReportState(problemId, 'working', new Date(), { issue: 'https://github.com/BAWES-Universe/workadventure-universe/issues/99999999' });
      await markFixed(problemId, 'v1.44.3');
      await prisma.brickReportProblem.update({ where: { id: problemId }, data: { liveAt: new Date() } });
      const opener = await send(note(saraBrick, 'order', { area: 'memory' }));
      await new Promise((resolve) => setTimeout(resolve, 5));
      const later = await send(note(omarBrick, 'order', { area: 'memory', personKey: `person:omar-${tag}` }));
      expect(await reportProblem(problemId)).toMatchObject({ state: 'new', cameBack: true });
      // The fix that did not hold is no longer confirmed as running
      expect((await prisma.brickReportProblem.findUniqueOrThrow({ where: { id: problemId } })).liveAt).toBeNull();
      const [one, two] = takeOpenerFirst ? [opener, later] : [later, opener];
      await takeBackReportNote(one.json.id as string, one.json.takeBackKey as string);
      expect(await reportProblem(problemId)).toMatchObject({ state: 'new' });
      await takeBackReportNote(two.json.id as string, two.json.takeBackKey as string);
      expect(await reportProblem(problemId)).toMatchObject({ state: 'fixed', cameBack: false });
    }
    // Back to New by hand: a person's call, and taking notes back leaves it
    const opener = await send(note(saraBrick, 'order', { area: 'memory' }));
    await setReportState(problemId, 'new');
    await takeBackReportNote(opener.json.id as string, opener.json.takeBackKey as string);
    expect(await reportProblem(problemId)).toMatchObject({ state: 'new' });
  });

  it('a note whose clock read came before the reopening but joined after it still holds the problem open; a move by hand at the same moment stands (CodeRabbit)', async () => {
    const [saraBrick, omarBrick] = await freshPair();
    const base = new Date();
    const at = (ms: number) => new Date(base.getTime() + ms);
    const first = await recordReportNote(idea(saraBrick, 'clock'), at(0));
    if (!first.sent) throw new Error('not sent');
    const problemId = await problemOf(first.id);
    await confirmReportReceipts(saraBrick, [first.id]);
    await setReportState(problemId, 'working', at(0), { issue: 'https://github.com/BAWES-Universe/workadventure-universe/issues/99999999' });
    await markFixed(problemId, 'v1.44.3', at(1000));
    // The fix is out: only then does a later report undo it
    await prisma.brickReportProblem.update({ where: { id: problemId }, data: { liveAt: at(1000) } });
    // The opener takes the lock first; the other read its clock earlier but joins after it
    const opener = await recordReportNote(idea(saraBrick, 'clock'), at(3000));
    const joined = await recordReportNote(idea(omarBrick, 'clock'), at(2000));
    if (!opener.sent || !joined.sent) throw new Error('not sent');
    await confirmReportReceipts(saraBrick, [opener.id]);
    await confirmReportReceipts(omarBrick, [joined.id]);
    expect(await reportProblem(problemId)).toMatchObject({ state: 'new', cameBack: true });
    await takeBackReportNote(opener.id, opener.takeBackKey, at(4000));
    expect(await reportProblem(problemId)).toMatchObject({ state: 'new', cameBack: true });
    await takeBackReportNote(joined.id, joined.takeBackKey, at(5000));
    expect(await reportProblem(problemId)).toMatchObject({ state: 'fixed', cameBack: false });
    // Back to New by hand at the very moment a note reopened it: still the person's call
    const again = await recordReportNote(idea(saraBrick, 'clock'), at(6000));
    if (!again.sent) throw new Error('not sent');
    await confirmReportReceipts(saraBrick, [again.id]);
    await setReportState(problemId, 'new', at(6000));
    await takeBackReportNote(again.id, again.takeBackKey, at(7000));
    expect(await reportProblem(problemId)).toMatchObject({ state: 'new' });
  });

  it('claims one event per accepted report, a coarse case for another Brick, and one verified live notice per owner', async () => {
    const [brick] = await freshPair();
    const call = async (body: object) => (await work(request('/api/bricks/reports/work', { method: 'POST', token: SERVICE_TOKEN, body }))).json();
    const symptom = { tool: 'use_computer', code: 'stale_job', effect: 'stopped' };
    const payload = note(brick, 'test', { personKey: 'person:sara-' + tag, area: 'computer', operation: symptom.tool, code: symptom.code, context: { gameVersion: 'v1.44.3' } });
    expect((await work(request('/api/bricks/reports/work', { method: 'POST', body: { action: 'claim' } }))).status).toBe(401);
    expect((await send({ ...payload, code: 'private' })).status).toBe(400);
    expect((await send({ ...payload, operation: 'open_file' })).status).toBe(400);
    const claim = { action: 'claim' };
    lostReceipt = true;
    const withdrawn = await send({ ...payload, personKey: 'guest:fixture', ref: ref() });
    expect((await prisma.brickReportNote.findUniqueOrThrow({ where: { id: withdrawn.json.id as string } })).ownerHash).toBeNull();
    const first = await send(payload);
    lostReceipt = false;
    expect(await call(claim)).toEqual({ diagnostic: null, notice: null });
    await takeBackReportNote(withdrawn.json.id as string, withdrawn.json.takeBackKey as string);
    expect(await confirmReportReceipts(brick, [withdrawn.json.id as string])).toBe(0);
    await Promise.all([
      readStatus(me('/api/me/brick-reports/status', { id: first.json.id, key: first.json.takeBackKey })),
      confirmReportReceipts(brick, [first.json.id as string]),
      addWords(me('/api/me/brick-reports/words', { id: first.json.id, key: first.json.takeBackKey, words: 'private' })),
    ]);
    await send(payload);
    const problem = await problemOf(first.json.id);
    const claims = (await Promise.all([call(claim), call(claim)])).filter((r) => r.diagnostic);
    expect(claims).toHaveLength(1);
    const { diagnostic } = claims[0];
    expect(diagnostic).toEqual({ key: expect.stringMatching(/^[a-f0-9]{32}$/), kind: 'problem', area: 'computer', tool: symptom.tool, code: symptom.code, failure: 'failed', retried: false, release: 'v1.44.3' });
    expect(await reportProblem(problem)).toMatchObject({ times: 1, events: 0 });
    await prisma.brickReportNote.update({ where: { id: first.json.id as string }, data: { eventLease: new Date(0) } });
    expect((await call(claim)).diagnostic).toEqual(diagnostic);
    await call({ action: 'event', key: diagnostic.key });
    await call({ action: 'event', key: diagnostic.key });
    const again = await send({ ...payload, ref: ref() });
    expect((await call(claim)).diagnostic.key).not.toBe(diagnostic.key);
    expect(await reportProblem(problem)).toMatchObject({ times: 2, events: 1 });
    expect(await call({ action: 'case', ...symptom })).toEqual({ found: { ...symptom, status: 'new', cameBack: false, frequency: 'recurring' } });
    expect(await call({ action: 'case', ...symptom, code: 'start_failed' })).toEqual({ found: null });
    await prisma.user.update({ where: { id: sara }, data: { matrixChatId: '@fixture:example.invalid' } });
    expect(await setReportState(problem, 'fixed')).toBe(false);
    await setReportState(problem, 'working', new Date(), { issue: 'https://github.com/BAWES-Universe/workadventure-universe/issues/99999999' });
    await markFixed(problem, 'v1.44.4');
    lostReceipt = true;
    const pending = await send({ ...payload, ref: ref() });
    lostReceipt = false;
    expect(await reportProblem(problem)).toMatchObject({ state: 'fixed', times: 2, cameBack: false });
    await takeBackReportNote(pending.json.id as string, pending.json.takeBackKey as string);
    // A release named without its v is not a live release
    expect((await call({ ...claim, release: '1.44.5' })).notice).toBeNull();
    expect((await call({ ...claim, release: 'v1.44.3' })).notice).toBeNull();
    // Production jumped over the fix's own release: a later one has the fix, so the notices go
    const live = { ...claim, release: 'v1.44.5' };
    // Not within the hour after it was marked fixed, so a mistake can be opened again before anybody is told
    expect((await call(live)).notice).toBeNull();
    await anHourOn(problem);
    const notices = (await Promise.all([call(live), call(live)])).filter((r) => r.notice);
    expect(notices).toHaveLength(1);
    expect(notices[0].notice).toMatchObject({ botId: brick, release: 'v1.44.4', idea: false });
    // The problem's name, from our own fixed words, in both languages; no reader's language is known yet
    expect(notices[0].notice.title).toEqual({ en: 'Computer returned an earlier job', ar: 'أعاد الكمبيوتر مهمة سابقة' });
    expect(notices[0].notice).not.toHaveProperty('lang');
    expect(notices[0].notice).not.toHaveProperty('problemId');
    const key = notices[0].notice.key;
    expect(await reportProblem(problem)).toMatchObject({ live: true });
    // The rollout is reversed: the release that runs is older again, or says nothing. The claim is for the release that asks, so the notice
    // (its lease lapsed, nothing sent) is not offered, and the fix is not marked live any more
    await prisma.brickReportNotice.update({ where: { key }, data: { lease: new Date(0) } });
    expect((await call({ ...claim })).notice).toBeNull();
    expect(await reportProblem(problem)).toMatchObject({ live: true });
    // Old and new bot servers side by side: the older one's poll leaves it live
    expect((await call({ ...claim, release: 'v1.44.3' })).notice).toBeNull();
    expect(await reportProblem(problem)).toMatchObject({ live: true });
    // No server that has it has polled for a while: the rollout was reversed
    await prisma.brickReportProblem.update({ where: { id: problem }, data: { liveAt: new Date(Date.now() - LIVE_HOLD_MS - 1000) } });
    expect((await call({ ...claim, release: 'v1.44.3' })).notice).toBeNull();
    expect(await reportProblem(problem)).toMatchObject({ live: false });
    // Running again the release that has it: offered again, with the same key
    // An idea that was built says so (the bot server picks its words from this)
    await prisma.brickReportProblem.update({ where: { id: problem }, data: { kind: 'idea' } });
    // The owner read the report in Arabic: the notice says so. What the note already held stays
    await readStatus(request('/api/me/brick-reports/status', { method: 'POST', language: 'ar-SA,ar;q=0.9', body: { id: first.json.id, key: first.json.takeBackKey } }));
    expect((await prisma.brickReportNote.findUniqueOrThrow({ where: { id: first.json.id as string } })).context).toEqual({ gameVersion: 'v1.44.3', lang: 'ar' });
    const told = (await call(live)).notice;
    expect(told).toMatchObject({ key, botId: brick, release: 'v1.44.4', idea: true, lang: 'ar' });
    expect(told).not.toHaveProperty('title');
    await prisma.brickReportProblem.update({ where: { id: problem }, data: { kind: 'problem' } });
    expect(await reportProblem(problem)).toMatchObject({ live: true });
    await call({ action: 'notice', key });
    expect((await call(live)).notice).toBeNull();
    await takeBackReportNote(first.json.id as string, first.json.takeBackKey as string);
    await takeBackReportNote(again.json.id as string, again.json.takeBackKey as string);
    expect(await call({ action: 'case', ...symptom })).toEqual({ found: null });
    await prisma.brickReportNotice.delete({ where: { key } });
  });

  it('offers a report never offered before one a bot server gave up on, however much older that one is', async () => {
    const [brick] = await freshPair();
    const call = async () => (await (await work(request('/api/bricks/reports/work', { method: 'POST', token: SERVICE_TOKEN, body: { action: 'claim' } }))).json()).diagnostic;
    const payload = () => note(brick, 'test', { personKey: 'person:sara-' + tag, area: 'computer', operation: 'use_computer', code: 'stale_job' });
    const older = await send(payload());
    await confirmReportReceipts(brick, [older.json.id as string]);
    const given = await call();
    await prisma.brickReportNote.update({ where: { id: older.json.id as string }, data: { eventLease: new Date(0) } });
    const newer = await send(payload());
    await confirmReportReceipts(brick, [newer.json.id as string]);
    expect((await call()).key).not.toBe(given.key);
    expect((await call()).key).toBe(given.key);
  });

  it('moves an earlier report between tabs as it always did, and a note on a fixed problem brings it back to New', async () => {
    const [saraBrick, omarBrick] = await freshPair();
    const first = await send(note(saraBrick, 'memory', { area: 'memory' }));
    const problemId = await problemOf(first.json.id);
    mockUser.current = { id: sara, email: `sara-${tag}@example.test` };
    expect((await problemPatch(request(`/api/admin/brick-reports/${problemId}`, { method: 'PATCH', body: { state: 'fixed' } }), params({ id: problemId }))).status).toBe(403);
    mockUser.current = { id: boss, email: 'boss@example.test' };
    const patch = (body: object) => problemPatch(request('/api/admin/brick-reports/' + problemId, { method: 'PATCH', body }), params({ id: problemId }));
    // A report from before the cases (it has no code) needs no issue and no release, and New goes straight to Fixed, as it always has
    const fix = async () => patch({ state: 'fixed' });
    const moved = await fix();
    expect(moved.status).toBe(200);
    expect(await listed('closed', problemId)).toBe(true);
    await send(note(omarBrick, 'memory', { area: 'memory' }));
    const back = await reportProblem(problemId);
    expect(back).toMatchObject({ state: 'new', cameBack: true });
    expect(back).toMatchObject({ sinceClosed: { reports: 1, peopleSince: 1 } });
    // Taking back the note that brought it back puts it back to Fixed; with a later note still there, it stays open
    const fixedAgain = await fix();
    expect(fixedAgain.status).toBe(200);
    const reopen = await send(note(saraBrick, 'memory', { area: 'memory' }));
    expect(await reportProblem(problemId)).toMatchObject({ state: 'new', cameBack: true });
    expect(await takeBackReportNote(reopen.json.id as string, reopen.json.takeBackKey as string)).toEqual({ takenBack: true });
    expect(await reportProblem(problemId)).toMatchObject({ state: 'fixed', cameBack: false });
    expect(await listed('new', problemId)).toBe(false);
    await fix();
    const opener = await send(note(saraBrick, 'memory', { area: 'memory' }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await send(note(omarBrick, 'memory', { area: 'memory', personKey: `person:omar-${tag}` }));
    await takeBackReportNote(opener.json.id as string, opener.json.takeBackKey as string);
    expect(await reportProblem(problemId)).toMatchObject({ state: 'new', cameBack: true });
    // Moved by hand after it came back: taking the note back leaves the person's call as it is
    await fix();
    const third = await send(note(saraBrick, 'memory', { area: 'memory' }));
    await patch({ state: 'working' });
    await takeBackReportNote(third.json.id as string, third.json.takeBackKey as string);
    expect(await reportProblem(problemId)).toMatchObject({ state: 'working' });

    const missing = await problemPatch(request(`/api/admin/brick-reports/${randomUUID()}`, { method: 'PATCH', body: { state: 'new' } }), params({ id: randomUUID() }));
    expect(missing.status).toBe(404);
  });

  it('keeps the moves of an earlier report: Working on goes to Fixed with no issue, New goes straight to Fixed, a release is optional but never a bad one', async () => {
    const [brick] = await freshPair();
    const first = await send(note(brick, 'memory', { area: 'memory' }));
    const problemId = await problemOf(first.json.id);
    mockUser.current = { id: boss, email: 'boss@example.test' };
    const patch = (body: object) => problemPatch(request('/api/admin/brick-reports/' + problemId, { method: 'PATCH', body }), params({ id: problemId }));
    expect((await patch({ state: 'working' })).status).toBe(200);
    expect(await reportProblem(problemId)).toMatchObject({ state: 'working', issue: null });
    expect((await patch({ state: 'fixed' })).status).toBe(200);
    expect(await reportProblem(problemId)).toMatchObject({ state: 'fixed', release: null });
    expect((await patch({ state: 'new' })).status).toBe(200);
    expect((await patch({ state: 'fixed', release: 'v1.44.3' })).status).toBe(200);
    expect(await reportProblem(problemId)).toMatchObject({ state: 'fixed', release: 'v1.44.3' });
    expect((await patch({ state: 'fixed', release: 'soon' })).status).toBe(400);
    // An issue link sent for an earlier report is never kept: only an issue Orbit verified against a case of this change is
    expect((await patch({ state: 'new' })).status).toBe(200);
    expect((await patch({ state: 'working', issue: 'javascript:alert(1)' })).status).toBe(200);
    expect(await reportProblem(problemId)).toMatchObject({ state: 'working', issue: null });
  });

  it('holds a case of this change to its steps: a verified issue first, then the fixed release', async () => {
    const [brick] = await freshPair();
    const sent = await send(note(brick, 'test', { personKey: 'person:sara-' + tag, area: 'computer', operation: 'use_computer', code: 'stale_job' }));
    const problemId = await problemOf(sent.json.id);
    mockUser.current = { id: boss, email: 'boss@example.test' };
    const issue = 'https://github.com/BAWES-Universe/workadventure-universe/issues/99999999';
    const patch = (body: object) => problemPatch(request('/api/admin/brick-reports/' + problemId, { method: 'PATCH', body }), params({ id: problemId }));
    const { title, body } = issuePreview((await reportProblem(problemId))!);
    const api = jest.mocked(gitHubRequest).mockResolvedValue({ ok: true, status: 200, location: null, data: { html_url: issue, title, body, state: 'open' } });
    expect((await patch({ state: 'working' })).status).toBe(409);
    expect((await patch({ state: 'working', issue: 'https://example.invalid/1' })).status).toBe(409);
    expect(api).not.toHaveBeenCalled();
    expect((await patch({ state: 'fixed' })).status).toBe(409);
    api.mockResolvedValueOnce({ ok: true, status: 200, location: null, data: { html_url: issue, title, body, state: 'open', pull_request: {} } });
    expect((await patch({ state: 'working', issue })).status).toBe(409);
    expect((await patch({ state: 'working', issue })).status).toBe(200);
    expect((await patch({ state: 'fixed' })).status).toBe(409);
    // It carries the working state the operator read: none, or another one (a second operator moved it back and linked another issue), is refused
    const reviewed = (await reportProblem(problemId))!.stateAt;
    expect((await patch({ state: 'fixed', release: 'v1.44.3' })).status).toBe(409);
    expect((await patch({ state: 'fixed', release: 'v1.44.3', since: '2026-01-01T00:00:00.000Z' })).status).toBe(409);
    expect((await patch({ state: 'fixed', release: 'v1.44.3', since: reviewed })).status).toBe(200);
    expect(await reportProblem(problemId)).toMatchObject({ state: 'fixed', release: 'v1.44.3' });
    api.mockReset();
  });

  it('Mark fixed applies to the working state that was read: after another operator moved it back and linked another issue, the first one\'s move is refused even when the route read the new state', async () => {
    const [brick] = await freshPair();
    const sent = await send(note(brick, 'test', { personKey: 'person:sara-' + tag, area: 'computer', operation: 'use_computer', code: 'start_failed' }));
    const problemId = await problemOf(sent.json.id);
    const issue = (n: number) => `https://github.com/BAWES-Universe/workadventure-universe/issues/9999999${n}`;
    await setReportState(problemId, 'working', new Date(), { issue: issue(1) });
    const first = (await prisma.brickReportProblem.findUniqueOrThrow({ where: { id: problemId }, select: { stateAt: true } })).stateAt;
    await setReportState(problemId, 'new', new Date(Date.now() + 5));
    await setReportState(problemId, 'working', new Date(Date.now() + 10), { issue: issue(2) });
    expect(await setReportState(problemId, 'fixed', new Date(Date.now() + 20), { release: 'v1.44.3', since: first ?? undefined })).toBe(false);
    expect(await setReportState(problemId, 'fixed', new Date(Date.now() + 20), { release: 'v1.44.3' })).toBe(false);
    expect(await reportProblem(problemId)).toMatchObject({ state: 'working', issue: issue(2) });
    expect(await markFixed(problemId, 'v1.44.3', new Date(Date.now() + 30))).toBe(true);
  });

  it('the database refuses a coded case moved to Fixed by state alone, as an older Orbit would write it', async () => {
    const [brick] = await freshPair();
    const sent = await send(note(brick, 'test', { personKey: 'person:sara-' + tag, area: 'computer', operation: 'use_computer', code: 'start_expired' }));
    const problemId = await problemOf(sent.json.id);
    await expect(prisma.brickReportProblem.update({ where: { id: problemId }, data: { state: 'fixed' } })).rejects.toThrow();
    await expect(prisma.brickReportProblem.update({ where: { id: problemId }, data: { state: 'working' } })).rejects.toThrow();
    await expect(prisma.$executeRaw`UPDATE brick_report_problems SET state = 'fixed', issue = 'x' WHERE id = ${problemId}`).rejects.toThrow();
    expect(await reportProblem(problemId)).toMatchObject({ state: 'new' });
    // An earlier case (no code) keeps moving by state alone
    const earlier = await send(note(brick, 'earlier'));
    const earlierId = await problemOf(earlier.json.id);
    await prisma.brickReportProblem.update({ where: { id: earlierId }, data: { state: 'fixed' } });
    expect(await reportProblem(earlierId)).toMatchObject({ state: 'fixed' });
  });

  it('a note an older Orbit confirmed after the fix brings the fixed problem back at once; one delivered before the fix does not', async () => {
    const [brick] = await freshPair();
    const sent = await send(note(brick, 'test', { personKey: 'person:sara-' + tag, area: 'computer', operation: 'use_computer', code: 'stale_job' }));
    const problemId = await problemOf(sent.json.id);
    await setReportState(problemId, 'working', new Date(), { issue: 'https://github.com/BAWES-Universe/workadventure-universe/issues/99999999' });
    await markFixed(problemId, 'v1.44.4');
    // Read after the fix: the note was delivered before it, so nothing comes back
    expect((await reportNoteStatus(sent.json.id as string, sent.json.takeBackKey as string)).state).toBe('live');
    expect(await reportProblem(problemId)).toMatchObject({ state: 'fixed', cameBack: false });
    // An older Orbit moves it back to New by hand and would mark it Fixed again: the old release is not evidence a second time
    await prisma.brickReportProblem.update({ where: { id: problemId }, data: { state: 'new' } });
    await expect(prisma.brickReportProblem.update({ where: { id: problemId }, data: { state: 'fixed' } })).rejects.toThrow(/only after Working on/);
    await prisma.brickReportProblem.update({ where: { id: problemId }, data: { state: 'working' } });
    expect(await markFixed(problemId, 'v1.44.4')).toBe(true);
    await prisma.brickReportProblem.update({ where: { id: problemId }, data: { liveAt: new Date() } });
    // An older Orbit finds a case without its code: its report never joins this one
    await expect(prisma.$executeRaw`
      INSERT INTO brick_report_notes (id, problem_id, kind, area, operation, failure, title, take_back_hash, take_back_sealed)
      SELECT md5(id), problem_id, kind, area, operation, failure, title, md5(take_back_hash), take_back_sealed FROM brick_report_notes WHERE id = ${sent.json.id as string}`).rejects.toThrow(/cannot join a coded case/);
    // The new note arrives (this Orbit keeps it) and the older Orbit confirms its receipt: it stamps the delivery and nothing else
    lostReceipt = true;
    const late = await send(note(brick, 'test', { personKey: 'person:sara-' + tag, area: 'computer', operation: 'use_computer', code: 'stale_job' }));
    lostReceipt = false;
    await prisma.brickReportNote.update({ where: { id: late.json.id as string }, data: { deliveredAt: new Date(Date.now() + 5) } });
    expect(await reportProblem(problemId)).toMatchObject({ state: 'new', cameBack: true });
    expect((await prisma.brickReportProblem.findUniqueOrThrow({ where: { id: problemId } })).liveAt).toBeNull();
    // A second one confirmed the same way holds the case open too
    lostReceipt = true;
    const also = await send(note(brick, 'test', { personKey: 'person:sara-' + tag, area: 'computer', operation: 'use_computer', code: 'stale_job' }));
    lostReceipt = false;
    await prisma.brickReportNote.update({ where: { id: also.json.id as string }, data: { deliveredAt: new Date() } });
    // The old fix is no evidence for this return: neither Fixed by state alone, nor through Working on
    await expect(prisma.brickReportProblem.update({ where: { id: problemId }, data: { state: 'fixed' } })).rejects.toThrow(/only after Working on/);
    await expect(prisma.$transaction(async (tx) => {
      await tx.brickReportProblem.update({ where: { id: problemId }, data: { state: 'working' } });
      await tx.brickReportProblem.update({ where: { id: problemId }, data: { state: 'fixed' } });
    })).rejects.toThrow();
    await takeBackReportNote(also.json.id as string, also.json.takeBackKey as string);
    expect(await reportProblem(problemId)).toMatchObject({ state: 'new', cameBack: true });
    // Taking that note back puts it back to Fixed, as for any note that reopened it
    await takeBackReportNote(late.json.id as string, late.json.takeBackKey as string);
    expect(await reportProblem(problemId)).toMatchObject({ state: 'fixed', cameBack: false });
  });

  it('keeps a case open when an older Orbit confirms a report while the one that reopened it is being taken back', async () => {
    const [brick] = await freshPair();
    const payload = () => note(brick, 'crossed');
    const first = await send(payload());
    const problemId = await problemOf(first.json.id);
    expect(await setReportState(problemId, 'fixed')).toBe(true);
    const back = await send(payload());
    expect(await reportProblem(problemId)).toMatchObject({ state: 'new', cameBack: true });
    lostReceipt = true;
    const pending = await send(payload());
    lostReceipt = false;
    let taking: Promise<unknown> | undefined;
    await prisma.$transaction(async (tx) => {
      // The older Orbit stamps the delivery and takes no lock of its own: the database marks the note under the case's row
      await tx.brickReportNote.update({ where: { id: pending.json.id as string }, data: { deliveredAt: new Date() } });
      taking = takeBackReportNote(back.json.id as string, back.json.takeBackKey as string);
      await new Promise((done) => setTimeout(done, 500));
    });
    await taking;
    expect(await reportProblem(problemId)).toMatchObject({ state: 'new', cameBack: true });
  });

  it('finds a case stored under an operation nobody listed when asked for "other", and marks a fix live however many fixes wait for releases not running yet', async () => {
    const [brick] = await freshPair();
    const call = async (body: object) => (await work(request('/api/bricks/reports/work', { method: 'POST', token: SERVICE_TOKEN, body }))).json();
    const odd = await send(note(brick, 'test', { personKey: 'person:sara-' + tag, area: 'other', operation: 'run_command', code: 'other_failed' }));
    keep(await problemOf(odd.json.id));
    expect(await call({ action: 'case', tool: 'other', code: 'other_failed', effect: 'stopped' })).toMatchObject({ found: { tool: 'other', code: 'other_failed', effect: 'stopped' } });
    expect(await call({ action: 'case', tool: 'use_computer', code: 'other_failed', effect: 'stopped' })).toEqual({ found: null });
    // 501 fixes for a release that is not running yet sort before the one that is
    const ids = Array.from({ length: 501 }, (_, i) => `aaa-${tag}-${String(i).padStart(4, '0')}`);
    const data = ids.map((id, i) => ({ id, kind: 'problem', area: 'other', operation: `page_${tag}_${i}`, failure: 'failed', title: 'x', state: 'fixed', release: 'v9.9.9' }));
    data.push({ id: `zzz-${tag}`, kind: 'problem', area: 'other', operation: `page_${tag}_ok`, failure: 'failed', title: 'x', state: 'fixed', release: 'v1.44.4' });
    await prisma.brickReportProblem.createMany({ data });
    try {
      await call({ action: 'claim', release: 'v1.44.5' });
      expect((await prisma.brickReportProblem.findUniqueOrThrow({ where: { id: `zzz-${tag}` } })).liveAt).not.toBeNull();
      expect(await prisma.brickReportProblem.count({ where: { id: { in: ids }, liveAt: { not: null } } })).toBe(0);
    } finally {
      await prisma.brickReportProblem.deleteMany({ where: { id: { in: [...ids, `zzz-${tag}`] } } });
    }
  });

  it('Not a problem closes a report from New or Working on: it is listed under Fixed, later notes are only counted, Back to New undoes it', async () => {
    const [saraBrick, omarBrick] = await freshPair();
    mockUser.current = { id: boss, email: 'boss@example.test' };
    for (const over of [{ area: 'computer', operation: 'use_computer', code: 'start_unknown' }, {}]) {
      const first = await send(note(saraBrick, 'meant', over));
      const problemId = await problemOf(first.json.id);
      const patch = (body: object) => problemPatch(request('/api/admin/brick-reports/' + problemId, { method: 'PATCH', body }), params({ id: problemId }));
      expect((await patch({ state: 'not_a_problem', issue: 'https://github.com/x' })).status).toBe(400);
      expect((await patch({ state: 'not_a_problem' })).status).toBe(200);
      await send(note(omarBrick, 'meant', over));
      expect(await reportProblem(problemId)).toMatchObject({ state: 'not_a_problem', cameBack: false, times: 2 });
      expect(await listed('closed', problemId)).toBe(true);
      expect(await listed('new', problemId)).toBe(false);
      // Already closed: not a move
      expect((await patch({ state: 'not_a_problem' })).status).toBe(409);
      expect((await patch({ state: 'new' })).status).toBe(200);
      expect(await listed('new', problemId)).toBe(true);
    }
  });

  it('opens the approved draft with the operator’s own GitHub connection, links its own open issue instead of a second, and names the App only on screen', async () => {
    const [brick] = await freshPair();
    const key = `acme_${tag}`;
    await prisma.appCatalogEntry.create({ data: { key, name: 'Acme Mail', blurb: 'Read and send email', serverUrl: 'https://mcp.example.test/mcp' } });
    const api = jest.mocked(gitHubRequest);
    try {
      const sent = await send(note(brick, 'unused', { area: 'apps', operation: `app:${key}`, failure: 'signed_out', code: 'app_signed_out' }));
      const problemId = await problemOf(sent.json.id);
      const problem = (await reportProblem(problemId))!;
      expect(problem).toMatchObject({ operationKey: `app:${key}`, appName: 'Acme Mail' });
      const draft = issuePreview(problem);
      expect(draft.title + draft.body).not.toContain('Acme');
      const post = (reviewed: object = { title: draft.title, body: draft.body }) => openIssue(request(`/api/admin/brick-reports/${problemId}/issue`, { method: 'POST', body: reviewed }), params({ id: problemId }));
      mockUser.current = { id: sara, email: `sara-${tag}@example.test` };
      expect((await post()).status).toBe(403);
      mockUser.current = { id: boss, email: 'boss@example.test' };
      api.mockReset();
      // No GitHub connection: the public repository is looked through for the report's issue, and nothing is written
      const none = { total_count: 0, incomplete_results: false, items: [] };
      api.mockImplementation((async (_token: string | null, path: string) => ({ ok: true, status: 200, location: null, data: path.startsWith('/search/') ? none : [] })) as never);
      expect(await (await post()).json()).toEqual({ error: 'no_github' });
      expect(api.mock.calls.every(([token, , init]) => token === null && !init)).toBe(true);
      api.mockReset();

      jest.mocked(existingGitHub).mockResolvedValue({ id: 'conn' });
      jest.mocked(tokenForRepo).mockResolvedValue({ status: 'ok', token: 'operator-token' } as never);
      const issue = 'https://github.com/BAWES-Universe/workadventure-universe/issues/99999999';
      const ok = (data: unknown) => ({ ok: true, status: 200, location: null, data }) as never;
      // Only what was on screen is published: a draft that reads differently by now is shown again first
      expect((await post({ title: draft.title })).status).toBe(400);
      expect(await (await post({ title: draft.title, body: draft.body + 'x' })).json()).toEqual({ error: 'changed' });
      expect(api).not.toHaveBeenCalled();
      // Two presses at once open one issue
      api.mockImplementation((async (_token: string, path: string, init?: { method?: string }) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return ok(init?.method === 'POST' ? { html_url: issue } : path.startsWith('/search/') ? none : []);
      }) as never);
      const both = await Promise.all([post(), post()]);
      expect(both.map((one) => one.status).sort()).toEqual([200, 409]);
      expect(api.mock.calls.filter(([, , init]) => init?.method === 'POST')).toHaveLength(1);
      expect(await reportProblem(problemId)).toMatchObject({ state: 'working', issue });
      // Closed as not a problem while GitHub was creating it: the answer says where the issue is
      await setReportState(problemId, 'new');
      api.mockImplementation((async (_token: string, path: string, init?: { method?: string }) => {
        if (init?.method === 'POST') await setReportState(problemId, 'not_a_problem');
        if (path.endsWith('/99999999')) return { ok: false, status: 404, location: null, data: {} };
        return ok(init?.method === 'POST' ? { html_url: issue } : path.startsWith('/search/') ? none : []);
      }) as never);
      const late = await post({ title: draft.title, body: draft.body });
      expect(late.status).toBe(409);
      expect(await late.json()).toEqual({ error: 'moved', issue });
      // Pressed on the page of a report grouped into it: the issue is linked to the problem it was written from
      await setReportState(problemId, 'new');
      const grouped = await problemOf((await send(note(brick, 'groupedhere', { area: 'apps', failure: 'timed_out' }))).json.id);
      expect(await moveProblem(grouped, { to: 'same_as', other: problemId }, boss)).toBe(true);
      const whole = issuePreview((await reportProblem(problemId))!);
      api.mockImplementation((async (_token: string, path: string, init?: { method?: string }) => ok(init?.method === 'POST' ? { html_url: issue } : path.startsWith('/search/') ? none : [])) as never);
      const onGrouped = await openIssue(request(`/api/admin/brick-reports/${grouped}/issue`, { method: 'POST', body: { title: whole.title, body: whole.body } }), params({ id: grouped }));
      expect(onGrouped.status).toBe(200);
      expect(await prisma.brickReportProblem.findUniqueOrThrow({ where: { id: problemId } })).toMatchObject({ state: 'working', issue });
      expect(await prisma.brickReportProblem.findUniqueOrThrow({ where: { id: grouped } })).toMatchObject({ state: 'same_as', sameAsId: problemId });
    } finally {
      await prisma.appCatalogEntry.deleteMany({ where: { key } });
      api.mockReset();
      jest.mocked(existingGitHub).mockReset().mockResolvedValue(null);
      jest.mocked(tokenForRepo).mockReset();
    }
  });

  // ---------------------------------------------------------------- closing, grouping, levels and what happens by itself

  const boss_ = () => {
    mockUser.current = { id: boss, email: 'boss@example.test' };
  };
  const patcher = (problemId: string) => async (body: object) => {
    boss_();
    const response = await problemPatch(request('/api/admin/brick-reports/' + problemId, { method: 'PATCH', body }), params({ id: problemId }));
    return response.status;
  };
  const statusOf = async (sent: { json: Record<string, unknown> }, query = '') => {
    const response = await readStatus(request('/api/me/brick-reports/status' + query, { method: 'POST', body: { id: sent.json.id, key: sent.json.takeBackKey } }));
    return ((await response.json()) as { receipt: { status: string } }).receipt.status;
  };
  const DAY = 24 * 60 * 60 * 1000;
  const until = async (done: () => Promise<boolean>) => {
    for (let i = 0; i < 100 && !(await done()); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  };

  it('ignored and not planned close it; a game that has the new lines reads them, an older one still reads New', async () => {
    const [brick] = await freshPair();
    for (const [way, step] of [['ignored', 'ignoreme'], ['not_planned', 'notnow']] as const) {
      const sent = await send(note(brick, step));
      const problemId = await problemOf(sent.json.id);
      expect(await patcher(problemId)({ state: way })).toBe(200);
      expect(await reportProblem(problemId, new Date(), boss)).toMatchObject({ state: way, tab: 'closed', closedBy: { you: true } });
      expect(await statusOf(sent, '?states=2')).toBe('not_working');
      expect(await statusOf(sent)).toBe('new');
      // Already closed: not a second way, until it is opened again
      expect(await patcher(problemId)({ state: 'not_a_problem' })).toBe(409);
      expect(await patcher(problemId)({ state: 'new' })).toBe(200);
      expect(await reportProblem(problemId)).toMatchObject({ state: 'new', closedAt: null });
    }
  });

  it('“Same as another” moves the reports there, the number follows, and Undo brings them back', async () => {
    const [saraBrick, omarBrick] = await freshPair();
    // A tool Universe knows, and no other test's
    const twin = { operation: 'open_file' };
    const one = await send(note(saraBrick, 'twin', { ...twin, failure: 'timed_out' }));
    const two = await send(note(omarBrick, 'twin', { ...twin, personKey: `person:omar-${tag}` }));
    const main = await problemOf(one.json.id);
    const other = await problemOf(two.json.id);
    expect(other).not.toBe(main);
    expect((await reportProblem(main))!.suggestion).toMatchObject({ id: other, times: 1 });
    expect(await patcher(other)({ state: 'same_as', other: other })).toBe(409);
    expect(await patcher(other)({ state: 'same_as', other: main })).toBe(200);
    expect(await reportProblem(main)).toMatchObject({ times: 2, people: 2, suggestion: null });
    // Its old page and number open the one it was moved into
    expect((await reportProblem(other))!.id).toBe(main);
    expect((await reportInbox()).problems.find((row) => row.id === other)).toMatchObject({ tab: 'closed', state: 'same_as', times: 1, into: { id: main } });
    await patcher(main)({ state: 'working' });
    expect(await statusOf(two)).toBe('working');
    // A report that arrives for the grouped one counts on the other
    await send(note(omarBrick, 'twin', { ...twin, personKey: `person:omar-${tag}` }));
    expect((await reportProblem(main))!.times).toBe(3);
    expect(await patcher(other)({ state: 'new' })).toBe(200);
    expect(await reportProblem(main)).toMatchObject({ times: 1 });
    expect(await reportProblem(other)).toMatchObject({ id: other, state: 'new', times: 2 });
  });

  it('Undo brings back what was grouped along with it, and one that was being worked on still is', async () => {
    const [brick] = await freshPair();
    const make = async (step: string) => problemOf((await send(note(brick, step))).json.id);
    const [first, second, third, last] = [await make('chain_a'), await make('chain_b'), await make('chain_c'), await make('chain_d')];
    const where = async (id: string) => prisma.brickReportProblem.findUniqueOrThrow({ where: { id }, select: { state: true, sameAsId: true, onItId: true } });
    // first into second, second (being worked on) into third, third into last: everything is counted on last
    expect(await moveProblem(first, { to: 'same_as', other: second }, boss)).toBe(true);
    expect(await moveProblem(second, { to: 'working' }, boss)).toBe(true);
    expect(await moveProblem(second, { to: 'same_as', other: third }, boss)).toBe(true);
    expect(await moveProblem(third, { to: 'same_as', other: last }, boss)).toBe(true);
    expect(await where(first)).toMatchObject({ sameAsId: last });
    // Undo of second takes first back with it, and leaves third where it is
    expect(await patcher(second)({ state: 'new' })).toBe(200);
    expect(await where(second)).toEqual({ state: 'working', sameAsId: null, onItId: boss });
    expect(await where(first)).toMatchObject({ state: 'same_as', sameAsId: second });
    expect(await where(third)).toMatchObject({ state: 'same_as', sameAsId: last });
    expect((await reportProblem(second))!.times).toBe(2);
    expect((await reportProblem(last))!.times).toBe(2);
    // And then of first alone, which was New
    expect(await patcher(first)({ state: 'new' })).toBe(200);
    expect(await where(first)).toEqual({ state: 'new', sameAsId: null, onItId: null });
  });

  it('a report grouped into a live fix just now waits the hour before its owner is told, and Undo in that time stops it', async () => {
    const [brick] = await freshPair();
    await prisma.user.update({ where: { id: sara }, data: { matrixChatId: '@fixture:example.invalid' } });
    const fixed = await problemOf((await send(note(brick, 'holdfix', { personKey: `person:sara-${tag}` }))).json.id);
    expect(await moveProblem(fixed, { to: 'fixed', by: 'setting' }, boss)).toBe(true);
    await anHourOn(fixed);
    // The owner of the fixed one is told first, and has it
    const claimAll = async () => {
      const given: string[] = [];
      for (let notice = await claimFixNotice('v0.0.1', new Date(), true); notice; notice = await claimFixNotice('v0.0.1', new Date(), true)) given.push(notice.botId);
      return given;
    };
    expect(await claimAll()).toContain(brick);
    const [, omarBrick] = await freshPair();
    await prisma.user.update({ where: { id: omar }, data: { matrixChatId: '@fixture:omar.invalid' } });
    const grouped = await problemOf((await send(note(omarBrick, 'holdgroup', { personKey: `person:omar-${tag}` }))).json.id);
    expect(await moveProblem(grouped, { to: 'same_as', other: fixed }, boss)).toBe(true);
    expect(await claimAll()).not.toContain(omarBrick);
    await prisma.brickReportProblem.update({ where: { id: grouped }, data: { stateAt: new Date(Date.now() - NOTICE_HOLD_MS - 1000) } });
    expect(await claimAll()).toContain(omarBrick);
    // Not left for the tests after this one to be offered
    await prisma.brickReportProblem.update({ where: { id: fixed }, data: { state: 'quiet' } });
  });

  it('keeps every answer to “the same problem?”: grouped, or not asked again', async () => {
    const [saraBrick, omarBrick] = await freshPair();
    const make = async (step: string) => {
      const why = await problemOf((await send(note(saraBrick, step, { operation: step, failure: 'timed_out' }))).json.id);
      const plain = await problemOf((await send(note(omarBrick, step, { operation: step, personKey: `person:omar-${tag}` }))).json.id);
      return [why, plain];
    };
    const [why, plain] = await make('send_again');
    // Asked from either side, the one that only says "failed" is the one moved
    expect(await answerPair(plain, why, true, boss)).toEqual({ into: why });
    expect(await prisma.brickReportProblem.findUniqueOrThrow({ where: { id: plain } })).toMatchObject({ state: 'same_as', sameAsId: why });
    const [why2, plain2] = await make('list_artifacts');
    expect(await patcher(why2)({ pair: plain2, same: false })).toBe(200);
    expect((await reportProblem(why2))!.suggestion).toBeNull();
    expect((await reportProblem(plain2))!.suggestion).toBeNull();
    expect(await prisma.brickReportPair.count({ where: { OR: [{ problemId: { in: [plain, why2] } }] } })).toBe(2);
  });

  it('a level set by hand stays, says what the rules would, and goes back to automatic', async () => {
    const [brick] = await freshPair();
    const problemId = await problemOf((await send(note(brick, 'byhand'))).json.id);
    const patch = patcher(problemId);
    expect(await reportProblem(problemId)).toMatchObject({ level: 'medium', rulesLevel: 'medium', levelByHand: false });
    expect(await patch({ level: 'high' })).toBe(200);
    expect(await reportProblem(problemId, new Date(), boss)).toMatchObject({ level: 'high', rulesLevel: 'medium', levelByHand: true, levelBy: { you: true } });
    expect(await patch({ level: null })).toBe(200);
    expect(await reportProblem(problemId)).toMatchObject({ level: 'medium', levelByHand: false, levelBy: null });
    const asked = await problemOf((await send(note(brick, 'byhandidea', { kind: 'idea', effect: 'idea', failure: 'idea' }))).json.id);
    expect(await setLevelByHand(asked, 'high', boss)).toBe(false);
  });

  it('a fix by a setting or in Orbit needs no game release; a game that can say so tells the owner once, with no version', async () => {
    const [brick] = await freshPair();
    await prisma.user.update({ where: { id: sara }, data: { matrixChatId: '@fixture:example.invalid' } });
    const sent = await send(note(brick, 'setme', { personKey: 'person:sara-' + tag, area: 'computer', operation: 'use_computer', code: 'start_unknown' }));
    const problemId = await problemOf(sent.json.id);
    const patch = patcher(problemId);
    expect(await patch({ state: 'fixed' })).toBe(409);
    const since = (await reportProblem(problemId))!.stateAt;
    expect(await patch({ state: 'fixed', by: 'setting', done: 'Raised the limit', since })).toBe(200);
    expect(await reportProblem(problemId)).toMatchObject({ state: 'fixed', fixKind: 'setting', release: null, live: true, tab: 'closed', done: 'Raised the limit' });
    expect(await statusOf(sent)).toBe('fixed');
    const claim = async (query: string) => (await (await work(request('/api/bricks/reports/work' + query, { method: 'POST', token: SERVICE_TOKEN, body: { action: 'claim', release: 'v0.0.1' } }))).json()).notice;
    // Other tests' game fixes are far newer than this release, so only this one could be offered
    expect(await claim('?states=2')).toBeNull();
    await anHourOn(problemId);
    expect(await claim('')).toBeNull();
    const notice = await claim('?states=2');
    expect(notice).toMatchObject({ botId: brick });
    expect(notice).not.toHaveProperty('release');
    // The first time a release asked is kept, and asking again does not move it
    const first = await prisma.brickReportGame.findUniqueOrThrow({ where: { id: 'first:v0.0.1' } });
    await claim('?states=2');
    expect(await prisma.brickReportGame.findUniqueOrThrow({ where: { id: 'first:v0.0.1' } })).toEqual(first);
    await prisma.brickReportNotice.delete({ where: { key: notice.key } });
  });

  it('a rolled back Orbit fix stops reading Fixed and holds its notice, one older copy changes nothing, and a re-release brings it back', async () => {
    const [brick] = await freshPair();
    await prisma.user.update({ where: { id: sara }, data: { matrixChatId: '@fixture:example.invalid' } });
    const sent = await send(note(brick, 'rolled', { personKey: 'person:sara-' + tag }));
    const problemId = await problemOf(sent.json.id);
    const before = process.env.RELEASE_VERSION;
    const runs = (version: string) => { process.env.RELEASE_VERSION = version; };
    const liveAt = async () => (await prisma.brickReportProblem.findUniqueOrThrow({ where: { id: problemId }, select: { liveAt: true } })).liveAt;
    const later = (ms: number) => new Date(Date.now() + ms);
    try {
      runs('v0.9.2');
      expect(await patcher(problemId)({ state: 'fixed', by: 'orbit', release: 'v0.9.2', since: (await reportProblem(problemId))!.stateAt })).toBe(200);
      await anHourOn(problemId);
      expect(await statusOf(sent)).toBe('fixed');
      // An older copy beside a newer one, during a rollout: nothing changes
      runs('v0.9.1');
      await markOrbitFixesLive(new Date());
      expect(await liveAt()).not.toBeNull();
      // And it never gives the notice itself
      for (let other = await claimFixNotice('v0.0.1', new Date(), true); other; other = await claimFixNotice('v0.0.1', new Date(), true)) expect(other.botId).not.toBe(brick);
      // Rolled back: no copy that has it has said so for the whole hold
      await markOrbitFixesLive(later(ORBIT_HOLD_MS + 60_000));
      expect(await liveAt()).toBeNull();
      expect(await statusOf(sent)).toBe('working');
      // The closing decision stays as history; only the live mark goes
      expect(await reportProblem(problemId)).toMatchObject({ state: 'fixed', release: 'v0.9.2', fixKind: 'orbit', live: false, tab: 'working' });
      // Released again: Fixed again, and the notice goes once
      runs('v0.9.3');
      const again = later(ORBIT_HOLD_MS + 120_000);
      // Other tests' fixes may be offered first: each claim holds one, so the next call gives the next
      let notice = await claimFixNotice('v0.0.1', again, true);
      while (notice && notice.botId !== brick) notice = await claimFixNotice('v0.0.1', again, true);
      expect(notice).toMatchObject({ botId: brick, release: 'v0.9.2' });
      expect(await statusOf(sent)).toBe('fixed');
      // Once the chat has it, another rollback and release never sends it again
      await acknowledgeFix(notice!.key);
      runs('v0.9.1');
      await markOrbitFixesLive(later(3 * ORBIT_HOLD_MS));
      expect(await statusOf(sent)).toBe('working');
      runs('v0.9.3');
      const after = later(4 * ORBIT_HOLD_MS);
      for (let other = await claimFixNotice('v0.0.1', after, true); other; other = await claimFixNotice('v0.0.1', after, true)) expect(other.key).not.toBe(notice!.key);
      expect(await statusOf(sent)).toBe('fixed');
      await prisma.brickReportNotice.delete({ where: { key: notice!.key } });
    } finally {
      if (before === undefined) delete process.env.RELEASE_VERSION;
      else process.env.RELEASE_VERSION = before;
      await prisma.brickReportProblem.update({ where: { id: problemId }, data: { state: 'quiet' } });
    }
  });

  it('an idea that was built reads Built where the game has the line', async () => {
    const [brick] = await freshPair();
    const sent = await send(note(brick, 'builtidea', { kind: 'idea', effect: 'idea', failure: 'idea' }));
    const problemId = await problemOf(sent.json.id);
    expect(await patcher(problemId)({ state: 'fixed', by: 'setting' })).toBe(200);
    expect(await statusOf(sent, '?states=2')).toBe('built');
    expect(await statusOf(sent)).toBe('fixed');
  });

  it('closes by itself after 30 quiet days, opens again on a new report, and keeps High open', async () => {
    const [brick] = await freshPair();
    const quiet = await send(note(brick, 'hush'));
    const loud = await send(note(brick, 'loud'));
    const [quietId, loudId] = [await problemOf(quiet.json.id), await problemOf(loud.json.id)];
    await setLevelByHand(loudId, 'high', boss);
    await sweepReports(new Date(Date.now() + 29 * DAY));
    expect((await reportProblem(quietId))!.state).toBe('new');
    await sweepReports(new Date(Date.now() + 31 * DAY));
    expect(await reportProblem(quietId)).toMatchObject({ state: 'quiet', tab: 'closed', closedBy: null });
    expect((await reportProblem(loudId))!.state).toBe('new');
    expect(await statusOf(quiet, '?states=2')).toBe('no_longer');
    await send(note(brick, 'hush'));
    expect((await reportProblem(quietId))!.state).toBe('new');
  });

  it('grouping clears the came-back marks of what was already grouped into it, so nothing holds a later fix open', async () => {
    const [brick] = await freshPair();
    const make = async (step: string) => problemOf((await send(note(brick, step))).json.id);
    const [member, into, last] = [await make('mark_a'), await make('mark_b'), await make('mark_c')];
    expect(await moveProblem(member, { to: 'same_as', other: into }, boss)).toBe(true);
    expect(await moveProblem(into, { to: 'fixed', by: 'setting' }, boss)).toBe(true);
    await send(note(brick, 'mark_a'));
    const marked = () => prisma.brickReportNote.count({ where: { problemId: member, reopened: true } });
    expect(await marked()).toBe(1);
    expect(await moveProblem(into, { to: 'same_as', other: last }, boss)).toBe(true);
    expect(await marked()).toBe(0);
  });

  it('one closed as not planned or not a problem can still be grouped into another, and Undo opens it', async () => {
    const [brick] = await freshPair();
    const make = async (step: string) => problemOf((await send(note(brick, step))).json.id);
    for (const [way, step] of [['not_planned', 'wide_a'], ['not_a_problem', 'wide_b']] as const) {
      const [closed, other] = [await make(step), await make(step + 'x')];
      expect(await moveProblem(closed, { to: way }, boss)).toBe(true);
      expect(await moveProblem(closed, { to: 'same_as', other }, boss)).toBe(true);
      expect(await moveProblem(closed, { to: 'new' }, boss)).toBe(true);
    }
  });

  it('an older Orbit still running neither reopens a fix that is not out nor deletes a problem others are grouped into', async () => {
    const [brick] = await freshPair();
    const make = async (step: string) => problemOf((await send(note(brick, step))).json.id);
    const read = (id: string) => prisma.brickReportProblem.findUnique({ where: { id } });
    const fixed = await make('old_writer');
    expect(await moveProblem(fixed, { to: 'fixed', by: 'orbit', release: 'v99.0.0' }, boss)).toBe(true);
    // The write an older Orbit makes itself when a report comes in on a fixed problem
    await prisma.brickReportProblem.update({ where: { id: fixed }, data: { state: 'new', cameBack: true, reopenedByNote: true, stateAt: new Date(), liveAt: null } });
    expect(await read(fixed)).toMatchObject({ state: 'fixed', cameBack: false, reopenedByNote: false, release: 'v99.0.0' });
    // A person's move there still works
    expect(await moveProblem(fixed, { to: 'new' }, boss)).toBe(true);
    const [member, root] = [await make('old_member'), await make('old_root')];
    expect(await moveProblem(member, { to: 'same_as', other: root }, boss)).toBe(true);
    // An older Orbit counts only the problem's own reports, sees none left and deletes it
    await prisma.brickReportNote.updateMany({ where: { problemId: root }, data: { takenBackAt: new Date() } });
    expect((await prisma.brickReportProblem.deleteMany({ where: { id: root } })).count).toBe(0);
    expect(await read(member)).toMatchObject({ state: 'same_as', sameAsId: root });
    await prisma.brickReportNote.updateMany({ where: { problemId: member }, data: { takenBackAt: new Date() } });
    expect((await prisma.brickReportProblem.deleteMany({ where: { id: root } })).count).toBe(1);
  });

  it('the sweep leaves alone what a person changed after it read it: no longer ignored, or set to High', async () => {
    const [brick] = await freshPair();
    const make = async (step: string) => problemOf((await send(note(brick, step))).json.id);
    const read = (id: string) => prisma.brickReportProblem.findUniqueOrThrow({ where: { id }, select: { state: true, stateAt: true, onItId: true } });
    const ignored = await make('race_ignored');
    expect(await moveProblem(ignored, { to: 'ignored' }, boss)).toBe(true);
    const then = (await read(ignored)).stateAt;
    expect(await moveProblem(ignored, { to: 'new' }, boss)).toBe(true);
    expect(await moveProblem(ignored, { to: 'working' }, boss)).toBe(true);
    expect(await moveProblem(ignored, { to: 'new', ignoredSince: then }, null)).toBe(false);
    expect(await read(ignored)).toMatchObject({ state: 'working', onItId: boss });

    const quiet = await make('race_quiet');
    const original = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    // A person sets High between the sweep's read and its closing write
    const spy = jest.spyOn(prisma, '$transaction').mockImplementation((async (...args: unknown[]) => {
      if (String(args[0]).includes('quiet')) await setLevelByHand(quiet, 'high', boss);
      return original(...args);
    }) as never);
    try {
      await sweepReports(new Date(Date.now() + 31 * DAY));
    } finally {
      spy.mockRestore();
    }
    expect((await read(quiet)).state).toBe('new');
  });

  it('opening an issue from a grouped report waits on the same lock as from its problem', async () => {
    const [brick] = await freshPair();
    const make = async (step: string) => problemOf((await send(note(brick, step))).json.id);
    const [member, root] = [await make('lock_a'), await make('lock_b')];
    expect(await moveProblem(member, { to: 'same_as', other: root }, boss)).toBe(true);
    boss_();
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'brick-report-issue:' + root}, 0))`;
        const pressed = await openIssue(request(`/api/admin/brick-reports/${member}/issue`, { method: 'POST', body: { title: 't', body: 'b' } }), params({ id: member }));
        expect(await pressed.json()).toEqual({ error: 'busy' });
      },
      { timeout: 20_000 },
    );
  });

  it('makes the problem Fixed again when the report that brought it back is taken out of it', async () => {
    const [brick] = await freshPair();
    const make = async (step: string) => problemOf((await send(note(brick, step))).json.id);
    const read = (id: string) => prisma.brickReportProblem.findUniqueOrThrow({ where: { id }, select: { state: true, reopenedByNote: true, cameBack: true } });
    const [member, root] = [await make('undo_member'), await make('undo_root')];
    expect(await moveProblem(member, { to: 'same_as', other: root }, boss)).toBe(true);
    expect(await moveProblem(root, { to: 'fixed', by: 'setting' }, boss)).toBe(true);
    await send(note(brick, 'undo_member'));
    expect(await read(root)).toMatchObject({ state: 'new', reopenedByNote: true });
    expect(await moveProblem(member, { to: 'new' }, boss)).toBe(true);
    expect(await read(root)).toMatchObject({ state: 'fixed', reopenedByNote: false, cameBack: false });
    expect(await read(member)).toMatchObject({ state: 'new' });
    expect(await prisma.brickReportNote.count({ where: { problemId: member, reopened: true } })).toBe(0);
    // Its own report from after the fix still holds it, whatever is taken out of it
    const [other, held] = [await make('undo_other'), await make('undo_held')];
    expect(await moveProblem(other, { to: 'same_as', other: held }, boss)).toBe(true);
    expect(await moveProblem(held, { to: 'fixed', by: 'setting' }, boss)).toBe(true);
    await send(note(brick, 'undo_held'));
    expect(await moveProblem(other, { to: 'new' }, boss)).toBe(true);
    expect(await read(held)).toMatchObject({ state: 'new', reopenedByNote: true });
  });

  it('an older Orbit does not make a problem Fixed while a report grouped into it holds it New', async () => {
    const [brick] = await freshPair();
    const make = async (step: string) => problemOf((await send(note(brick, step))).json.id);
    const read = (id: string) => prisma.brickReportProblem.findUniqueOrThrow({ where: { id }, select: { state: true, reopenedByNote: true } });
    const [member, root] = [await make('older_group_member'), await make('older_group_root')];
    expect(await moveProblem(member, { to: 'same_as', other: root }, boss)).toBe(true);
    expect(await moveProblem(root, { to: 'fixed', by: 'setting' }, boss)).toBe(true);
    await send(note(brick, 'older_group_member'));
    // What an older Orbit writes when a report of the problem itself is taken back: it counts no grouped reports
    const restore = () => prisma.brickReportProblem.update({ where: { id: root }, data: { state: 'fixed', cameBack: false, reopenedByNote: false, stateAt: new Date() } });
    await restore();
    expect(await read(root)).toMatchObject({ state: 'new', reopenedByNote: true });
    await prisma.brickReportNote.updateMany({ where: { problemId: member, reopened: true }, data: { takenBackAt: new Date() } });
    await restore();
    expect(await read(root)).toMatchObject({ state: 'fixed', reopenedByNote: false });
  });

  it('a report from before the fix never holds a problem New once the ones from after it are taken back', async () => {
    const [brick] = await freshPair();
    const sent = async (version: string) => (await send(note(brick, 'old_version', { context: { gameVersion: version } }))).json.id as string;
    const first = await sent('v1.9.0');
    const id = await problemOf(first);
    expect(await setReportState(id, 'working', new Date(), { issue: 'https://github.com/BAWES-Universe/workadventure-universe/issues/1' })).toBe(true);
    expect(await markFixed(id, 'v2.0.0')).toBe(true);
    await prisma.brickReportProblem.update({ where: { id }, data: { liveAt: new Date() } });
    const after = await sent('v2.0.0');
    const before = await sent('v1.9.0');
    const marks = async () => (await prisma.brickReportNote.findMany({ where: { id: { in: [after, before] }, reopened: true }, select: { id: true } })).map((one) => one.id);
    expect(await marks()).toEqual([after]);
  });

  it('a report taken back while an older Orbit is still recording one leaves that one with its problem', async () => {
    const [brick] = await freshPair();
    const first = (await send(note(brick, 'older_insert'))).json;
    const id = await problemOf(first.id);
    const { area, operation, failure, kind, title, botId } = await prisma.brickReportNote.findUniqueOrThrow({ where: { id: first.id as string } });
    let withdrawal!: Promise<unknown>;
    let second = '';
    await prisma.$transaction(async (tx) => {
      // The lock and the insert of an older Orbit's recorder
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`brick-report-problem:${kind}:${area}:${operation}:${failure}`}, 0))`;
      second = (await tx.brickReportNote.create({ data: { problemId: id, botId, ref: ref(), kind, area, operation, failure, title, effect: 'stopped', retried: false, takeBackHash: ref(), takeBackSealed: 'x', day: new Date() }, select: { id: true } })).id;
      notes.add(second);
      withdrawal = takeBackReportNote(first.id as string, first.takeBackKey as string);
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    await withdrawal;
    expect((await prisma.brickReportNote.findUniqueOrThrow({ where: { id: second } })).problemId).toBe(id);
  });

  it('counts an owner once, through their own Brick and through somebody else’s', async () => {
    const [mine, theirs] = await freshPair();
    const { uuid } = await prisma.user.findUniqueOrThrow({ where: { id: sara }, select: { uuid: true } });
    const personKey = `person:${uuid}`;
    const id = await problemOf((await send(note(mine, 'one_owner', { personKey }))).json.id);
    await send(note(theirs, 'one_owner', { personKey }));
    expect(await reportProblem(id)).toMatchObject({ times: 2, people: 1, stoppedPeople: 1 });
  });

  it('keeps three slowed people at Medium after their week', async () => {
    const [brick] = await freshPair();
    let id = '';
    for (const who of ['a', 'b', 'c']) id = await problemOf((await send(note(brick, 'slow_week', { effect: 'slowed', personKey: `person:${who}-${tag}` }))).json.id);
    expect((await reportProblem(id, new Date(Date.now() + 10 * 24 * 60 * 60 * 1000)))!.level).toBe('medium');
  });

  it('after Undo the problem left behind was last seen when its own newest report came, and one with only grouped reports can be undone', async () => {
    const [brick] = await freshPair();
    const make = async (step: string) => (await send(note(brick, step))).json.id as string;
    const rootNote = await make('seen_root');
    const memberNote = await make('seen_member');
    const [root, member] = [await problemOf(rootNote), await problemOf(memberNote)];
    expect(await moveProblem(member, { to: 'same_as', other: root }, boss)).toBe(true);
    await make('seen_member');
    expect(await moveProblem(member, { to: 'new' }, boss)).toBe(true);
    const own = await prisma.brickReportNote.findUniqueOrThrow({ where: { id: rootNote } });
    expect((await prisma.brickReportProblem.findUniqueOrThrow({ where: { id: root } })).lastSeenAt).toEqual(own.createdAt);
    // Grouped into `root`, its own report taken back, then grouped on: Undo brings it back with what is under it
    const other = await problemOf(await make('seen_other'));
    expect(await moveProblem(member, { to: 'same_as', other: root }, boss)).toBe(true);
    await prisma.brickReportNote.updateMany({ where: { problemId: root }, data: { takenBackAt: new Date() } });
    expect(await moveProblem(root, { to: 'same_as', other }, boss)).toBe(true);
    expect(await moveProblem(root, { to: 'new' }, boss)).toBe(true);
    expect((await prisma.brickReportProblem.findUniqueOrThrow({ where: { id: member } })).sameAsId).toBe(root);
  });

  it('a release an older Orbit marked with no kind waits to be live like the game’s', async () => {
    const [brick] = await freshPair();
    const sentWith = async (version: string) => (await send(note(brick, 'no_kind', { context: { gameVersion: version } }))).json.id as string;
    const id = await problemOf(await sentWith('v1.9.0'));
    expect(await setReportState(id, 'working', new Date(), { issue: 'https://github.com/BAWES-Universe/workadventure-universe/issues/1' })).toBe(true);
    await prisma.brickReportProblem.update({ where: { id }, data: { state: 'fixed', release: 'v2.0.0' } });
    const state = async () => (await prisma.brickReportProblem.findUniqueOrThrow({ where: { id } })).state;
    await sentWith('v2.0.0');
    expect(await state()).toBe('fixed');
    await prisma.brickReportProblem.update({ where: { id }, data: { liveAt: new Date() } });
    await sentWith('v1.9.0');
    expect(await state()).toBe('fixed');
    await sentWith('v2.0.0');
    expect(await state()).toBe('new');
  });

  it('marks an alert told only once Sentry has it', async () => {
    const [brick] = await freshPair();
    const id = await problemOf((await send(note(brick, 'alert_kept', { context: { run: { unconfirmed: true } } }))).json.id);
    const read = async () => (await prisma.brickReportProblem.findUniqueOrThrow({ where: { id } })).highToldAt;
    await prisma.brickReportProblem.update({ where: { id }, data: { highToldAt: null } });
    const client = jest.mocked(Sentry.getClient);
    const real = client.getMockImplementation()!;
    client.mockReturnValue({ getDsn: () => ({}) } as never);
    const telling = jest.mocked(alerts.tellSentry);
    telling.mockClear();
    telling.mockRejectedValueOnce(new alerts.AlertNotDelivered()).mockResolvedValueOnce(undefined);
    try {
      await tellAdmins(new Date(), id);
      expect(telling).toHaveBeenCalledTimes(1);
      expect(await read()).toBeNull();
      await tellAdmins(new Date(), id);
      expect(await read()).not.toBeNull();
    } finally {
      client.mockImplementation(real);
    }
  });

  it('brings an ignored problem back when it gets worse, not before', async () => {
    const [saraBrick, omarBrick] = await freshPair();
    const problemId = await problemOf((await send(note(saraBrick, 'worse', { effect: 'slowed' }))).json.id);
    expect(await patcher(problemId)({ state: 'ignored' })).toBe(200);
    await send(note(saraBrick, 'worse', { effect: 'slowed' }));
    expect((await reportProblem(problemId))!.state).toBe('ignored');
    // It now stops someone: the level goes up
    await send(note(omarBrick, 'worse', { personKey: `person:omar-${tag}` }));
    // Looked at right after the report is accepted, without holding up its answer
    await until(async () => (await reportProblem(problemId))!.state === 'new');
    expect(await reportProblem(problemId)).toMatchObject({ state: 'new', level: 'medium' });
  });

  it('counts the 90 days of a game fix from its closing, however long the game goes on saying it is live', async () => {
    const [brick] = await freshPair();
    const sent = await send(note(brick, 'polled', { personKey: 'person:sara-' + tag, context: { gameVersion: 'v1.44.3' } }));
    const problemId = await problemOf(sent.json.id);
    await addWords(me('/api/me/brick-reports/words', { id: sent.json.id, key: sent.json.takeBackKey, words: 'synthetic words' }));
    await markFixed(problemId, 'v1.44.4');
    // The game asks all the time, so the fix was last said to be live just now, when the 90 days are over
    const later = new Date(Date.now() + (DETAILS_KEPT_DAYS + 1) * DAY);
    await claimFixNotice('v1.44.4', later);
    expect((await prisma.brickReportProblem.findUniqueOrThrow({ where: { id: problemId } })).liveAt).toEqual(later);
    await forgetOldDetails(later);
    expect(await prisma.brickReportNote.findUniqueOrThrow({ where: { id: sent.json.id as string } })).toMatchObject({ words: '', wordsAt: null, context: null, ownerHash: null });
  });

  it('drops the words and details 90 days after a problem closes, keeping counts and numbers', async () => {
    const [brick] = await freshPair();
    const sent = await send(note(brick, 'forget', { personKey: 'person:sara-' + tag, context: { gameVersion: 'v1.44.3' } }));
    const problemId = await problemOf(sent.json.id);
    await addWords(me('/api/me/brick-reports/words', { id: sent.json.id, key: sent.json.takeBackKey, words: 'synthetic words' }));
    expect(await patcher(problemId)({ state: 'not_a_problem' })).toBe(200);
    const row = () => prisma.brickReportNote.findUniqueOrThrow({ where: { id: sent.json.id as string } });
    await forgetOldDetails(new Date(Date.now() + (DETAILS_KEPT_DAYS - 1) * DAY));
    expect((await row()).words).toBe('synthetic words');
    const before = await reportProblem(problemId);
    await forgetOldDetails(new Date(Date.now() + (DETAILS_KEPT_DAYS + 1) * DAY));
    expect(await row()).toMatchObject({ words: '', wordsAt: null, context: null, ownerHash: null });
    const after = await reportProblem(problemId);
    expect(after).toMatchObject({ times: before!.times, people: before!.people, state: 'not_a_problem', withWords: 0 });
    expect(after!.occurrences[0].reference).toBe(before!.occurrences[0].reference);
  });
});
