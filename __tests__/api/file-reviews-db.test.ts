/**
 * Long reviews of one chat file (file reading, step 8), against a real database: found / read / reviewed told apart, a short note per file, finished only when everything promised was reviewed,
 * a stopped review carried on without reading again (only for the same file), and every note gone with the file. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/file-reviews-db.test.ts --runInBand
 */
import { createHash } from 'crypto';
import { randomUUID } from 'node:crypto';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));

import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { NOTE_CHARS, PROBLEM_CHARS, REVIEW_MAX_ITEMS, beginReview, endReview, findReview, itemNameOf, noteOf, recordItem, signatureOf } from '@/lib/file-reviews';
import { forgetMyEverything, rememberingOf } from '@/lib/bot-memory-person';
import { HANDOFF_MAX_BYTES } from '@/lib/computer-job-files';
import { POST as BEGIN, GET as LOOK } from '@/app/api/bots/[id]/file-reviews/route';
import { POST as KEEP, GET as READ } from '@/app/api/bots/[id]/file-reviews/[reviewId]/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const people: string[] = [];
let made = 0;
let numbers = 0;
const CHAT = `!chat-${tag}:example.test`;

async function owner(name: string) {
  const unique = `${name}-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name } });
  people.push(user.id);
  const brick = await createBrick({ ownerId: user.id, name: `${name}'s Brick` });
  return { id: user.id, uuid: unique, brickId: brick.id };
}
type Owner = Awaited<ReturnType<typeof owner>>;

async function fileOf(sara: Owner, extra: Record<string, unknown> = {}) {
  const number = ++numbers;
  return prisma.botFile.create({
    data: { botId: sara.brickId, number, ownerId: sara.id, source: 'person', kind: 'document', name: 'review-pack.zip', mimeType: 'application/zip', sizeBytes: 2_400_000, bucket: 'chat-files', fileId: `${randomUUID()}.zip`, chatKind: 'dm', chatRef: CHAT, ...extra },
  });
}

const MEMBERS = [
  { name: 'Supplier-A contract.docx' },
  { name: 'Supplier-B contract.docx' },
  { name: 'Prices 2026.xlsx' },
  { name: 'Salaries.xlsx', state: 'unreadable' as const, reason: 'locked' as const },
  { name: 'Budget 2019.doc', state: 'unreadable' as const, reason: 'old_format' as const },
];

const begin = (sara: Owner, file: { number: number }, members: unknown = MEMBERS, title = 'Review review-pack.zip') => beginReview(sara.brickId, sara.id, `f${file.number}`, { title, members });

run('long reviews of one chat file, in a real database', () => {
  afterEach(async () => {
    await prisma.fileReview.deleteMany({ where: { personId: { in: people } } });
    await prisma.botFile.deleteMany({ where: { ownerId: { in: people } } });
  });
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  describe('beginning', () => {
    it('tells found, read here and reviewed apart, and says which files cannot be read and why', async () => {
      const sara = await owner('begin');
      const file = await fileOf(sara);
      const begun = await begin(sara, file);
      expect(begun).toMatchObject({ ok: true, resumed: false });
      if (!begun.ok) return;
      expect(begun.review).toMatchObject({ found: 5, readHere: 3, reviewed: 0, status: 'running', file: { ref: `f${file.number}`, name: 'review-pack.zip', bytes: 2_400_000 } });
      expect(begun.review.notYet).toEqual(['Supplier-A contract.docx', 'Supplier-B contract.docx', 'Prices 2026.xlsx']);
      expect(begun.review.cantRead).toEqual([
        { name: 'Salaries.xlsx', reason: 'locked' },
        { name: 'Budget 2019.doc', reason: 'old_format' },
      ]);
    });

    it('refuses a file that is not the person’s own, not from their direct chat, gone, too big, or a guest’s', async () => {
      const sara = await owner('refuse');
      const omar = await owner('refuse-other');
      const theirs = await fileOf(sara, { ownerId: omar.id });
      expect(await begin(sara, theirs)).toEqual({ ok: false, reason: 'file_not_yours' });
      const room = await fileOf(sara, { chatKind: 'nearby' });
      expect(await begin(sara, room)).toEqual({ ok: false, reason: 'file_not_dm' });
      const big = await fileOf(sara, { sizeBytes: HANDOFF_MAX_BYTES + 1 });
      expect(await begin(sara, big)).toEqual({ ok: false, reason: 'file_too_big' });
      const brickFile = await fileOf(sara, { source: 'bot' });
      expect(await begin(sara, brickFile)).toEqual({ ok: false, reason: 'file_not_yours' });
      expect(await beginReview(sara.brickId, sara.id, 'f999999', { title: 'x', members: MEMBERS })).toEqual({ ok: false, reason: 'file_gone' });
      expect(await prisma.fileReview.count({ where: { personId: { in: [sara.id, omar.id] } } })).toBe(0);
    });

    it('refuses empty or odd input, and more files than a review holds', async () => {
      const sara = await owner('input');
      const file = await fileOf(sara);
      expect(await begin(sara, file, [])).toEqual({ ok: false, reason: 'bad_input' });
      expect(await begin(sara, file, [{ name: '' }])).toEqual({ ok: false, reason: 'bad_input' });
      expect(await begin(sara, file, [{ name: 'a', state: 'reviewed' }])).toEqual({ ok: false, reason: 'bad_input' });
      expect(await begin(sara, file, 'nope')).toEqual({ ok: false, reason: 'bad_input' });
      expect(await begin(sara, file, MEMBERS, '  ')).toEqual({ ok: false, reason: 'bad_input' });
      const many = Array.from({ length: REVIEW_MAX_ITEMS + 1 }, (_, i) => ({ name: `f${i}.txt` }));
      expect(await begin(sara, file, many)).toEqual({ ok: false, reason: 'too_many' });
      const exact = Array.from({ length: REVIEW_MAX_ITEMS }, (_, i) => ({ name: `f${i}.txt` }));
      expect((await begin(sara, file, exact)).ok).toBe(true);
    });

    it('keeps the same name once, and cleans names (one line, no direction marks)', async () => {
      const sara = await owner('names');
      const file = await fileOf(sara);
      const begun = await begin(sara, file, [{ name: 'a.txt' }, { name: 'a.txt' }, { name: `b${String.fromCharCode(0x202e)}.txt\n` }, { name: 'dir\\c.txt' }]);
      expect(begun.ok && begun.review.items.map((i) => i.name)).toEqual(['a.txt', 'b .txt', 'dir/c.txt']);
      expect(itemNameOf('x'.repeat(256))).toBeNull();
    });

    it('takes out invisible characters too: zero-width, direction marks (LRM, RLM, Arabic letter mark), the byte-order mark', async () => {
      const sara = await owner('invisible');
      const file = await fileOf(sara);
      const odd = [0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x061c, 0xfeff].map((code) => String.fromCharCode(code)).join('');
      const begun = await begin(sara, file, [{ name: `a${odd}b.txt` }], `Review${odd}pack`);
      expect(begun.ok && begun.review.items.map((i) => i.name)).toEqual(['a b.txt']);
      expect(begun.ok && begun.review.title).toBe('Review pack');
      expect(noteOf(`note${odd}text`)).toBe('note text');
    });

    it('two beginnings at the same moment are one review', async () => {
      const sara = await owner('race');
      const file = await fileOf(sara);
      const both = await Promise.all([begin(sara, file), begin(sara, file)]);
      expect(both.every((b) => b.ok)).toBe(true);
      expect(await prisma.fileReview.count({ where: { personId: sara.id } })).toBe(1);
    });
  });

  describe('keeping a note as it goes', () => {
    it('counts a reviewed file, keeps its short note and its problems, and never counts a file the review did not list', async () => {
      const sara = await owner('note');
      const file = await fileOf(sara);
      const begun = await begin(sara, file);
      if (!begun.ok) throw new Error('no review');
      const id = begun.review.id;
      const done = await recordItem(sara.brickId, sara.id, id, { name: 'Supplier-B contract.docx', state: 'reviewed', note: 'No sign-off date on   page 4.\nSecond line', findings: 1 });
      expect(done).toMatchObject({ ok: true, review: { found: 5, readHere: 3, reviewed: 1, findings: 1 } });
      expect(done.ok && done.review.items.find((i) => i.name === 'Supplier-B contract.docx')).toMatchObject({ state: 'reviewed', note: 'No sign-off date on page 4. Second line', findings: 1 });
      expect(done.ok && done.review.notYet).toEqual(['Supplier-A contract.docx', 'Prices 2026.xlsx']);
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'Invented.docx', state: 'reviewed' })).toEqual({ ok: false, reason: 'unknown_item' });
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'Prices 2026.xlsx', state: 'finished' })).toEqual({ ok: false, reason: 'bad_input' });
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'Prices 2026.xlsx', state: 'reviewed', findings: 100 })).toEqual({ ok: false, reason: 'bad_input' });
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'Prices 2026.xlsx', state: 'reviewed', note: 42 })).toEqual({ ok: false, reason: 'bad_input' });
    });

    it('keeps each problem with its page or tab, counts no fewer than it lists, and carries them on', async () => {
      const sara = await owner('problems');
      const file = await fileOf(sara);
      const begun = await begin(sara, file);
      if (!begun.ok) throw new Error('no review');
      const id = begun.review.id;
      const done = await recordItem(sara.brickId, sara.id, id, { name: 'Supplier-B contract.docx', state: 'reviewed', problems: [{ text: 'No sign-off\ndate', page: 4 }, { text: 'Two totals differ', tab: 3, onComputer: true }, { text: 'x'.repeat(PROBLEM_CHARS + 20), page: 0 }] });
      expect(done).toMatchObject({ ok: true, review: { findings: 3 } });
      const item = done.ok ? done.review.items.find((i) => i.name === 'Supplier-B contract.docx') : undefined;
      expect(item?.problems).toEqual([
        { text: 'No sign-off date', page: 4, tab: null, onComputer: false },
        { text: 'Two totals differ', page: null, tab: 3, onComputer: true },
        { text: 'x'.repeat(PROBLEM_CHARS), page: null, tab: null, onComputer: false },
      ]);
      // carried on: the problems of a reviewed file are still there
      const again = await begin(sara, file);
      expect(again.ok && again.review.items[1].problems).toHaveLength(3);
      // a list that is not one is refused; a file that turns out unreadable keeps none
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'Prices 2026.xlsx', state: 'reviewed', problems: [{ page: 2 }] })).toEqual({ ok: false, reason: 'bad_input' });
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'Prices 2026.xlsx', state: 'reviewed', problems: 'page 2' })).toEqual({ ok: false, reason: 'bad_input' });
      const gone = await recordItem(sara.brickId, sara.id, id, { name: 'Supplier-B contract.docx', state: 'unreadable', reason: 'damaged', problems: [{ text: 'x' }] });
      expect(gone.ok && gone.review.items[1]).toMatchObject({ problems: [], findings: 0 });
    });

    it('cuts a note at the small cap, at a whole character', () => {
      expect([...noteOf('é'.repeat(NOTE_CHARS + 50))!]).toHaveLength(NOTE_CHARS);
      expect([...noteOf('𠀀'.repeat(NOTE_CHARS + 5))!]).toHaveLength(NOTE_CHARS);
      expect(noteOf('   ')).toBeNull();
    });

    it('lets a file the chat could not read be reviewed once the computer reads it, and a file turn out unreadable', async () => {
      const sara = await owner('computer');
      const file = await fileOf(sara);
      const begun = await begin(sara, file);
      if (!begun.ok) throw new Error('no review');
      const read = await recordItem(sara.brickId, sara.id, begun.review.id, { name: 'Budget 2019.doc', state: 'reviewed', note: 'Two totals differ.', findings: 1 });
      expect(read).toMatchObject({ ok: true, review: { readHere: 4, reviewed: 1, cantRead: [{ name: 'Salaries.xlsx', reason: 'locked' }] } });
      const bad = await recordItem(sara.brickId, sara.id, begun.review.id, { name: 'Prices 2026.xlsx', state: 'unreadable', reason: 'damaged', note: 'ignored' });
      expect(bad).toMatchObject({ ok: true, review: { readHere: 3 } });
      expect(bad.ok && bad.review.items.find((i) => i.name === 'Prices 2026.xlsx')).toMatchObject({ state: 'unreadable', reason: 'damaged', note: null });
    });

    it('is only for the person’s own review of this Brick, and only while it runs', async () => {
      const sara = await owner('mine');
      const omar = await owner('theirs');
      const file = await fileOf(sara);
      const begun = await begin(sara, file);
      if (!begun.ok) throw new Error('no review');
      const id = begun.review.id;
      expect(await recordItem(omar.brickId, omar.id, id, { name: 'Prices 2026.xlsx', state: 'reviewed' })).toEqual({ ok: false, reason: 'not_found' });
      expect(await recordItem(sara.brickId, omar.id, id, { name: 'Prices 2026.xlsx', state: 'reviewed' })).toEqual({ ok: false, reason: 'not_found' });
      expect(await recordItem(omar.brickId, sara.id, id, { name: 'Prices 2026.xlsx', state: 'reviewed' })).toEqual({ ok: false, reason: 'not_found' });
      await endReview(sara.brickId, sara.id, id, 'you_stopped');
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'Prices 2026.xlsx', state: 'reviewed' })).toEqual({ ok: false, reason: 'not_running' });
    });
  });

  describe('ending', () => {
    async function reviewed(sara: Owner, names: string[]) {
      const file = await fileOf(sara);
      const begun = await begin(sara, file);
      if (!begun.ok) throw new Error('no review');
      for (const name of names) await recordItem(sara.brickId, sara.id, begun.review.id, { name, state: 'reviewed', note: `${name} ok` });
      return { file, id: begun.review.id };
    }

    it('is finished only when every file it can read is reviewed, and still names what it could not read', async () => {
      const sara = await owner('finish');
      const { id } = await reviewed(sara, ['Supplier-A contract.docx', 'Supplier-B contract.docx', 'Prices 2026.xlsx']);
      const ended = await endReview(sara.brickId, sara.id, id);
      expect(ended).toMatchObject({ ok: true, review: { status: 'finished', stopReason: null, found: 5, readHere: 3, reviewed: 3, notYet: [] } });
      expect(ended.ok && ended.review.cantRead.map((c) => c.name)).toEqual(['Salaries.xlsx', 'Budget 2019.doc']);
    });

    it('is never called finished with a file left: it is stopped, with the reason (or "unfinished"), and the files not yet reviewed', async () => {
      const sara = await owner('stop');
      const { id } = await reviewed(sara, ['Supplier-A contract.docx']);
      const ended = await endReview(sara.brickId, sara.id, id, 'you_stopped');
      expect(ended).toMatchObject({ ok: true, review: { status: 'stopped', stopReason: 'you_stopped', reviewed: 1, notYet: ['Supplier-B contract.docx', 'Prices 2026.xlsx'] } });
      const other = await owner('stop-default');
      const second = await reviewed(other, []);
      expect(await endReview(other.brickId, other.id, second.id)).toMatchObject({ ok: true, review: { status: 'stopped', stopReason: 'unfinished' } });
      expect(await endReview(other.brickId, other.id, second.id, 'made-up')).toEqual({ ok: false, reason: 'bad_input' });
    });

    it('answers an ended review as it stands, and a review that is not there as not found', async () => {
      const sara = await owner('again');
      const { id } = await reviewed(sara, []);
      await endReview(sara.brickId, sara.id, id, 'allowance');
      expect(await endReview(sara.brickId, sara.id, id, 'connection')).toMatchObject({ ok: true, review: { status: 'stopped', stopReason: 'allowance' } });
      expect(await endReview(sara.brickId, sara.id, randomUUID())).toEqual({ ok: false, reason: 'not_found' });
    });
  });

  describe('carrying on', () => {
    it('is the same review for the same file: notes stay, reviewed files are not asked again, new names are added', async () => {
      const sara = await owner('resume');
      const file = await fileOf(sara);
      const first = await begin(sara, file);
      if (!first.ok) throw new Error('no review');
      await recordItem(sara.brickId, sara.id, first.review.id, { name: 'Supplier-A contract.docx', state: 'reviewed', note: 'kept note', findings: 2 });
      await endReview(sara.brickId, sara.id, first.review.id, 'you_stopped');
      const again = await begin(sara, file, [...MEMBERS, { name: 'Extra.docx' }]);
      expect(again).toMatchObject({ ok: true, resumed: true, skippedAlreadyReviewed: 1, review: { id: first.review.id, status: 'running', stopReason: null, found: 6, reviewed: 1 } });
      expect(again.ok && again.review.notYet).toEqual(['Supplier-B contract.docx', 'Prices 2026.xlsx', 'Extra.docx']);
      expect(again.ok && again.review.items[0]).toMatchObject({ name: 'Supplier-A contract.docx', note: 'kept note', findings: 2 });
      expect(await prisma.fileReview.count({ where: { personId: sara.id } })).toBe(1);
    });

    it('says so when carrying on would pass the cap, instead of dropping names: nothing is added, the review stays as it was', async () => {
      const sara = await owner('overflow');
      const file = await fileOf(sara);
      const first = await begin(sara, file, Array.from({ length: REVIEW_MAX_ITEMS - 1 }, (_, i) => ({ name: `f${i}.txt` })));
      if (!first.ok) throw new Error('no review');
      await endReview(sara.brickId, sara.id, first.review.id, 'you_stopped');
      expect(await begin(sara, file, [{ name: 'one-more.txt' }, { name: 'and-another.txt' }, ...Array.from({ length: REVIEW_MAX_ITEMS - 1 }, (_, i) => ({ name: `f${i}.txt` }))])).toEqual({ ok: false, reason: 'too_many' });
      expect(await prisma.fileReviewItem.count({ where: { reviewId: first.review.id } })).toBe(REVIEW_MAX_ITEMS - 1);
      // one more fits exactly
      expect((await begin(sara, file, [{ name: 'one-more.txt' }, ...Array.from({ length: REVIEW_MAX_ITEMS - 1 }, (_, i) => ({ name: `f${i}.txt` }))])).ok).toBe(true);
    });

    it('is a new review when the file was replaced, and the old notes are gone', async () => {
      const sara = await owner('changed');
      const file = await fileOf(sara);
      const first = await begin(sara, file);
      if (!first.ok) throw new Error('no review');
      await recordItem(sara.brickId, sara.id, first.review.id, { name: 'Supplier-A contract.docx', state: 'reviewed', note: 'old note' });
      await endReview(sara.brickId, sara.id, first.review.id, 'you_stopped');
      await prisma.botFile.update({ where: { id: file.id }, data: { fileId: `${randomUUID()}.zip`, sizeBytes: 2_500_000 } });
      expect(await findReview(sara.brickId, sara.id, { reviewId: first.review.id })).toMatchObject({ ok: true, file: 'changed' });
      const again = await begin(sara, file);
      expect(again).toMatchObject({ ok: true, resumed: false, review: { reviewed: 0, found: 5 } });
      expect(again.ok && again.review.id).not.toBe(first.review.id);
      expect(await prisma.fileReviewItem.count({ where: { reviewId: first.review.id } })).toBe(0);
      expect(await prisma.fileReview.count({ where: { personId: sara.id } })).toBe(1);
    });

    it('asked again after a finished review, starts a new one', async () => {
      const sara = await owner('finished-again');
      const file = await fileOf(sara);
      const first = await begin(sara, file, [{ name: 'a.txt' }]);
      if (!first.ok) throw new Error('no review');
      await recordItem(sara.brickId, sara.id, first.review.id, { name: 'a.txt', state: 'reviewed', note: 'fine' });
      await endReview(sara.brickId, sara.id, first.review.id);
      const again = await begin(sara, file, [{ name: 'a.txt' }]);
      expect(again).toMatchObject({ ok: true, resumed: false, review: { reviewed: 0 } });
    });
  });

  describe('looking again', () => {
    it('says the file is the same one, and when it is gone or no longer theirs', async () => {
      const sara = await owner('look');
      const file = await fileOf(sara);
      const first = await begin(sara, file);
      if (!first.ok) throw new Error('no review');
      expect(await findReview(sara.brickId, sara.id, { ref: `f${file.number}` })).toMatchObject({ ok: true, file: 'same', review: { id: first.review.id } });
      await prisma.botFile.update({ where: { id: file.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect(await findReview(sara.brickId, sara.id, { reviewId: first.review.id })).toEqual({ ok: false, reason: 'file_gone' });
      await prisma.botFile.update({ where: { id: file.id }, data: { expiresAt: null, ownerId: null } });
      expect(await findReview(sara.brickId, sara.id, { reviewId: first.review.id })).toEqual({ ok: false, reason: 'file_not_yours' });
      expect(await findReview(sara.brickId, sara.id, { ref: 'nope' })).toEqual({ ok: false, reason: 'bad_input' });
    });

    it('signs a file by its record, so another place or size is another file', () => {
      const base = { id: 'x', name: 'a.zip', bytes: 5, store: { bucket: 'b', fileId: '1' } };
      expect(signatureOf(base)).toBe(signatureOf({ ...base }));
      expect(signatureOf({ ...base, bytes: 6 })).not.toBe(signatureOf(base));
      expect(signatureOf({ ...base, store: { url: 'https://x.test/a' } })).not.toBe(signatureOf(base));
      expect(signatureOf(base)).toHaveLength(64);
    });
  });

  describe('going away', () => {
    it('removes the review, its files and every note with the file (Forget removes the person’s files the same way)', async () => {
      const sara = await owner('forget');
      const file = await fileOf(sara);
      const begun = await begin(sara, file);
      if (!begun.ok) throw new Error('no review');
      await recordItem(sara.brickId, sara.id, begun.review.id, { name: 'Supplier-A contract.docx', state: 'reviewed', note: 'private words' });
      await prisma.botFile.deleteMany({ where: { id: file.id } });
      expect(await prisma.fileReview.count({ where: { botId: sara.brickId } })).toBe(0);
      expect(await prisma.fileReviewItem.count({ where: { reviewId: begun.review.id } })).toBe(0);
    });

    it('goes with the person’s own Forget everything (their notes only, the file stays)', async () => {
      const sara = await owner('forgetme');
      const ben = await owner('forgetben');
      const file = await fileOf(sara);
      const benFile = await fileOf(ben);
      const mine = await begin(sara, file);
      const his = await begin(ben, benFile);
      if (!mine.ok || !his.ok) throw new Error('no review');
      await recordItem(sara.brickId, sara.id, mine.review.id, { name: 'Supplier-A contract.docx', state: 'reviewed', note: '3 problems', findings: 3 });
      const who = await rememberingOf(sara.id);
      await forgetMyEverything(sara.brickId, who!);
      expect(await prisma.fileReview.count({ where: { personId: sara.id } })).toBe(0);
      expect(await prisma.fileReviewItem.count({ where: { reviewId: mine.review.id } })).toBe(0);
      expect(await prisma.botFile.count({ where: { id: file.id } })).toBe(1);
      // somebody else's review, on the same Brick or another, is not touched
      expect(await prisma.fileReview.count({ where: { personId: ben.id } })).toBe(1);
    });

    it('goes with the Brick', async () => {
      const sara = await owner('brick-gone');
      const file = await fileOf(sara);
      const begun = await begin(sara, file);
      if (!begun.ok) throw new Error('no review');
      await prisma.bot.delete({ where: { id: sara.brickId } });
      expect(await prisma.fileReviewItem.count({ where: { reviewId: begun.review.id } })).toBe(0);
    });
  });

  describe('review fixes (CodeRabbit on #1095)', () => {
    it('two names that only read alike once cleaned are two members: one is never dropped for the other, and a note goes to the one it was written for', async () => {
      const sara = await owner('alike');
      const file = await fileOf(sara);
      const begun = await begin(sara, file, [{ name: 'a  b.txt' }, { name: 'a b.txt' }, { name: 'a  b.txt' }]);
      if (!begun.ok) throw new Error('no review');
      // the exact same name twice is one member; the two that read alike are two
      expect(begun.review).toMatchObject({ found: 2 });
      const id = begun.review.id;
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'a  b.txt', state: 'reviewed', note: 'the one with two spaces' })).toMatchObject({ ok: true, review: { reviewed: 1 } });
      const rows = await prisma.fileReviewItem.findMany({ where: { reviewId: id }, orderBy: { ordinal: 'asc' } });
      expect(rows.map((row) => [row.state, row.note])).toEqual([['reviewed', 'the one with two spaces'], ['pending', null]]);
      // finishing needs both
      expect(await endReview(sara.brickId, sara.id, id)).toMatchObject({ ok: true, review: { status: 'stopped', notYet: ['a b.txt'] } });
      // a review that carries on keeps its two, and a name that is the same as one of them adds nothing
      const again = await begin(sara, file, [{ name: 'a  b.txt' }, { name: 'a b.txt' }]);
      expect(again).toMatchObject({ ok: true, resumed: true, review: { found: 2, reviewed: 1 } });
      // a third that reads alike is a third member
      const third = await begin(sara, file, [{ name: 'a  b.txt' }, { name: 'a\tb.txt' }]);
      expect(third).toMatchObject({ ok: true, resumed: true, review: { found: 3 } });
      // a name as it is shown finds its member when only one reads so
      const shown = await recordItem(sara.brickId, sara.id, id, { name: 'a b.txt', state: 'reviewed', note: 'plain' });
      expect(shown).toMatchObject({ ok: true });
    });

    it('a review made before the key was the listed name’s hash carries on without a second member for the same name', async () => {
      const sara = await owner('legacy');
      const file = await fileOf(sara);
      const begun = await begin(sara, file, [{ name: 'a  b.txt' }, { name: 'c.txt' }]);
      if (!begun.ok) throw new Error('no review');
      const id = begun.review.id;
      // as the rows were before: the key is the hash of the stored (cleaned) name, and they are marked so
      const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
      await prisma.fileReviewItem.updateMany({ where: { reviewId: id, name: 'a b.txt' }, data: { key: hash('a b.txt'), legacyKey: true } });
      await prisma.fileReviewItem.updateMany({ where: { reviewId: id, name: 'c.txt' }, data: { key: hash('c.txt'), legacyKey: true } });
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'a  b.txt', state: 'reviewed', note: 'two spaces' })).toMatchObject({ ok: true, review: { reviewed: 1 } });
      await endReview(sara.brickId, sara.id, id);
      // listed again as the Brick lists it now: both are the members it already holds
      const again = await begin(sara, file, [{ name: 'a  b.txt' }, { name: 'c.txt' }]);
      expect(again).toMatchObject({ ok: true, resumed: true, skippedAlreadyReviewed: 1, review: { found: 2, reviewed: 1 } });
      // a second name that reads alike is still a new member (one row is matched once only)
      const more = await begin(sara, file, [{ name: 'a  b.txt' }, { name: 'a b.txt' }, { name: 'c.txt' }]);
      expect(more).toMatchObject({ ok: true, resumed: true, review: { found: 3 } });
    });

    it('a legacy member that resumes keeps its note on its own spelling when another spelling is listed later (CodeRabbit round 12)', async () => {
      const sara = await owner('legacybind');
      const file = await fileOf(sara);
      const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
      const begun = await begin(sara, file, [{ name: 'a  b.txt' }, { name: 'z.txt' }]);
      if (!begun.ok) throw new Error('no review');
      const id = begun.review.id;
      await prisma.fileReviewItem.updateMany({ where: { reviewId: id, name: 'a b.txt' }, data: { key: hash('a b.txt'), legacyKey: true } });
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'a  b.txt', state: 'reviewed', note: 'two spaces' })).toMatchObject({ ok: true });
      await endReview(sara.brickId, sara.id, id);
      // it resumes under its own spelling: its exact-name key is saved
      expect(await begin(sara, file, [{ name: 'a  b.txt' }, { name: 'z.txt' }])).toMatchObject({ ok: true, resumed: true, review: { found: 2, reviewed: 1 } });
      expect(await prisma.fileReviewItem.findFirstOrThrow({ where: { reviewId: id, name: 'a b.txt' } })).toMatchObject({ key: hash('a  b.txt'), legacyKey: false, note: 'two spaces' });
      // another spelling is listed later: it is a new member, and the note stays where it was
      expect(await begin(sara, file, [{ name: 'a  b.txt' }, { name: 'a b.txt' }, { name: 'z.txt' }])).toMatchObject({ ok: true, resumed: true, review: { found: 3, reviewed: 1 } });
      expect(await prisma.fileReviewItem.findFirstOrThrow({ where: { reviewId: id, key: hash('a  b.txt') } })).toMatchObject({ state: 'reviewed', note: 'two spaces' });
      expect(await prisma.fileReviewItem.findFirstOrThrow({ where: { reviewId: id, key: hash('a b.txt') } })).toMatchObject({ state: 'pending', note: null });
    });

    it('a row made between the two key rules (marked legacy, but keyed by the name as listed) is matched by its exact name and resumes (CodeRabbit round 13)', async () => {
      const sara = await owner('rawkeyed');
      const file = await fileOf(sara);
      const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
      const begun = await begin(sara, file, [{ name: 'a  b.txt' }, { name: 'z.txt' }]);
      if (!begun.ok) throw new Error('no review');
      const id = begun.review.id;
      // What the migration did to every row that existed: marked them, and left their keys (the hash of the listed name) as they were
      await prisma.fileReviewItem.updateMany({ where: { reviewId: id }, data: { legacyKey: true } });
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'a  b.txt', state: 'reviewed', note: 'two spaces' })).toMatchObject({ ok: true });
      await endReview(sara.brickId, sara.id, id);
      const again = await begin(sara, file, [{ name: 'a  b.txt' }, { name: 'z.txt' }]);
      expect(again).toMatchObject({ ok: true, resumed: true, skippedAlreadyReviewed: 1, review: { found: 2, reviewed: 1 } });
      const rows = await prisma.fileReviewItem.findMany({ where: { reviewId: id } });
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.key === hash('a  b.txt'))).toMatchObject({ state: 'reviewed', note: 'two spaces' });
    });

    it('a legacy row that two listed spellings could be is no member’s note: both are to be reviewed (CodeRabbit round 12)', async () => {
      const sara = await owner('legacyambiguous');
      const file = await fileOf(sara);
      const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
      const begun = await begin(sara, file, [{ name: 'a  b.txt' }, { name: 'c.txt' }, { name: 'z.txt' }]);
      if (!begun.ok) throw new Error('no review');
      const id = begun.review.id;
      await prisma.fileReviewItem.updateMany({ where: { reviewId: id, name: 'a b.txt' }, data: { key: hash('a b.txt'), legacyKey: true } });
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'a  b.txt', state: 'reviewed', note: 'two spaces' })).toMatchObject({ ok: true });
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'c.txt', state: 'reviewed', note: 'plain' })).toMatchObject({ ok: true });
      await endReview(sara.brickId, sara.id, id);
      const again = await begin(sara, file, [{ name: 'a  b.txt' }, { name: 'a b.txt' }, { name: 'c.txt' }, { name: 'z.txt' }]);
      expect(again).toMatchObject({ ok: true, resumed: true, skippedAlreadyReviewed: 1, review: { found: 4, reviewed: 1 } });
      const rows = await prisma.fileReviewItem.findMany({ where: { reviewId: id }, orderBy: { ordinal: 'asc' } });
      expect(rows.filter((row) => row.name === 'a b.txt').map((row) => [row.state, row.note, row.legacyKey])).toEqual([
        ['pending', null, false],
        ['pending', null, false],
      ]);
      expect(rows.find((row) => row.name === 'c.txt')).toMatchObject({ state: 'reviewed', note: 'plain' });
    });

    it('an unlisted spelling never writes into a legacy row that another row reads like (CodeRabbit round 12); with one such row it still finds it', async () => {
      const sara = await owner('legacyalike');
      const file = await fileOf(sara);
      const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
      const begun = await begin(sara, file, [{ name: 'a  b.txt' }, { name: 'a b.txt' }]);
      if (!begun.ok) throw new Error('no review');
      const id = begun.review.id;
      // the row of `a b.txt` as it was made before (the hash of the cleaned name, marked)
      await prisma.fileReviewItem.updateMany({ where: { reviewId: id, key: hash('a b.txt') }, data: { legacyKey: true } });
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'a\tb.txt', state: 'reviewed', note: 'tab' })).toEqual({ ok: false, reason: 'unknown_item' });
      expect(await prisma.fileReviewItem.count({ where: { reviewId: id, note: { not: null } } })).toBe(0);
      // one row that reads so is that member
      await prisma.fileReviewItem.deleteMany({ where: { reviewId: id, key: hash('a  b.txt') } });
      expect(await recordItem(sara.brickId, sara.id, id, { name: 'a\tb.txt', state: 'reviewed', note: 'tab' })).toMatchObject({ ok: true });
    });

    it('a review is not begun while the person’s own Forget is still going on, and is once the bot server reports it dropped', async () => {
      const sara = await owner('forgetting');
      const file = await fileOf(sara);
      const who = await rememberingOf(sara.id);
      await forgetMyEverything(sara.brickId, who!);
      expect(await begin(sara, file)).toEqual({ ok: false, reason: 'forgetting' });
      expect(await prisma.fileReview.count({ where: { personId: sara.id } })).toBe(0);
      // the bot server reported it dropped them: a review they ask for now is a new one
      await prisma.botMemoryForget.deleteMany({ where: { botId: sara.brickId } });
      expect(await begin(sara, file)).toMatchObject({ ok: true, resumed: false });
    });

    it('a Forget that comes while a review is being begun waits for it and takes it out; a begin that comes after the Forget is refused', async () => {
      const sara = await owner('forgetrace');
      const file = await fileOf(sara);
      const who = await rememberingOf(sara.id);
      // the review is begun, and the person's Forget is pressed right after the file was looked at (inside begin's own wait)
      const original = prisma.botFile.findUnique.bind(prisma.botFile);
      const spy = jest.spyOn(prisma.botFile, 'findUnique').mockImplementationOnce(((args: never) => original(args).then(async (row) => { await forgetMyEverything(sara.brickId, who!); return row; })) as never);
      let answer;
      try {
        answer = await begin(sara, file);
      } finally {
        spy.mockRestore();
      }
      expect(answer).toEqual({ ok: false, reason: 'forgetting' });
      expect(await prisma.fileReview.count({ where: { personId: sara.id } })).toBe(0);
      // the other order: the review is made, then the Forget takes it
      const ben = await owner('forgetafter');
      const benFile = await fileOf(ben);
      expect(await begin(ben, benFile)).toMatchObject({ ok: true });
      await forgetMyEverything(ben.brickId, (await rememberingOf(ben.id))!);
      expect(await prisma.fileReview.count({ where: { personId: ben.id } })).toBe(0);
    });

    it('ending waits for a members list being added: a review that gained a file is never written as finished', async () => {
      const sara = await owner('endrace');
      const file = await fileOf(sara);
      const begun = await begin(sara, file, [{ name: 'a.txt' }]);
      if (!begun.ok) throw new Error('no review');
      const id = begun.review.id;
      await recordItem(sara.brickId, sara.id, id, { name: 'a.txt', state: 'reviewed', note: 'ok' });
      // a carrying on holds the review's row and adds a member; the end is asked while it holds it
      let ended: Awaited<ReturnType<typeof endReview>> | null = null;
      let asked: Promise<unknown> = Promise.resolve();
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM file_reviews WHERE id = ${id} FOR UPDATE`;
        asked = endReview(sara.brickId, sara.id, id).then((answer) => (ended = answer));
        await new Promise((resolve) => setTimeout(resolve, 300));
        // not answered yet: it waits for the row
        expect(ended).toBeNull();
        await tx.fileReviewItem.create({ data: { reviewId: id, ordinal: 1, key: 'k'.repeat(64), name: 'b.txt', state: 'pending' } });
      });
      // after the commit (never while the lock is held) the end is awaited itself
      await asked;
      expect(ended).toMatchObject({ ok: true, review: { status: 'stopped', notYet: ['b.txt'] } });
      expect((await prisma.fileReview.findUniqueOrThrow({ where: { id } })).status).toBe('stopped');
    });
  });

  describe('the routes', () => {
    const call = (sara: Owner, path: string, method: string, body?: unknown) =>
      new NextRequest(`http://orbit.test/api/bots/${sara.brickId}/file-reviews${path}`, { method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) });
    const ORIGIN = { kind: 'dm', ref: CHAT };
    const paramsOf = (sara: Owner) => ({ params: Promise.resolve({ id: sara.brickId }) });
    const paramsFor = (sara: Owner, reviewId: string) => ({ params: Promise.resolve({ id: sara.brickId, reviewId }) });

    it('begin, keep a note, read it back, end it', async () => {
      const sara = await owner('routes');
      const file = await fileOf(sara);
      const began = await (await BEGIN(call(sara, '', 'POST', { userId: sara.uuid, origin: ORIGIN, file: `f${file.number}`, title: 'Review review-pack.zip', members: MEMBERS }), paramsOf(sara))).json();
      expect(began).toMatchObject({ ok: true, resumed: false, review: { found: 5, readHere: 3, reviewed: 0 } });
      const id = began.review.id;
      const kept = await (await KEEP(call(sara, `/${id}`, 'POST', { userId: sara.uuid, origin: ORIGIN, action: 'item', name: 'Prices 2026.xlsx', state: 'reviewed', note: 'Tab Q3 is empty', findings: 1 }), paramsFor(sara, id))).json();
      expect(kept).toMatchObject({ ok: true, review: { reviewed: 1, findings: 1 } });
      const placed = await (await KEEP(call(sara, `/${id}`, 'POST', { userId: sara.uuid, origin: ORIGIN, action: 'item', name: 'Prices 2026.xlsx', state: 'reviewed', problems: [{ text: 'Tab Q3 is empty', tab: 3 }] }), paramsFor(sara, id))).json();
      expect(placed.review.items[2]).toMatchObject({ findings: 1, problems: [{ text: 'Tab Q3 is empty', tab: 3, page: null }] });
      expect((await KEEP(call(sara, `/${id}`, 'POST', { userId: sara.uuid, origin: ORIGIN, action: 'item', name: 'Prices 2026.xlsx', state: 'reviewed', problems: [{ text: 'x', page: -1 }] }), paramsFor(sara, id))).status).toBe(400);
      const read = await (await READ(call(sara, `/${id}?userId=${sara.uuid}&origin=dm`, 'GET'), paramsFor(sara, id))).json();
      expect(read).toMatchObject({ ok: true, file: 'same', review: { id } });
      const looked = await (await LOOK(call(sara, `?userId=${sara.uuid}&origin=dm&file=f${file.number}`, 'GET'), paramsOf(sara))).json();
      expect(looked).toMatchObject({ ok: true, review: { id } });
      const ended = await (await KEEP(call(sara, `/${id}`, 'POST', { userId: sara.uuid, origin: ORIGIN, action: 'end', reason: 'you_stopped' }), paramsFor(sara, id))).json();
      expect(ended).toMatchObject({ ok: true, review: { status: 'stopped', stopReason: 'you_stopped', notYet: ['Supplier-A contract.docx', 'Supplier-B contract.docx'] } });
    });

    it('refuses strangers, guests, odd bodies and someone else’s review, each in its own status', async () => {
      const sara = await owner('routes-refuse');
      const omar = await owner('routes-other');
      const file = await fileOf(sara);
      const good = { userId: sara.uuid, origin: ORIGIN, file: `f${file.number}`, title: 'x', members: MEMBERS };
      expect((await BEGIN(call(sara, '', 'POST', { ...good, extra: 1 }), paramsOf(sara))).status).toBe(400);
      expect((await BEGIN(call(sara, '', 'POST', { ...good, userId: 'nobody-here', isGuest: true }), paramsOf(sara))).status).toBe(409);
      expect((await BEGIN(call(omar, '', 'POST', { ...good, userId: omar.uuid }), paramsOf(omar))).status).toBe(404);
      const began = await (await BEGIN(call(sara, '', 'POST', good), paramsOf(sara))).json();
      const id = began.review.id;
      expect((await KEEP(call(omar, `/${id}`, 'POST', { userId: omar.uuid, origin: ORIGIN, action: 'end' }), paramsFor(omar, id))).status).toBe(404);
      expect((await KEEP(call(sara, `/${id}`, 'POST', { userId: sara.uuid, origin: ORIGIN, action: 'item', name: 'Invented.docx', state: 'reviewed' }), paramsFor(sara, id))).status).toBe(409);
      expect((await KEEP(call(sara, `/${id}`, 'POST', { userId: sara.uuid, origin: ORIGIN, action: 'item', name: 'Prices 2026.xlsx', state: 'reviewed', note: 'x'.repeat(5000) }), paramsFor(sara, id))).status).toBe(400);
      expect((await READ(call(omar, `/${id}?userId=${omar.uuid}&origin=dm`, 'GET'), paramsFor(omar, id))).status).toBe(404);
    });
    it('is only for the Brick’s owner: a stranger who sent a file to this Brick starts no review, keeps no note and reads nothing', async () => {
      const sara = await owner('gate-owner');
      const ben = await owner('gate-stranger');
      // ben sent his own file to sara's Brick in a direct chat
      const his = await fileOf(sara, { ownerId: ben.id });
      const stranger = { userId: ben.uuid, origin: ORIGIN, file: `f${his.number}`, title: 'x', members: MEMBERS };
      const refused = await BEGIN(call(sara, '', 'POST', stranger), paramsOf(sara));
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ ok: false, reason: 'not_owner' });
      expect(await prisma.fileReview.count({ where: { personId: ben.id } })).toBe(0);
      // a review that exists (made by the owner) is not kept or read by him either
      const mine = await fileOf(sara);
      const began = await (await BEGIN(call(sara, '', 'POST', { userId: sara.uuid, origin: ORIGIN, file: `f${mine.number}`, title: 'x', members: MEMBERS }), paramsOf(sara))).json();
      const id = began.review.id;
      expect(await (await KEEP(call(sara, `/${id}`, 'POST', { userId: ben.uuid, origin: ORIGIN, action: 'end' }), paramsFor(sara, id))).json()).toEqual({ ok: false, reason: 'not_owner' });
      expect(await (await READ(call(sara, `/${id}?userId=${ben.uuid}&origin=dm`, 'GET'), paramsFor(sara, id))).json()).toEqual({ ok: false, reason: 'not_owner' });
      expect(await (await LOOK(call(sara, `?userId=${ben.uuid}&origin=dm&file=f${his.number}`, 'GET'), paramsOf(sara))).json()).toEqual({ ok: false, reason: 'not_owner' });
    });

    it('is only from the person’s direct chat: no origin (or another kind) is refused on every call, and nothing is kept', async () => {
      const sara = await owner('gate-dm');
      const file = await fileOf(sara);
      const body = { userId: sara.uuid, file: `f${file.number}`, title: 'x', members: MEMBERS };
      for (const origin of [undefined, { kind: 'nearby', ref: 'room' }]) {
        const refused = await BEGIN(call(sara, '', 'POST', { ...body, ...(origin ? { origin } : {}) }), paramsOf(sara));
        // an origin of another kind is not even a valid body; none is refused as not a direct chat
        expect([400, 409]).toContain(refused.status);
      }
      expect(await (await BEGIN(call(sara, '', 'POST', body), paramsOf(sara))).json()).toEqual({ ok: false, reason: 'file_not_dm' });
      expect(await prisma.fileReview.count({ where: { personId: sara.id } })).toBe(0);
      const began = await (await BEGIN(call(sara, '', 'POST', { ...body, origin: ORIGIN }), paramsOf(sara))).json();
      const id = began.review.id;
      expect(await (await KEEP(call(sara, `/${id}`, 'POST', { userId: sara.uuid, action: 'end' }), paramsFor(sara, id))).json()).toEqual({ ok: false, reason: 'file_not_dm' });
      expect(await (await READ(call(sara, `/${id}?userId=${sara.uuid}`, 'GET'), paramsFor(sara, id))).json()).toEqual({ ok: false, reason: 'file_not_dm' });
      expect(await (await LOOK(call(sara, `?userId=${sara.uuid}&file=f${file.number}`, 'GET'), paramsOf(sara))).json()).toEqual({ ok: false, reason: 'file_not_dm' });
    });
  });
});

describe('text cut in the middle of an emoji', () => {
  it('loses the half, not the whole note: a lone surrogate is never written', () => {
    expect(noteOf('price list 😀'.slice(0, 12))).toBe('price list');
    expect(noteOf('ok 😀 fine')).toBe('ok 😀 fine');
    expect(itemNameOf('a😀.pdf'.slice(0, 2))).toBe('a');
  });
});
