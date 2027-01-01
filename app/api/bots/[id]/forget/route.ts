import type { Prisma } from '@prisma/client';
import { NextRequest, NextResponse } from 'next/server';
import { dropNightNotes } from '@/lib/overnight-notes';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { authorizeBotManager, json } from '@/lib/bot-access-api';
import { isBotHidden } from '@/lib/bot-privacy';
import { botStands } from '@/lib/brick-purge-lock';
import { purgeTrash } from '@/lib/drive-trash';
import { accountOfSaved, addressesLast, addressesStillKept, adoptEmailRows, idsOfAccount, lockPeople, lockForgetNumbers, lockRowMoves } from '@/lib/bot-memory-person';
import { currentIdOf, earlierIdOf, isSetAsideId, storedPlayerId } from '@/lib/player-id';
import { forgetFilesWhere, nextFileNumber } from '@/lib/bot-files';
import { deleteFileRowsIn, inStoredDeletes } from '@/lib/brick-files';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

const bodySchema = z.union([
  /** One person, by the id the privacy list gave. */
  z.object({ memoryId: z.number().int().positive() }).strict(),
  z.object({ everyone: z.literal(true) }).strict(),
]);

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * POST /api/bots/:id/forget
 * Hide bot conversations (#435): make a hidden bot forget one person or everyone. Body: { memoryId } or { everyone: true }.
 *
 * The saved rows go now. The bot server also holds what it remembers in memory and saves a person again whenever they
 * talk to the bot, so a forget row is left too: the bot server hears it within 30 seconds (its privacy check, see
 * app/api/bots/[id]/privacy/route.ts) and drops these people, and a save that still carries one is skipped (see the
 * memory save in app/api/bots/memory/[id]/route.ts). The bot has truly forgotten within about 30 seconds. The row
 * stays until the bot server reports it dropped these people (app/api/bots/memory/[id]/forgotten/route.ts, #493).
 *
 * The files the bot kept for these people go too (game #1508): what they sent it and what it sent them, with the text kept
 * from them, and that they were there when someone else's file was put in a chat (game #1993). Their artifacts stay:
 * those have their own delete.
 *
 * Only for a bot that hides its conversations: a manager who can read them uses the usual cleanup.
 *
 * A Forget takes everything there is of the person when it runs, so one sent twice, or beside their own Forget, also takes
 * what arrived in between.
 *
 * Auth: whoever manages the bot.
 */
/** Forget leaves nothing to put back: the matching deleted files are removed for good. */
async function forgetTrash(where: Prisma.DriveTrashWhereInput): Promise<void> {
  while ((await purgeTrash(where)) > 0);
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const auth = await authorizeBotManager(request, id, { adminTokenReads: false });
    if (auth.response) return auth.response;

    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json(request, { error: 'Invalid request data', details: parsed.error.issues }, 400);

    if (!(await isBotHidden(id))) {
      return json(request, { error: 'Forget is for Bricks whose chat telemetry is off.' }, 409);
    }

    // The mark, the memory and the files go together or not at all: a step that fails leaves everything, the button too
    if ('everyone' in parsed.data) {
      // Before the rest, so a try that stops here can be made again; and after it, for what was deleted meanwhile
      await forgetTrash({ botId: id });
      const files = forgetFilesWhere(id, 'everyone');
      const locks = async (tx: Prisma.TransactionClient) => {
        await lockRowMoves(tx, id);
        await lockForgetNumbers(tx, id);
      };
      const deleted = await inStoredDeletes(async (tx) => {
        // A Brick deleted a moment ago gets no Forget. After the turn with the deletes, as a delete takes it before the Brick
        if (!(await botStands(tx, id))) return null;
        await tx.botMemoryForget.create({ data: { botId: id, userUuid: null } });
        const rows = await tx.botsMemory.deleteMany({ where: { botId: id } });
        await deleteFileRowsIn(tx, files);
        // Again with the counter held, for one that was being added: it is written by now, or will see the mark. The first
        // look takes out all the others, so the counter is not held for long
        await nextFileNumber(tx, id);
        await deleteFileRowsIn(tx, files);
        // and the notes its nights wrote from those chats, and how its owner likes things done (universe-ux #135)
        await dropNightNotes(tx, id, 'everyone');
        await tx.brickCorrection.deleteMany({ where: { botId: id } });
        return rows.count;
      }, { first: locks });
      if (deleted === null) return json(request, { error: 'Brick not found' }, 404);
      await forgetTrash({ botId: id });
      return json(request, { forgotten: deleted, everyone: true });
    }

    const person = await prisma.botsMemory.findFirst({ where: { id: parsed.data.memoryId, botId: id }, select: { id: true, userUuid: true, userId: true } });
    if (!person) return json(request, { error: 'The Brick does not remember that person.' }, 404);
    // A row the release before #505 left under their email is moved first, so the Forget is of the person, not of one row.
    // The picked row keeps its number, so a request cut off here can be sent again
    const movedAs = await adoptEmailRows(id, person.id);
    // Read again: the move may have changed the id the picked row is kept under
    const still = await prisma.botsMemory.findFirst({ where: { id: person.id }, select: { userUuid: true, userId: true } });
    const pickedAs = still?.userUuid ?? person.userUuid;
    // Whose the picked row is, as it was when picked (or as the move above made it), and never changed after. A save by
    // whoever signs in with the address since can put their name on the row, and they were not picked: a row that names no
    // account is forgotten as that row, with what names nobody, and never as an account
    const pickedUserId = person.userId ?? movedAs ?? null;
    const who = storedPlayerId(currentIdOf(pickedAs));
    const history = earlierIdOf(who);
    // Their deleted files of this Brick go too, for good. Only an account has a Drive, so only a picked account has any.
    // Before the memory goes (a try that stops here can be made again: the person is still listed)
    if (pickedUserId) await forgetTrash({ botId: id, ownerId: pickedUserId });
    // Who the person is: their account, where the picked row named one, and every name it goes by
    const identify = async (tx: Prisma.TransactionClient) => {
      const now = await tx.botsMemory.findFirst({ where: { id: person.id }, select: { userUuid: true, userId: true } });
      const ownerId = pickedUserId;
      const gone = !now && !ownerId;
      const account = ownerId ? await tx.user.findUnique({ where: { id: ownerId }, select: { email: true, uuid: true } }) : null;
      // Their address too, where the release before #505 may know them by it: what it wrote under it since the move above
      // goes as well, and a save it finishes after this checks for that name
      const own = [account?.email, account?.uuid].filter((ref): ref is string => !!ref && ref !== who && storedPlayerId(ref) === who);
      const addresses = [...new Set([...(await addressesStillKept(tx, id, [who])), ...own])];
      const theirIds = await idsOfAccount(tx, id, ownerId);
      const nowAs = now?.userUuid ?? pickedAs;
      return { gone, nowAs, ownerId, addresses, theirIds, names: [pickedAs, person.userUuid, who, nowAs, ...addresses, ...theirIds] };
    };
    let locked: string[] = [];
    const locks = async (tx: Prisma.TransactionClient) => {
      await lockRowMoves(tx, id);
      await lockForgetNumbers(tx, id);
      locked = (await identify(tx)).names;
      // Taken before anything is deleted: a save waits, so the picked row is not set aside for a successor in between
      await lockPeople(tx, id, locked);
    };
    const forget = () => inStoredDeletes(async (tx) => {
      // As above: a Brick deleted a moment ago remembers nobody
      if (!(await botStands(tx, id))) return 'gone' as const;
      // Looked at again, now that nothing of theirs can change. Where they have a name that is not locked, all of it starts
      // over: a lock taken while others are held can cross their own Forget, which takes them in one order
      const { gone, nowAs, ownerId, addresses, theirIds, names: theirNames } = await identify(tx);
      if (theirNames.some((name) => !locked.includes(name))) return null;
      // Their rows under the saved id or an address, any kept as history, and every other row of their account or under one of
      // its ids: a Brick can hold one under the account's own id and one under its address
      const theirs = [...(history ? [{ userUuid: who }, { userUuid: { startsWith: history } }] : []), ...addresses.map((userUuid) => ({ userUuid })), ...theirIds.map((userUuid) => ({ userUuid })), ...(ownerId ? [{ userId: ownerId }] : [])];
      // Two accounts that had one address share these ids, and picking one person is never a Forget of the other
      const family = theirs.length > 0 ? await tx.botsMemory.findMany({ where: { botId: id, OR: theirs }, select: { id: true, userUuid: true, userId: true } }) : [];
      // A Forget removed it, or a move put what it held into an account's row: whoever manages picks again from what is there.
      // Where the move put it into another row that names nobody, that one is still theirs. Either way the files of the
      // picked entry go below: a person's own Forget removes their row and leaves its files
      const removed = gone && family.every((row) => row.userId);
      // A row set aside is not what the bot server holds under the saved id: where the account with the address has no row
      // under it yet, the id is still theirs
      // The picked row itself goes whoever a save has put on it since, so its id is told to the bot server like any other
      const holder = family.find((row) => row.userUuid === who && row.id !== person.id)?.userId ?? (ownerId && isSetAsideId(nowAs) ? await accountOfSaved(tx, id, who) : undefined);
      // The saved id is in use by the other account: the bot server is not told to drop whoever it holds under it
      const shared = !!holder && holder !== ownerId;
      // Picking a row that names no account is never a Forget of an account's rows
      const ownRows = { OR: [{ userId: null }, ...(ownerId ? [{ userId: ownerId }] : [])] };
      const ownFiles = { OR: [{ ownerId: null }, ...(ownerId ? [{ ownerId }] : [])] };
      // The id the row carried, their saved id and those addresses
      // A row set aside from another account's is held by no bot server: naming its address would drop the other account
      const picks = shared || nowAs.startsWith('apart-') ? [nowAs].filter((name) => !shared || name !== who) : [nowAs, person.userUuid, who, ...addresses];
      // And every other id of their account, saved or not, less any another account is kept under
      const taken = new Set(family.flatMap((row) => (row.userId && row.userId !== ownerId ? [row.userUuid] : [])));
      const names = [...new Set([...picks, ...theirIds.filter((name) => !taken.has(name)), ...family.flatMap((row) => (ownerId && row.userId === ownerId ? [row.userUuid] : []))])];
      // No notice that a bot server would read as an id another account is kept under, whatever name it is under: an address
      // is sent to a current bot server as the saved id. What is kept under those names still goes
      const othersIds = new Set(family.flatMap((row) => (row.id !== person.id && row.userId && row.userId !== ownerId ? [storedPlayerId(row.userUuid)] : [])));
      if (shared) othersIds.add(who);
      // But an id one of their own rows is kept under is theirs to drop, or the bot server would save what it holds back
      const ownIds = new Set(family.flatMap((row) => (row.id === person.id || (ownerId && row.userId === ownerId) ? [row.userUuid] : [])));
      const tell = (name: string) => !isSetAsideId(name) && (ownIds.has(storedPlayerId(name)) || !othersIds.has(storedPlayerId(name)));
      for (const userUuid of addressesLast(names)) if (tell(userUuid)) await tx.botMemoryForget.create({ data: { botId: id, userUuid } });
      const picked = await tx.botsMemory.deleteMany({ where: { id: person.id } });
      const others = theirs.length > 0 ? await tx.botsMemory.deleteMany({ where: { botId: id, AND: [{ OR: theirs }, ownRows] } }) : { count: 0 };
      // Deleted files first: one put back meanwhile is then there for the statements below
      for (const name of names) {
        // So putting one back never brings them back
        if (name) await tx.$executeRaw`UPDATE "drive_trash" SET "row" = jsonb_set("row", '{seenBy}', ("row"->'seenBy') - ${name}::text) WHERE "bot_id" = ${id} AND jsonb_exists("row"->'seenBy', ${name}::text)`;
      }
      const deleteFiles = async () => {
        for (const name of names) if (name) await deleteFileRowsIn(tx, { AND: [forgetFilesWhere(id, { userUuid: name, userId: ownerId }), ownFiles] });
      };
      await deleteFiles();
      // Again with the counter held, for one that was being added: it is written by now, or will see the marks
      await nextFileNumber(tx, id);
      await deleteFiles();
      // Nor that they were there when someone else's file was put in a chat (game #1993): that file stays with the
      // people still named on it
      for (const name of names) {
        if (name) await tx.$executeRaw`UPDATE "bot_files" SET "seen_by" = array_remove("seen_by", ${name}) WHERE "bot_id" = ${id} AND ${name} = ANY("seen_by")`;
      }
      // Nor the notes its nights wrote from their chats, nor how they like things done where the Brick is theirs (universe-ux #135)
      await dropNightNotes(tx, id, [...names.filter((name): name is string => !!name), ...(ownerId ? [ownerId] : [])]);
      if (ownerId) await tx.brickCorrection.deleteMany({ where: { botId: id, ownerId } });
      if (removed) return 'gone' as const;
      // One person, even where the row picked was folded into their other one a moment ago
      return picked.count || Math.min(others.count, 1);
    }, { maxWait: 10_000, first: locks });
    // It starts over only when a save named them in between, so once is the most that happens in practice
    let forgotten = await forget();
    for (let again = 0; forgotten === null && again < 2; again++) forgotten = await forget();
    if (forgotten === null) throw new Error('Who to forget kept changing');
    // And any deleted while this ran
    if (pickedUserId) await forgetTrash({ botId: id, ownerId: pickedUserId });
    if (forgotten === 'gone') return json(request, { error: 'The Brick does not remember that person.' }, 404);
    return json(request, { forgotten, everyone: false });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'bot-privacy' } });
    console.error('Error forgetting bot memory:', error);
    return json(request, { error: 'Failed to forget' }, 500);
  }
}
