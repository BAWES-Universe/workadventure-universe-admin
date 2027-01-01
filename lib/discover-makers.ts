import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { wokaLayersFor } from '@/lib/woka-avatar';
import { publicPins } from '@/lib/daily-publishing/read';
import { activeAccount, description, displayName, GalleryError, id, invalid, signedIn, snapshot, unavailable, type Tx, type Viewer } from './discover-gallery';
import { entry, listed, withStars } from './discover-selection';
import { withNumbers } from './discover-counts';
import { publicCollections } from './discover-collections';

// github.com/shinnn/github-username-regex documents GitHub's single internal
// hyphens and 39-character maximum. Reserve routes and service roles following
// github.com/shouldbee/reserved-usernames, plus our own names and addresses.
const reserved = new Set([
  'about', 'account', 'accounts', 'admin', 'administrator', 'anonymous', 'api', 'contact', 'help', 'info', 'login',
  'mail', 'me', 'new', 'official', 'postmaster', 'privacy', 'profile', 'public', 'root', 'security', 'settings', 'signup',
  'staff', 'static', 'support', 'system', 'team', 'terms', 'user', 'users', 'webmaster', 'www',
  'abuse', 'bawes', 'brick', 'bricks', 'collections', 'discover', 'library', 'makers', 'moderator', 'orbit', 'universe',
]);
/** How many handles an account keeps for itself after giving them up (the latest ones). */
export const MAX_RESERVED_HANDLES = 5;

export const handle = z.string().trim().max(39).regex(/^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/)
  .transform(value => value.toLowerCase()).refine(value => !reserved.has(value));

const requests = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get'), handle }),
  z.strictObject({ action: z.literal('visit'), userId: id }),
  z.strictObject({ action: z.literal('preview') }),
  z.strictObject({ action: z.literal('me') }),
  z.strictObject({ action: z.literal('disable') }),
  z.strictObject({ action: z.literal('save'), handle, name: displayName, bio: description.optional(), enabled: z.boolean() }),
]);

// #1138 owns permission, withdrawal and the pin (publicPins). It is read here in the same snapshot as the rest of the page, so the pin shown
// is the one Orbit's own eligibility decision gives at that moment: still chosen for the publication it was made for (a withdrawal and a new
// publication drop it), not under a ban or a moderation hold, and open by link or publicly. Only the fields below leave this boundary; the
// underlying Brick's private name never does.
async function pinFor(tx: Tx, userId: string) {
  const [pin] = (await publicPins(tx, userId)).pins;
  return pin ? { artifactId: pin.artifactId, version: pin.version, title: pin.title, kind: pin.kind, why: pin.why ?? null } : null;
}

const safePicture = (layer: string) => {
  try { return ['http:', 'https:'].includes(new URL(layer).protocol); } catch { return false; }
};

async function page(where: { handle: string } | { userId: string }, preview = false, viewer?: Viewer) {
  const profile = await prisma.discoverMaker.findUnique({ where, select: { userId: true, enabled: true } });
  if (!profile || (!preview && !profile.enabled)) unavailable();
  const { userId } = profile;
  // No open connection while the picture is read. Re-read the opt-in and the handle after it, even in the visitor preview.
  const picture = await wokaLayersFor(userId);
  return snapshot(async tx => {
    const live = await tx.discoverMaker.findFirst({
      where: { ...where, userId, ...(preview ? {} : { enabled: true }) }, select: { handle: true, name: true, bio: true },
    });
    if (!live || !await activeAccount(tx, userId)) unavailable();
    // Work whose "Show my name" is off is not put under the maker's name, here either
    const items = (await listed(tx, { maker: userId }))
      .filter(item => item.named)
      .map(item => entry({ ...item, makerName: live.name, makerHandle: live.handle }));
    const collections = await publicCollections(tx, { maker: userId });
    const pin = await pinFor(tx, userId);
    // The preview is what a visitor sees: the public numbers, and nobody's stars
    const shown = viewer ? await withStars(tx, viewer, items) : preview ? await withNumbers(items, null, tx) : items;
    return { ...live, picture: picture.filter(safePicture), items: shown, collections, pin };
  });
}

export function publicMaker(value: string) {
  const parsed = handle.safeParse(value);
  if (!parsed.success) unavailable();
  return page({ handle: parsed.data });
}

export async function makers(viewer: Viewer, input: unknown) {
  const parsed = requests.safeParse(input);
  if (!parsed.success) invalid();
  const command = parsed.data;
  if (command.action === 'get') return { maker: await page({ handle: command.handle }, false, viewer) };
  if (command.action === 'visit') {
    const matches = await prisma.user.findMany({ where: { isGuest: false, OR: [{ uuid: command.userId }, { id: command.userId }] }, select: { id: true } });
    if (matches.length !== 1) unavailable();
    return { maker: await page({ userId: matches[0].id }, false, viewer) };
  }
  if (command.action === 'preview') {
    const userId = await prisma.$transaction(tx => signedIn(tx, viewer));
    // The preview is what a visitor sees, so it carries nobody's stars
    return { maker: await page({ userId }, true) };
  }
  return prisma.$transaction(async tx => {
    const userId = await signedIn(tx, viewer);
    const where = { userId };
    const select = { handle: true, name: true, bio: true, enabled: true };
    if (command.action === 'save') {
      // One person's saves one at a time (so the handle they hold is the one that is read below), then the handles this save touches (the new
      // one, and the one it gives up) in one sorted order: serialized before checking, so neither a duplicate handle nor a losing request's
      // private profile reaches a database error message.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('discover-handle-owner'), hashtext(${userId}))`;
      const current = await tx.discoverMaker.findUnique({ where, select: { handle: true } });
      for (const name of [...new Set([command.handle, current?.handle ?? command.handle])].sort()) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('discover-handle'), hashtext(${name}))`;
      }
      // The maker row is read before the reservation: a save that gives a handle up writes the reservation in the same transaction that frees
      // the handle, so one of the two reads always sees it.
      const taken = await tx.discoverMaker.findUnique({ where: { handle: command.handle }, select: { userId: true } });
      if (taken && taken.userId !== userId) throw new GalleryError('handle_taken');
      const kept = await tx.discoverHandleReservation.findUnique({ where: { handle: command.handle }, select: { userId: true } });
      // A handle an account gave up is its own to take back, and nobody else's. An account that already holds the handle keeps holding it (an
      // Orbit from before reservations can have let it claim a handle that was kept for another account): it can still edit its page, and the
      // reservation stays as it is for the account it belongs to.
      if (kept && kept.userId !== userId && current?.handle !== command.handle) throw new GalleryError('handle_taken');
      if (kept) await tx.discoverHandleReservation.deleteMany({ where: { handle: command.handle, userId } });
      const data = { handle: command.handle, name: command.name, bio: command.bio ?? '', enabled: command.enabled };
      const profile = await tx.discoverMaker.upsert({ where, create: { userId, ...data }, update: data, select });
      if (current && current.handle !== command.handle) {
        // The order handles were given up in is explicit: each one is stamped later than every other this account kept (never earlier than the
        // clock, never equal to another), under this account's lock, so a save that began earlier but finished later cannot be taken for older.
        // A reservation this account already has for the handle (an older Orbit let it hold the handle again without removing it) is stamped again,
        // so it counts from now; one that belongs to another account stays exactly as it is.
        const stamp = Prisma.sql`GREATEST(clock_timestamp()::timestamp(3), COALESCE((SELECT max(retired_at) + interval '1 millisecond' FROM discover_handle_reservations WHERE user_id = ${userId}), '-infinity'::timestamp))`;
        await tx.$executeRaw`INSERT INTO discover_handle_reservations (handle, user_id, retired_at) VALUES (${current.handle}, ${userId}, ${stamp})
          ON CONFLICT (handle) DO UPDATE SET retired_at = EXCLUDED.retired_at WHERE discover_handle_reservations.user_id = EXCLUDED.user_id`;
        // An account keeps only its latest few given-up handles: renaming over and over cannot hold an unlimited number of names
        await tx.$executeRaw`DELETE FROM discover_handle_reservations WHERE user_id = ${userId} AND handle NOT IN (
          SELECT handle FROM discover_handle_reservations WHERE user_id = ${userId} ORDER BY retired_at DESC, handle LIMIT ${MAX_RESERVED_HANDLES})`;
      }
      return { profile };
    }
    if (command.action === 'disable') await tx.discoverMaker.updateMany({ where, data: { enabled: false } });
    return { profile: await tx.discoverMaker.findUnique({ where, select }) };
  });
}
