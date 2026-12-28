/**
 * Suggestions (approved item 39), against a real database: nothing is kept until Send, only what the person sees goes, the tick is what
 * gets them one message when it is live, and both the suggestion and the tick can be taken back.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { forgetReportWordsOf, reportInbox, reportProblem, setReportState, TAKE_BACK_MS } from '@/lib/brick-reports';
import { claimFixNotice, acknowledgeFix } from '@/lib/report-delivery';
import { forgetMySuggestion, mySuggestions, previewSuggestion, sendSuggestion, suggestionStatus, takeBackSuggestion } from '@/lib/brick-suggestions';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
// Letters only: the tag is part of each title, and a run of digits is taken out of a suggestion as a number would be
const tag = randomUUID().slice(0, 8).replace(/\d/g, (digit) => 'ghijklmnop'[Number(digit)]);
const keyBefore = process.env.ENCRYPTION_KEY;
let ownerId = '';
let visitorId = '';
let brick = '';
const visitorUuid = `visitor-${tag}`;
const ownerUuid = `owner-${tag}`;

const draft = async (over: Record<string, unknown> = {}) => {
  const answer = await previewSuggestion({
    botId: brick,
    ref: randomBytes(32).toString('hex'),
    personKey: `person:${visitorUuid}`,
    area: 'files',
    title: 'Sort files by date',
    change: 'Files get a "Newest first" order.',
    words: 'I wish I could sort my files by date.',
    ...over,
  });
  if (!answer.shown) throw new Error(answer.reason);
  return answer;
};
const send = (shown: Awaited<ReturnType<typeof draft>>, over: { words?: string; mine?: boolean; title?: string } = {}, who: string | null = visitorUuid) =>
  sendSuggestion({ token: shown.token, title: shown.title, change: shown.change, ...over }, who);
const problemId = async (title: string) => (await prisma.brickReportProblem.findFirstOrThrow({ where: { title, notes: { some: { botId: brick, takenBackAt: null } } } })).id;
const ship = async (id: string, release: string, nowWords?: string) => {
  expect(await setReportState(id, 'working')).toBe(true);
  const since = (await prisma.brickReportProblem.findUniqueOrThrow({ where: { id } })).stateAt!;
  expect(await setReportState(id, 'fixed', new Date(), { release, since, nowWords })).toBe(true);
};

run('Brick suggestions', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = keyBefore || 'a'.repeat(64);
    const person = (uuid: string) => prisma.user.create({ data: { uuid, email: `${uuid}@example.test`, name: uuid, matrixChatId: `@${uuid}:example.test` } });
    ownerId = (await person(ownerUuid)).id;
    visitorId = (await person(visitorUuid)).id;
    brick = (await createBrick({ ownerId, name: 'Atlas' })).id;
  });
  afterAll(async () => {
    if (keyBefore === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = keyBefore;
    const rows = await prisma.brickReportNote.findMany({ where: { botId: brick }, select: { problemId: true } });
    await prisma.brickReportNote.deleteMany({ where: { botId: brick } });
    await prisma.brickReportProblem.deleteMany({ where: { id: { in: rows.flatMap((r) => (r.problemId ? [r.problemId] : [])) } } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, visitorId] } } });
    await prisma.$disconnect();
  });

  it('keeps nothing until Send, then only what was shown, with the words only when ticked', async () => {
    const shown = await draft({ title: 'Sort files by date, write to me@example.test' });
    expect(shown.title).not.toContain('@');
    expect(await prisma.brickReportNote.count({ where: { botId: brick } })).toBe(0);
    expect((await suggestionStatus(shown.token, visitorUuid)).state).toBe('unsent');

    // An edit that the cleaning would change is shown back first, and nothing is kept
    const changed = await send(shown, { title: 'Sort files, call +965 9999 1234' });
    expect(changed).toMatchObject({ sent: false, reason: 'cleaned' });
    expect(await prisma.brickReportNote.count({ where: { botId: brick } })).toBe(0);

    expect(await send(shown)).toEqual({ sent: true });
    expect(await send(shown)).toEqual({ sent: true });
    const note = await prisma.brickReportNote.findFirstOrThrow({ where: { botId: brick }, include: { problem: true } });
    expect(await prisma.brickReportNote.count({ where: { botId: brick } })).toBe(1);
    expect(note).toMatchObject({ words: '', suggester: null, ownerHash: null });
    expect(note.problem).toMatchObject({ title: shown.title, detail: shown.change });
    const detail = await reportProblem(note.problemId!);
    expect(detail).toMatchObject({ suggestion: true, change: shown.change, words: '', wantsToHear: false, title: shown.title });
    expect((await reportInbox('new')).problems.some((p) => p.id === note.problemId && p.suggestion)).toBe(true);
    await takeBackSuggestion(shown.token);
  });

  it('remembers only the signed-in person it was drafted with', async () => {
    const shown = await draft();
    expect(await send(shown, { mine: true }, ownerUuid)).toEqual({ sent: false, reason: 'sign_in' });
    expect(await send(shown, { mine: true }, null)).toEqual({ sent: false, reason: 'sign_in' });
    expect((await suggestionStatus(shown.token, null)).canRemember).toBe(false);
  });

  it('tells the one who ticked, once, when the release with it is running; each suggestion is its own case', async () => {
    const mine = await draft({ title: `Sort by date ${tag}` });
    const other = await draft({ title: `Sort by size ${tag}` });
    await send(mine, { mine: true, words: mine.words });
    await send(other);
    const id = await problemId(`Sort by date ${tag}`);
    expect((await reportProblem(id))!).toMatchObject({ wantsToHear: true, words: 'I wish I could sort my files by date.' });
    await ship(id, 'v99.1.0', 'sort files by date');
    // Not running yet: nobody is told
    expect(await claimFixNotice('v99.0.0', new Date())).toBeNull();
    const notice = await claimFixNotice('v99.1.0', new Date());
    expect(notice).toMatchObject({ botId: brick, address: `@${visitorUuid}:example.test`, suggestion: { title: `Sort by date ${tag}`, now: 'sort files by date', link: '' } });
    await acknowledgeFix(notice!.key);
    expect(await claimFixNotice('v99.1.0', new Date(Date.now() + 3_600_000))).toBeNull();
    expect(await mySuggestions(visitorUuid)).toEqual([expect.objectContaining({ title: `Sort by date ${tag}`, progress: 'fixed', release: 'v99.1.0' })]);
    await takeBackSuggestion(mine.token);
    await takeBackSuggestion(other.token);
  });

  it('does not tell them a second time when it goes back to New and is Fixed again in a later release', async () => {
    const shown = await draft({ title: `Sort by type ${tag}` });
    await send(shown, { mine: true });
    const id = await problemId(`Sort by type ${tag}`);
    await ship(id, 'v99.1.5');
    const notice = await claimFixNotice('v99.1.5', new Date());
    expect(notice).toMatchObject({ suggestion: { title: `Sort by type ${tag}` } });
    await acknowledgeFix(notice!.key);
    expect(await setReportState(id, 'new')).toBe(true);
    await ship(id, 'v99.1.6');
    expect(await claimFixNotice('v99.1.6', new Date(Date.now() + 3_600_000))).toBeNull();
    await takeBackSuggestion(shown.token);
  });

  it('lets an edit with Arabic digits go: writing them as 0 to 9 takes nothing out', async () => {
    const shown = await draft({ title: `Ten on a page ${tag}` });
    expect(await send(shown, { title: `${shown.title} \u200Fلكل ١٠` })).toEqual({ sent: true });
    expect((await suggestionStatus(shown.token, visitorUuid)).title).toBe(`Ten on a page ${tag} لكل 10`);
    await takeBackSuggestion(shown.token);
    const other = await draft();
    expect(await send(other, { title: 'Call +٩٦٥ ٩٩٩٩ ١٢٣٤' })).toMatchObject({ sent: false, reason: 'cleaned' });
  });

  it('lets the tick be taken back: no message then, and the suggestion stays', async () => {
    const shown = await draft({ title: `Sort by name ${tag}` });
    await send(shown, { mine: true });
    const [row] = await mySuggestions(visitorUuid);
    expect(await forgetMySuggestion(row.id, ownerUuid)).toBe(false);
    expect(await forgetMySuggestion(row.id, visitorUuid)).toBe(true);
    expect(await mySuggestions(visitorUuid)).toEqual([]);
    await ship(await problemId(`Sort by name ${tag}`), 'v99.2.0');
    expect(await claimFixNotice('v99.2.0', new Date())).toBeNull();
    await takeBackSuggestion(shown.token);
  });

  it('takes a suggestion back within 24 hours, and empties its words when the account goes', async () => {
    const shown = await draft({ title: `Gone ${tag}` });
    await send(shown, { mine: true, words: shown.words });
    expect(await takeBackSuggestion(shown.token, new Date(Date.now() + TAKE_BACK_MS + 1000))).toEqual({ takenBack: false, reason: 'too_late' });
    expect(await takeBackSuggestion(shown.token)).toEqual({ takenBack: true });
    expect((await suggestionStatus(shown.token, visitorUuid)).state).toBe('taken_back');
    expect(await send(shown)).toEqual({ sent: false, reason: 'taken_back' });
    expect(await prisma.brickReportProblem.count({ where: { title: `Gone ${tag}` } })).toBe(0);

    const kept = await draft({ title: `Kept ${tag}` });
    await send(kept, { mine: true, words: kept.words });
    const id = await problemId(`Kept ${tag}`);
    await forgetReportWordsOf(visitorUuid);
    expect(await prisma.brickReportProblem.findUniqueOrThrow({ where: { id } })).toMatchObject({ title: 'Suggestion', detail: '' });
    expect(await prisma.brickReportNote.findFirstOrThrow({ where: { problemId: id } })).toMatchObject({ words: '', suggester: null });
    await takeBackSuggestion(kept.token);
  });

  it('refuses a token it did not seal', async () => {
    expect(await sendSuggestion({ token: 'x'.repeat(40), title: 'a', change: 'b' }, null)).toEqual({ sent: false, reason: 'not_found' });
  });
});
