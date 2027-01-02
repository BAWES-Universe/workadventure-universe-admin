/**
 * The Drive (approved items 28 and 36), against a real database: what a person's Drive holds and who may see it, deleted files kept 30 days and
 * put back, extra copies, building leftovers (never turning a computer on), the amount a super admin types and Get more. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/drive-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { addFile, keepFingerprint } from '@/lib/bot-files';
import { deleteSentFile, listBrickFiles, pendingFileRemovals } from '@/lib/brick-files';
import { getServerLimits, saveServerLimits } from '@/lib/bot-limits';
import { setCopySourceForTests } from '@/lib/computer-browse';
import { driveRoomCheck } from '@/lib/drive-room';
import { copiesSize, removeCopies } from '@/lib/drive';
import { purgeOldTrash, emptyTrash, restoreFile, trashSize } from '@/lib/drive-trash';
import { driveUsage } from '@/lib/drive-usage';
import { storedPlayerId } from '@/lib/player-id';
import { GET as drive } from '@/app/api/bricks/drive/route';
import { GET as clearable, POST as clear } from '@/app/api/bricks/drive/clear/route';
import { GET as bin, POST as binAct } from '@/app/api/bricks/drive/trash/route';
import { POST as more } from '@/app/api/bricks/drive/more/route';
import { PUT as give } from '@/app/api/admin/users/[id]/drive/route';
import { memoryCopies, rawTar } from '../helpers/computer-home';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const session = getSessionUser as jest.Mock;
const tag = randomUUID().slice(0, 8);
const people: Record<string, { id: string; uuid: string; email: string }> = {};
let brickId = '';
let otherId = '';
const copies = memoryCopies();
const hash = (letter: string) => letter.repeat(64);

type Who = 'sara' | 'omar' | 'root';
function signIn(who: Who | null) {
  session.mockResolvedValue(who ? { id: people[who].id, uuid: people[who].uuid, email: people[who].email, name: who, tags: [], isSuperAdmin: who === 'root' } : null);
}
const url = (path: string) => `http://localhost/api/bricks/drive${path}`;
const posted = (path: string, body: unknown) => new NextRequest(url(path), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function overview(who: Who, query = '') {
  signIn(who);
  const answer = await drive(new NextRequest(url(query)));
  return answer.json();
}

async function sent(who: Who, bot: string, name: string, sizeBytes: number, sha256: string | null = null, fileId = `${randomUUID()}.pdf`) {
  const { file } = await addFile({ botId: bot, person: { signedIn: true, identifier: people[who].uuid, name: who }, chat: { kind: 'dm', ref: `dm-${who}` }, source: 'person', kind: 'document', name, sizeBytes, store: { bucket: 'chat', fileId } });
  if (sha256) await keepFingerprint({ botId: bot, person: { signedIn: true, identifier: people[who].uuid, name: who }, chat: { kind: 'dm', ref: `dm-${who}` }, ref: file.ref, sha256 });
  return (await prisma.botFile.findFirstOrThrow({ where: { botId: bot, name: file.name }, orderBy: { createdAt: 'desc' } })).id;
}

run('the Drive', () => {
  let limitsBefore = 0;
  beforeAll(async () => {
    for (const who of ['sara', 'omar', 'root']) {
      const user = await prisma.user.create({ data: { uuid: randomUUID(), email: `${who}-${tag}@example.test`, name: who, isGuest: false } });
      people[who] = { id: user.id, uuid: user.uuid, email: user.email as string };
    }
    brickId = (await createBrick({ ownerId: people.sara.id, name: `Scout ${tag}` })).id;
    otherId = (await createBrick({ ownerId: people.omar.id, name: `Nora ${tag}` })).id;
    limitsBefore = (await getServerLimits()).files.drive;
    setCopySourceForTests(copies.source);
  });

  afterAll(async () => {
    setCopySourceForTests(null);
    await saveServerLimits({ files: { drive: limitsBefore } }, people.root.id);
    await prisma.bot.deleteMany({ where: { ownerId: { in: Object.values(people).map((p) => p.id) } } });
    await prisma.meterRequest.deleteMany({ where: { personId: { in: Object.values(people).map((p) => p.id) } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(people).map((p) => p.id) } } });
    await prisma.$disconnect();
  });

  it('holds only the person’s own, counts each stored file once, and shows no limit', async () => {
    await sent('sara', brickId, 'contract.pdf', 1000, hash('a'), '11111111-1111-4111-8111-111111111111.pdf');
    await sent('omar', otherId, 'secret.pdf', 5000);
    const mine = await overview('sara');
    expect(mine.limit).toBeNull();
    expect(mine.used).toBe(1000);
    expect(mine.parts).toEqual({ projects: 0, media: 0, documents: 1000, other: 0 });
    expect(mine.bricks).toEqual([{ id: brickId, name: `Scout ${tag}`, bytes: 1000 }]);
    expect(mine.recent.map((item: { name: string }) => item.name)).toEqual(['contract.pdf']);
    expect((await overview('sara', '?q=secret')).found).toEqual([]);
    expect((await overview('sara', '?q=CONTR')).found).toHaveLength(1);
    signIn(null);
    expect((await drive(new NextRequest(url('')))).status).toBe(401);
  });

  it('keeps a deleted file 30 days, out of the Brick’s reach, and puts it back with its text', async () => {
    const id = await sent('sara', brickId, 'plan.txt', 200);
    await prisma.botFile.update({ where: { id }, data: { textState: 'kept', textChars: 4 } });
    await prisma.botFilePart.create({ data: { botFileId: id, number: 1, start: 0, text: 'plan' } });
    expect(await deleteSentFile(brickId, people.sara.id, id)).toBe(true);
    const files = await listBrickFiles(brickId, people.sara.id, (await getServerLimits()).files);
    expect(files.sent.files.map((file) => file.name)).not.toContain('plan.txt');
    signIn('sara');
    const listed = await (await bin(new NextRequest(url('/trash')))).json();
    expect(listed.files).toMatchObject([{ id, name: 'plan.txt', sizeBytes: 200 }]);
    // Still takes room, and the uploader keeps it
    expect((await overview('sara')).used).toBe(1200);
    expect(await prisma.botFileRemoval.count({ where: { botId: brickId } })).toBe(0);
    // Nobody else sees or restores it
    signIn('omar');
    expect((await (await bin(new NextRequest(url('/trash')))).json()).files).toEqual([]);
    expect((await binAct(posted('/trash', { action: 'restore', id }))).status).toBe(404);
    signIn('sara');
    expect((await binAct(posted('/trash', { action: 'restore', id }))).status).toBe(200);
    expect(await prisma.botFile.findUnique({ where: { id }, select: { textState: true, parts: { select: { text: true } } } })).toEqual({ textState: 'kept', parts: [{ text: 'plan' }] });
  });

  it('releases the stored file when the 30 days pass, not before', async () => {
    const id = await sent('sara', brickId, 'old.txt', 10);
    const then = new Date(Date.now() - 31 * 86_400_000);
    await deleteSentFile(brickId, people.sara.id, id, then);
    expect((await purgeOldTrash(new Date(then.getTime() + 29 * 86_400_000)))).toBe(0);
    expect(await purgeOldTrash()).toBeGreaterThan(0);
    expect(await prisma.botFileRemoval.count({ where: { botId: brickId } })).toBe(1);
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  });

  it('clears deleted files and second copies, keeping one of each', async () => {
    const gone = await sent('sara', brickId, 'gone.pdf', 300);
    await deleteSentFile(brickId, people.sara.id, gone);
    await sent('sara', brickId, 'contract (again).pdf', 1000, hash('a'));
    await sent('sara', brickId, 'unrelated.pdf', 1000, hash('b'));
    signIn('sara');
    const can = await (await clearable(new NextRequest(url('/clear')))).json();
    expect(can.trash).toEqual({ bytes: 300, count: 1 });
    expect(can.copies).toEqual({ bytes: 1000, count: 1 });
    expect((await clear(posted('/clear', {}))).status).toBe(400);
    expect((await clear(posted('/clear', { trash: true, copies: true }))).status).toBe(200);
    const names = (await prisma.botFile.findMany({ where: { botId: brickId }, select: { name: true } })).map((file) => file.name).sort();
    // The newest of the two copies is the one kept
    expect(names).toEqual(['contract (again).pdf', 'plan.txt', 'unrelated.pdf']);
    expect(await prisma.driveTrash.count({ where: { ownerId: people.sara.id } })).toBe(0);
    expect(await prisma.botFileRemoval.count({ where: { botId: brickId } })).toBe(2);
  });

  it('keeps a copy someone else saw under another name, and joins who saw two copies of one name', async () => {
    const seen = async (id: string, by: string[]) => prisma.botFile.update({ where: { id }, data: { seenBy: by } });
    const nearby = await sent('sara', brickId, 'private name.pdf', 500, hash('c'));
    await seen(nearby, [people.sara.uuid, people.omar.uuid]);
    const newest = await sent('sara', brickId, 'other name.pdf', 500, hash('c'));
    await seen(newest, [people.sara.uuid]);
    expect((await copiesSize(people.sara.id)).count).toBe(0);
    await prisma.botFile.update({ where: { id: nearby }, data: { name: 'other name.pdf' } });
    expect(await removeCopies(people.sara.id)).toBe(1);
    expect((await prisma.botFile.findUniqueOrThrow({ where: { id: newest } })).seenBy.sort()).toEqual([people.omar.uuid, people.sara.uuid].sort());
    // It waits in Deleted files like anything else deleted
    expect(await prisma.driveTrash.count({ where: { id: nearby } })).toBe(1);
    await emptyTrash(people.sara.id);
    await prisma.botFile.deleteMany({ where: { id: newest } });
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  });

  it('leaves a second copy alone when clearing it would lose something or let more people read more', async () => {
    const older = await sent('sara', brickId, 'poster.pdf', 500, hash('d'));
    const newer = await sent('sara', brickId, 'poster.pdf', 500, hash('d'));
    const set = (id: string, data: object) => prisma.botFile.update({ where: { id }, data });
    const extra = async () => (await copiesSize(people.sara.id)).count;
    const both = [people.sara.uuid, people.omar.uuid];
    expect(await extra()).toBe(1);
    // Joined, omar would read a caption or a request that was never put in front of them
    await set(older, { seenBy: both });
    await set(newer, { seenBy: [people.sara.uuid], line: 'for my eyes' });
    expect(await extra()).toBe(0);
    await set(newer, { line: null, madePrompt: 'my private request' });
    expect(await extra()).toBe(0);
    // Others saw it in a chat the kept one did not come in
    await set(newer, { madePrompt: null, chatRef: 'dm-elsewhere' });
    expect(await extra()).toBe(0);
    await set(newer, { chatRef: 'dm-sara' });
    expect(await extra()).toBe(1);
    // Only the older one had its text read, or is stored here
    await set(older, { textState: 'kept', textChars: 4 });
    expect(await extra()).toBe(0);
    await set(older, { textState: 'none', textChars: 0 });
    await set(newer, { bucket: null, fileId: null, url: 'https://example.test/poster.pdf' });
    expect(await extra()).toBe(0);
    // Only the older one has a file review
    await set(newer, { bucket: (await prisma.botFile.findUniqueOrThrow({ where: { id: older } })).bucket, fileId: older, url: null });
    expect(await extra()).toBe(1);
    await prisma.fileReview.create({ data: { botId: brickId, personId: people.sara.id, botFileId: older, fileName: 'poster.pdf', fileBytes: 500, fileSig: hash('e'), title: 'Poster' } });
    expect(await extra()).toBe(0);
    await prisma.botFile.deleteMany({ where: { id: { in: [older, newer] } } });
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  });

  it('counts leftovers from the saved copy and asks the computer to clear them when it is next on', async () => {
    await prisma.brickComputer.upsert({
      where: { botId: brickId },
      create: { botId: brickId, provider: 'fake', machine: 'resting', filesBytes: 400, filesSavedAt: new Date() },
      update: { machine: 'resting', filesBytes: 400, filesSavedAt: new Date(), clearLeftoversAt: null },
    });
    copies.save(brickId, rawTar([
      { name: './shop/package.json', data: '{}' },
      { name: './shop/node_modules/a/index.js', data: 'x'.repeat(50) },
      { name: './loose/node_modules/a.js', data: 'y'.repeat(9) },
      { name: './.cache/pip/http/1', data: 'z'.repeat(20) },
      // Removed with its node_modules, so counted with it, hidden as it is
      { name: './shop/node_modules/.bin/run', data: 'w'.repeat(5) },
    ]));
    // Without a whole saved list, how many files the computer holds is not known; its bytes count in the Brick's total
    const listed = await listBrickFiles(brickId, people.sara.id, (await getServerLimits()).files);
    expect(listed.computer).toMatchObject({ files: null, bytes: 400 });
    expect(listed.bytes).toBeGreaterThanOrEqual(400);
    signIn('sara');
    const can = await (await clearable(new NextRequest(url('/clear')))).json();
    expect(can.leftovers).toEqual({ bytes: 75, looking: false, bricks: [{ id: brickId, name: `Scout ${tag}`, bytes: 75 }] });
    const done = await (await clear(posted('/clear', { leftovers: true }))).json();
    expect(done.waiting).toEqual([`Scout ${tag}`]);
    const computer = await prisma.brickComputer.findUniqueOrThrow({ where: { botId: brickId } });
    expect(computer.clearLeftoversAt).not.toBeNull();
    expect(computer.machine).toBe('resting');
  });

  it('looks at every computer at once, so the answer is not held one after another', async () => {
    const second = (await createBrick({ ownerId: people.sara.id, name: `Echo ${tag}` })).id;
    await prisma.brickComputer.create({ data: { botId: second, provider: 'fake', machine: 'resting', filesBytes: 9, filesSavedAt: new Date() } });
    copies.save(second, rawTar([{ name: './app/package.json', data: '{}' }, { name: './app/node_modules/b.js', data: 'v'.repeat(3) }]));
    // The test before asked for the first one to be cleared, which would leave it out
    await prisma.brickComputer.update({ where: { botId: brickId }, data: { clearLeftoversAt: null } });
    let asked = 0;
    let atOnce = 0;
    setCopySourceForTests({
      ...copies.source,
      latest: async (botId) => {
        atOnce = Math.max(atOnce, ++asked);
        await new Promise((done) => setTimeout(done, 50));
        asked--;
        return copies.source.latest(botId);
      },
    });
    try {
      signIn('sara');
      const can = await (await clearable(new NextRequest(url('/clear')))).json();
      expect(atOnce).toBe(2);
      // Biggest first, however the answers came in
      expect(can.leftovers.bricks.map((brick: { id: string }) => brick.id)).toEqual([brickId, second]);
    } finally {
      setCopySourceForTests(copies.source);
      await prisma.bot.delete({ where: { id: second } });
    }
  });

  it('refuses a new upload only once the typed amount is full, and Get more is answered by giving space', async () => {
    expect(await driveRoomCheck(brickId, people.sara.id, 10 ** 12)).toBeNull();
    await saveServerLimits({ files: { drive: 1 } }, people.root.id);
    expect((await overview('sara')).limit).toBe(1024 ** 3);
    await expect(sent('sara', brickId, 'huge.bin', 1024 ** 3)).rejects.toMatchObject({ code: 'drive_full' });
    await sent('sara', brickId, 'small.txt', 5);
    // A file sent without its size is taken only with room for the most it can be measured as
    const unsized = await driveRoomCheck(brickId, people.sara.id, null, new Date());
    expect(await prisma.$transaction((tx) => unsized!(tx))).toBe(true);
    signIn('sara');
    expect((await more(posted('/more', {}))).status).toBe(200);
    expect((await overview('sara')).asked).toBe(true);
    const put = (who: Who, gb: unknown) => {
      signIn(who);
      return give(new NextRequest(`http://localhost/api/admin/users/${people.sara.id}/drive`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ gb }) }), { params: Promise.resolve({ id: people.sara.id }) });
    };
    expect((await put('omar', 5)).status).toBe(403);
    process.env.SUPER_ADMINS = people.root.email;
    expect((await put('root', 0)).status).toBe(400);
    expect((await put('root', 5)).status).toBe(200);
    const after = await overview('sara');
    expect(after.asked).toBe(false);
    expect(after.limit).toBe(5 * 1024 ** 3);
  });

  it('saves who was there under their saved id, also when the upload is checked against a typed amount', async () => {
    await saveServerLimits({ files: { drive: 10 } }, people.root.id);
    const { file } = await addFile({ botId: brickId, person: { signedIn: true, identifier: people.sara.uuid, name: 'sara' }, chat: { kind: 'nearby', ref: 'room' }, others: ['bob@example.test'], source: 'person', kind: 'document', name: 'agenda.pdf', sizeBytes: 3, store: { bucket: 'chat', fileId: `${randomUUID()}.pdf` } });
    const row = await prisma.botFile.findFirstOrThrow({ where: { botId: brickId, name: file.name } });
    expect(row.seenBy).toEqual([people.sara.uuid, storedPlayerId('bob@example.test')]);
  });

  it('puts a deleted file back without a name that was taken off it while the restore waited', async () => {
    const id = await sent('sara', brickId, 'minutes.pdf', 4);
    await prisma.botFile.update({ where: { id }, data: { seenBy: [people.sara.uuid, 'guest-gone'] } });
    expect(await deleteSentFile(brickId, people.sara.id, id)).toBe(true);
    let restoring: Promise<boolean> | undefined;
    // What a Forget does to the entry, held open while the person presses Restore
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE "drive_trash" SET "row" = jsonb_set("row", '{seenBy}', ("row"->'seenBy') - 'guest-gone') WHERE "id" = ${id}`;
      restoring = restoreFile(people.sara.id, id);
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(await restoring).toBe(true);
    expect((await prisma.botFile.findUniqueOrThrow({ where: { id } })).seenBy).toEqual([people.sara.uuid]);
  });

  it('gives a restored file new days to be found when its own ran out while it was deleted', async () => {
    const day = 24 * 60 * 60 * 1000;
    const before = (await getServerLimits()).files.findable;
    await saveServerLimits({ files: { findable: 7 } }, people.root.id);
    try {
      const made = async (name: string) => {
        const id = await sent('sara', brickId, name, 4);
        await prisma.botFile.update({ where: { id }, data: { createdAt: new Date(Date.now() - 6 * day) } });
        const { createdAt } = await prisma.botFile.findUniqueOrThrow({ where: { id } });
        expect(await deleteSentFile(brickId, people.sara.id, id)).toBe(true);
        return { id, createdAt };
      };
      const soon = await made('soon.pdf');
      expect(await restoreFile(people.sara.id, soon.id)).toBe(true);
      expect((await prisma.botFile.findUniqueOrThrow({ where: { id: soon.id } })).createdAt).toEqual(soon.createdAt);
      const late = await made('late.pdf');
      const later = new Date(Date.now() + 3 * day);
      expect(await restoreFile(people.sara.id, late.id, later)).toBe(true);
      expect((await prisma.botFile.findUniqueOrThrow({ where: { id: late.id } })).createdAt).toEqual(later);
    } finally {
      await saveServerLimits({ files: { findable: before } }, people.root.id);
    }
  });

  it('keeps a deleted file when an Orbit from before the Drive asks what to remove', async () => {
    const fileId = `${randomUUID()}.pdf`;
    const mate = (await createBrick({ ownerId: people.sara.id, name: `Mate ${tag}` })).id;
    const first = await sent('sara', brickId, 'shared.pdf', 4, null, fileId);
    const second = await sent('sara', mate, 'shared.pdf', 4, null, fileId);
    // What the older Orbit left waiting when the first of the two was deleted: the second row held the stored file
    await prisma.botFile.delete({ where: { id: first } });
    await prisma.botFileRemoval.deleteMany({ where: { fileId } });
    const queued = await prisma.botFileRemoval.create({ data: { botId: brickId, bucket: 'chat', fileId } });
    expect(await deleteSentFile(mate, people.sara.id, second)).toBe(true);
    // The older Orbit sees no row that names the file and hands it out, knowing nothing of the bin
    await expect(prisma.botFileRemoval.updateMany({ where: { id: { in: [queued.id] }, handedAt: null }, data: { handedAt: new Date() } })).rejects.toThrow(/Deleted files/);
    expect((await prisma.botFileRemoval.findUniqueOrThrow({ where: { id: queued.id } })).handedAt).toBeNull();
    expect((await pendingFileRemovals()).map((one) => one.fileId)).not.toContain(fileId);
    expect(await restoreFile(people.sara.id, second)).toBe(true);
  });

  const twice = (name: string, fileId: string, bytes: number) =>
    [1, 2].map((n) => ({ id: randomUUID(), ownerId: people.sara.id, botId: brickId, name: `${n}-${name}`, kind: 'document', sizeBytes: bytes, bucket: 'chat', fileId, row: {} }));

  let onOmar = 0;
  const onOmars = (data: { name: string; sizeBytes: number; fileId: string; sha256?: string }) =>
    prisma.botFile.create({ data: { botId: otherId, number: 9000 + ++onOmar, ownerId: people.sara.id, source: 'person', kind: 'document', chatKind: 'dm', chatRef: 'dm-sara', bucket: 'chat', seenBy: [people.sara.uuid], ...data } });

  it('counts one stored file once, in Deleted files and in what a second copy frees', async () => {
    const before = (await driveUsage(people.sara.id)).used;
    const binned = (await trashSize(people.sara.id)).bytes;
    const fileId = `${randomUUID()}.pdf`;
    await prisma.driveTrash.createMany({ data: twice('shared.pdf', fileId, 700) });
    expect((await trashSize(people.sara.id)).bytes).toBe(binned + 700);
    expect((await driveUsage(people.sara.id)).used).toBe(before + 700);
    // A file that opens it on someone else's Brick is not in this Drive, so it does not hide what Deleted files keep
    await onOmars({ name: 'shared.pdf', sizeBytes: 700, fileId });
    expect((await driveUsage(people.sara.id)).used).toBe(before + 700);
    await prisma.driveTrash.deleteMany({ where: { fileId } });
    await prisma.botFile.deleteMany({ where: { botId: otherId, fileId } });
  });

  it('never tidies what was sent to someone else’s Brick', async () => {
    const extra = (await copiesSize(people.sara.id)).count;
    // Kept there from when the Brick was open to them
    for (let n = 0; n < 2; n++) await onOmars({ name: 'flyer.pdf', sizeBytes: 100, fileId: `${randomUUID()}.pdf`, sha256: hash('e') });
    expect((await copiesSize(people.sara.id)).count).toBe(extra);
    await removeCopies(people.sara.id);
    expect(await prisma.botFile.count({ where: { botId: otherId, name: 'flyer.pdf' } })).toBe(2);
  });

  it('keeps room for files taken without a size until they are measured', async () => {
    await prisma.user.update({ where: { id: people.sara.id }, data: { driveGb: 1 } });
    const { used } = await driveUsage(people.sara.id);
    // Room for one file of unknown size (25 MB at most), not for two
    await sent('sara', brickId, 'almost.bin', 1024 ** 3 - used - 40 * 1024 * 1024);
    const fits = async () => {
      const check = await driveRoomCheck(brickId, people.sara.id, null, new Date());
      return prisma.$transaction((tx) => check!(tx));
    };
    expect(await fits()).toBe(true);
    await addFile({ botId: brickId, person: { signedIn: true, identifier: people.sara.uuid, name: 'sara' }, chat: { kind: 'dm', ref: 'dm-sara' }, source: 'person', kind: 'document', name: 'unsized.bin', store: { bucket: 'chat', fileId: `${randomUUID()}.bin` } });
    expect(await fits()).toBe(false);
  });
});
