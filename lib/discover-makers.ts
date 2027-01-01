import { randomInt } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { wokaLayersFor } from '@/lib/woka-avatar';
import { publicPins } from '@/lib/daily-publishing/read';
import { activeAccount, displayName, GalleryError, id, invalid, signedIn, snapshot, unavailable, type Tx, type Viewer } from './discover-gallery';
import { entry, listed, withStars } from './discover-selection';
import { publicCollections } from './discover-collections';
import { penName } from './discover-credit';
import { shownName } from './shown-name';
import { NOT_SYSTEM_USER, NOT_SYSTEM_USER_SQL } from './system-user';
import { webLinks } from './web-links';
import { NAME_ON_PAGES_KEY } from './people-settings';
import { blocked, bricksSeenBy } from './brick-seen';
import { yoursFor, YOURS_PAGE } from './discover-yours';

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
  z.strictObject({ action: z.literal('yours'), offset: z.int().min(0).optional(), limit: z.int().min(1).max(YOURS_PAGE).optional(), bot: id.optional(), q: z.string().trim().min(1).max(100).optional() }),
  z.strictObject({ action: z.literal('disable') }),
  // `disable`, and the name and bio in `save`, are what a game from before one profile still sends from its own form
  z.strictObject({ action: z.literal('save'), handle, name: z.string().optional(), bio: z.string().optional(), enabled: z.boolean().optional() }),
]);

// #1138 owns permission, withdrawal and the pin (publicPins). It is read here in the same snapshot as the rest of the page, so the pin shown
// is the one Orbit's own eligibility decision gives at that moment: still chosen for the publication it was made for (a withdrawal and a new
// publication drop it), not under a ban or a moderation hold. Only the fields below leave this boundary; the
// underlying Brick's private name never does.
// On the page it is one of the items: a pinned creation that is not on Discover (open by link only, say), or whose pinned version is not the one
// listed there, is left off.
async function pinFor(tx: Tx, userId: string, items: { subjectId: string; version: number; title: string }[]) {
  const [pin] = (await publicPins(tx, userId)).pins;
  const item = pin && items.find(one => one.subjectId === pin.artifactId && one.version === pin.version);
  return item ? { artifactId: pin.artifactId, version: pin.version, title: item.title, kind: pin.kind, why: pin.why ?? null } : null;
}

// The address an account is given: made only from the name it goes by, never from an email address
const SPELLED: Record<string, string> = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', đ: 'd', ð: 'd', ł: 'l', þ: 'th', ı: 'i' };
// Room for "-" and a four character ending inside the 39 a handle may have
const BASE_LENGTH = 34;
const NEUTRAL = 'member';

/**
 * A name as an address: its Latin letters and numbers joined by single hyphens, or null where it has no letter to give. A new account's name can
 * be its sign-in username, often the part of the email before the @: one that is exactly that part and reads like a username (a digit, dot,
 * underscore, plus or hyphen in it) gives no address. A plain word such as a first name does.
 */
export function addressFrom(name: string | null | undefined, email?: string | null): string | null {
  const shown = shownName(name);
  if (!shown || shown.includes('@')) return null;
  const local = email?.trim().split('@')[0];
  if (local && shown.toLowerCase() === local.toLowerCase() && /[0-9._+-]/.test(shown)) return null;
  const spelled = shown.normalize('NFKD').replace(/[\p{M}'’]/gu, '').toLowerCase().replace(/[ßæœøđðłþı]/g, letter => SPELLED[letter]);
  const address = spelled.replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').slice(0, BASE_LENGTH).replace(/-$/, '');
  return /[a-z]/.test(address) ? address : null;
}

const ending = (length: number) => Array.from({ length }, () => randomInt(36).toString(36)).join('');

/**
 * Gives an account its page and web address if it has none yet. Every signed-in account has one; guests have none. Running it again, or two
 * at once, changes nothing.
 */
export async function ensureMakerPage(userId: string): Promise<boolean> {
  return prisma.$transaction(async tx => {
    // The same lock a save takes, so a person has one page whichever comes first
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('discover-handle-owner'), hashtext(${userId}))`;
    if (await tx.discoverMaker.findUnique({ where: { userId }, select: { userId: true } })) return false;
    // The account is held while its page is written: a deletion waits, then takes the page with it
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR KEY SHARE`;
    const user = await tx.user.findFirst({ where: { AND: [{ id: userId, isGuest: false }, NOT_SYSTEM_USER] }, select: { name: true, email: true } });
    if (!user) return false;
    const base = addressFrom(user.name, user.email);
    for (let attempt = 0; attempt < 12; attempt++) {
      const candidate = attempt === 0 && base ? base : `${base ?? NEUTRAL}-${ending(attempt < 8 ? 4 : 5)}`;
      if (!handle.safeParse(candidate).success) continue;
      // Tried, not waited for: a handle someone is claiming this moment is passed over, so this never waits in a circle with a save
      const [{ free }] = await tx.$queryRaw<{ free: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('discover-handle'), hashtext(${candidate})) AS free`;
      if (!free
        || await tx.discoverMaker.findUnique({ where: { handle: candidate }, select: { userId: true } })
        || await tx.discoverHandleReservation.findUnique({ where: { handle: candidate }, select: { userId: true } })) continue;
      // The row holds the address. The name, bio and links are read from the profile.
      await tx.discoverMaker.create({ data: { userId, handle: candidate, name: '' } });
      return true;
    }
    throw new Error('No free maker address');
  });
}

/** Gives every account that has no page one. Returns how many it made. */
export async function runMakerPageStep(batch = 200): Promise<number> {
  let made = 0;
  let after = '';
  for (;;) {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT u.id FROM users u WHERE NOT u.is_guest AND ${NOT_SYSTEM_USER_SQL} AND u.id > ${after}
        AND NOT EXISTS (SELECT 1 FROM discover_makers m WHERE m.user_id = u.id)
      ORDER BY u.id LIMIT ${batch}`;
    for (const { id: userId } of rows) {
      try {
        if (await ensureMakerPage(userId)) made++;
      } catch (error) {
        console.error('[Discover] Could not give an account its page:', error instanceof Error ? error.message : 'unknown');
      }
    }
    if (rows.length < batch) return made;
    after = rows[rows.length - 1].id;
  }
}

/** How often accounts that are new since the last look are given their page. Opening one's own page gives it at once. */
export const MAKER_PAGE_SWEEP_MS = 60_000;
const SLOT = Symbol.for('universe.discover.maker-pages');
const slot = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

/** Runs the step at once and then on a timer, once per process. It never keeps the process alive and never throws. */
export function startMakerPageSweep(): void {
  if (slot[SLOT]) return;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runMakerPageStep();
    } catch (error) {
      console.error('[Discover] Could not give accounts their pages:', error instanceof Error ? error.message : 'unknown');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void run(), MAKER_PAGE_SWEEP_MS);
  timer.unref?.();
  slot[SLOT] = timer;
  void run();
}

/**
 * Takes a web address for an account, making its row if it has none, and keeps the one it gives up for it. Throws `handle_taken`, so nothing else
 * in the caller's transaction is saved either.
 */
export async function claimAddress(tx: Tx, userId: string, address: string): Promise<void> {
  // One person's saves one at a time (so the handle they hold is the one that is read below), then the handles this save touches (the new
  // one, and the one it gives up) in one sorted order: serialized before checking, so neither a duplicate handle nor a losing request's
  // private profile reaches a database error message.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('discover-handle-owner'), hashtext(${userId}))`;
  const where = { userId };
  const current = await tx.discoverMaker.findUnique({ where, select: { handle: true } });
  for (const name of [...new Set([address, current?.handle ?? address])].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('discover-handle'), hashtext(${name}))`;
  }
  // The maker row is read before the reservation: a save that gives a handle up writes the reservation in the same transaction that frees
  // the handle, so one of the two reads always sees it.
  const taken = await tx.discoverMaker.findUnique({ where: { handle: address }, select: { userId: true } });
  if (taken && taken.userId !== userId) throw new GalleryError('handle_taken');
  const kept = await tx.discoverHandleReservation.findUnique({ where: { handle: address }, select: { userId: true } });
  // A handle an account gave up is its own to take back, and nobody else's. An account that already holds the handle keeps holding it (an
  // Orbit from before reservations can have let it claim a handle that was kept for another account): it can still edit its page, and the
  // reservation stays as it is for the account it belongs to.
  if (kept && kept.userId !== userId && current?.handle !== address) throw new GalleryError('handle_taken');
  if (kept) await tx.discoverHandleReservation.deleteMany({ where: { handle: address, userId } });
  await tx.discoverMaker.upsert({ where, create: { userId, handle: address, name: '' }, update: { handle: address } });
  if (current && current.handle !== address) {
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
}

/** The parts of a profile a page shows. They are written only there. */
const PROFILE = { name: true, visitCard: { select: { bio: true, links: true } } } as const;

const safePicture = (layer: string) => {
  try { return ['http:', 'https:'].includes(new URL(layer).protocol); } catch { return false; }
};

/** Whether the person asking is the one whose page this is: the same match a signed-in action needs. */
async function ownPage(tx: Tx, userId: string, viewer?: Viewer) {
  if (!viewer) return false;
  try {
    return await signedIn(tx, viewer) === userId;
  } catch (error) {
    if (error instanceof GalleryError) return false;
    throw error;
  }
}

/** The account behind a viewer, or null for a guest and for anyone the game could not name. */
async function accountOf(viewer: Viewer): Promise<{ id: string } | null> {
  try {
    return { id: await prisma.$transaction(tx => signedIn(tx, viewer)) };
  } catch (error) {
    if (error instanceof GalleryError) return null;
    throw error;
  }
}

/**
 * What the game adds to a page for the person looking: the maker's Bricks they may already see, and, for someone else, who to send a friend
 * request to. The preview is what a stranger sees. The public web page asks for neither.
 */
async function forViewer(userId: string, preview: boolean, viewer?: Viewer) {
  if (!viewer) return {};
  const account = await accountOf(viewer);
  if (!account) return {};
  const other = !preview && account.id !== userId;
  // A stranger: an account id no row has, so only what anyone may see is let through
  const bricks = await bricksSeenBy(userId, preview ? '' : account.id);
  // Nobody is offered Message or Add friend across a block, whichever of the two made it
  const person = other && !(await blocked(account.id, userId))
    ? (await prisma.user.findUnique({ where: { id: userId }, select: { uuid: true } }))?.uuid : undefined;
  return { bricks, ...(person ? { person } : {}) };
}

/**
 * A page as others see it: work that is on Discover, public collections, and nothing else. Until there is something of that on it, anyone but
 * its owner is answered as for a page that does not exist, so nobody can try names to find accounts.
 */
async function page(where: { handle: string } | { userId: string }, preview = false, viewer?: Viewer) {
  const profile = await prisma.discoverMaker.findUnique({ where, select: { userId: true } });
  if (!profile) unavailable();
  const { userId } = profile;
  // No open connection while the picture is read. The handle is read again after it.
  const picture = await wokaLayersFor(userId);
  const shown = await snapshot(async tx => {
    const live = await tx.discoverMaker.findFirst({ where: { ...where, userId }, select: { handle: true, name: true, enabled: true } });
    if (!live || !await activeAccount(tx, userId)) unavailable();
    const { handle: address } = live;
    const account = await tx.user.findUnique({ where: { id: userId }, select: PROFILE });
    const name = penName(live, account?.name) ?? shownName(account?.name) ?? address;
    const bio = account?.visitCard?.bio ?? '';
    const links = webLinks(account?.visitCard?.links);
    // Work whose "Show my name" is off is not put under the maker's name, here either
    const items = (await listed(tx, { maker: userId }))
      .filter(item => item.named)
      .map(item => entry({ ...item, makerName: name, makerHandle: address }));
    const collections = await publicCollections(tx, { maker: userId });
    const pin = await pinFor(tx, userId, items);
    if (!items.length && !collections.length && !preview && !await ownPage(tx, userId, viewer)) unavailable();
    return { handle: address, name, bio, links, picture: picture.filter(safePicture), items: viewer && !preview ? await withStars(tx, viewer, items) : items, collections, pin };
  });
  return { ...shown, ...await forViewer(userId, preview, viewer) };
}

/**
 * The person's own page: their profile as it shows, whether anyone else can open it yet, and whether their name is left off the pages they
 * share; then their Bricks and what they made (lib/discover-yours.ts).
 */
async function yours(userId: string, input: { offset?: number; limit?: number; bot?: string; q?: string }) {
  const picture = await wokaLayersFor(userId);
  const head = await snapshot(async tx => {
    const live = await tx.discoverMaker.findUnique({ where: { userId }, select: { handle: true, name: true, enabled: true } });
    if (!live || !await activeAccount(tx, userId)) unavailable();
    const account = await tx.user.findUnique({ where: { id: userId }, select: PROFILE });
    const named = (await listed(tx, { maker: userId })).some(item => item.named);
    const open = named || (await publicCollections(tx, { maker: userId })).length > 0;
    const nameOff = (await tx.userPreference.findFirst({ where: { userId, key: NAME_ON_PAGES_KEY }, select: { value: true } }))?.value === false;
    return {
      handle: live.handle, name: penName(live, account?.name) ?? shownName(account?.name) ?? live.handle,
      bio: account?.visitCard?.bio ?? '', links: webLinks(account?.visitCard?.links), picture: picture.filter(safePicture), open, nameOff,
    };
  });
  return { ...head, ...await yoursFor(userId, input) };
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
  const self = await prisma.$transaction(tx => signedIn(tx, viewer));
  // A person who has just signed in does not wait for the timer (a save writes the page itself)
  if (command.action !== 'save') await ensureMakerPage(self);
  if (command.action === 'yours') return { yours: await yours(self, command) };
  // The preview is what a visitor sees, so it carries nobody's stars
  if (command.action === 'preview') return { maker: await page({ userId: self }, true, viewer) };
  // A page cannot be hidden, so the Hide of an older game is refused. So is a save that says the page is off: an older Orbit filled that
  // form, and what it holds may be older than the profile
  if (command.action === 'disable' || (command.action === 'save' && command.enabled === false)) throw new GalleryError('always_on', 410);
  return prisma.$transaction(async tx => {
    const userId = await signedIn(tx, viewer);
    if (command.action === 'save') {
      await claimAddress(tx, userId, command.handle);
      await saveWords(tx, userId, command);
    }
    const page = await tx.discoverMaker.findUnique({ where: { userId }, select: { handle: true, name: true, enabled: true } });
    return { profile: page && await shownProfile(tx, userId, page) };
  });
}

/**
 * The name and bio a game from before one profile saves with the address. Only what was changed in its form is written. The bio is the profile's.
 * A name typed there is the page's and not a rename of the account: it stands as a pen name does, until the profile is next saved.
 */
async function saveWords(tx: Tx, userId: string, sent: { name?: string; bio?: string }) {
  const account = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: PROFILE });
  const page = await tx.discoverMaker.findUniqueOrThrow({ where: { userId }, select: { name: true, bio: true, enabled: true } });
  const name = sent.name?.trim();
  if (name !== undefined && name !== (penName(page, account.name) ?? shownName(account.name) ?? '')) {
    const parsed = displayName.safeParse(name);
    if (!parsed.success) invalid();
    await tx.discoverMaker.update({ where: { userId }, data: { name: parsed.data, enabled: parsed.data !== shownName(account.name)?.slice(0, 100).trim() } });
  }
  const bio = sent.bio?.trim();
  const said = (account.visitCard?.bio ?? '').trim();
  // The line kept on the page, sent over a profile that says something else, is a form an older Orbit filled and not a change
  if (bio === undefined || bio === said || (bio && said && bio === page.bio.trim())) return;
  await tx.visitCard.upsert({ where: { userId }, create: { userId, bio: bio || null, links: [] }, update: { bio: bio || null } });
  // Kept on the page too, where it fits, for an older Orbit and so the next change is told from this one. The profile is written first:
  // the trigger on this column then finds its words already there
  await tx.discoverMaker.update({ where: { userId }, data: { bio: [...bio].length <= 280 ? bio : '' } });
}

/**
 * What a game from before one profile fills its form with: the address, and the name and bio the page shows. `enabled: true`, so it never asks
 * for a page to be turned on.
 */
async function shownProfile(tx: Tx, userId: string, page: { handle: string; name: string; enabled: boolean }) {
  const account = await tx.user.findUnique({ where: { id: userId }, select: PROFILE });
  const name = penName(page, account?.name) ?? shownName(account?.name) ?? '';
  return { handle: page.handle, name, bio: account?.visitCard?.bio ?? '', enabled: true };
}
