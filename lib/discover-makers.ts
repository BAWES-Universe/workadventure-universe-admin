import { z } from 'zod';
import { prisma } from '@/lib/db';
import { wokaLayersFor } from '@/lib/woka-avatar';
import { publicPins } from '@/lib/daily-publishing/read';
import { activeAccount, description, displayName, GalleryError, id, invalid, signedIn, snapshot, unavailable, type Tx, type Viewer } from './discover-gallery';
import { entry, listed } from './discover-selection';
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

async function page(where: { handle: string } | { userId: string }, preview = false) {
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
    const items = (await listed(tx, { maker: userId })).map(item => entry({ ...item, makerName: live.name, makerHandle: live.handle }));
    const collections = await publicCollections(tx, { maker: userId });
    const pin = await pinFor(tx, userId);
    return { ...live, picture: picture.filter(safePicture), items, collections, pin };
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
  if (command.action === 'get') return { maker: await page({ handle: command.handle }) };
  if (command.action === 'visit') {
    const matches = await prisma.user.findMany({ where: { isGuest: false, OR: [{ uuid: command.userId }, { id: command.userId }] }, select: { id: true } });
    if (matches.length !== 1) unavailable();
    return { maker: await page({ userId: matches[0].id }) };
  }
  if (command.action === 'preview') {
    const userId = await prisma.$transaction(tx => signedIn(tx, viewer));
    return { maker: await page({ userId }, true) };
  }
  return prisma.$transaction(async tx => {
    const userId = await signedIn(tx, viewer);
    const where = { userId };
    const select = { handle: true, name: true, bio: true, enabled: true };
    if (command.action === 'save') {
      // Serialize claims before checking, so neither a duplicate handle nor
      // a losing request's private profile reaches a database error message.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('discover-handle'), hashtext(${command.handle}))`;
      const taken = await tx.discoverMaker.findUnique({ where: { handle: command.handle }, select: { userId: true } });
      if (taken && taken.userId !== userId) throw new GalleryError('handle_taken');
      const data = { handle: command.handle, name: command.name, bio: command.bio ?? '', enabled: command.enabled };
      return { profile: await tx.discoverMaker.upsert({ where, create: { userId, ...data }, update: data, select }) };
    }
    if (command.action === 'disable') await tx.discoverMaker.updateMany({ where, data: { enabled: false } });
    return { profile: await tx.discoverMaker.findUnique({ where, select }) };
  });
}
