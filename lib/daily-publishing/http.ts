import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { artifactRoute, personSchema } from '@/lib/artifact-http';
import { publicMakerCredit } from '@/lib/discover-credit';
import { artifactFiles } from '@/lib/artifact-storage';
import { reconcileWork } from './reconcile';
import { localDay, validZone } from './record';
import { notFound, personalView, publicPins, saveNote, savePin, teamView } from './read';

/**
 * How much text a person may keep, in characters. Taken from what people already meet in public posting, not set by us:
 * a private learning note is a caption-sized text, 2,200 characters (the Instagram post and reel caption limit), and the
 * reason shown beside a pinned project on a public profile is a short post, 280 characters (the X post limit for free accounts).
 * Both figures: Buffer, "Character limits for each social network" (support.buffer.com/article/588).
 */
export const NOTE_MAX = 2200;
export const WHY_MAX = 280;

/**
 * The most bytes a body may carry. A request is a few short fields: the longest text counted at the 6 bytes JSON takes for
 * a control character (`\u0000`) is 2,200 x 6 = 13,200, the person (identifier up to 320, name up to 200, same worst case)
 * is 3,120 and the rest is under 1,000; 32 KiB covers that twice over and is nothing like a page's worth of bytes.
 */
export const BODY_BYTES = 32 * 1024;

// Control characters (except the line break and tab a note keeps) and the marks that flip the direction of text, which
// could make a public line read as something else. Joiners and non-joiners stay: Arabic and emoji need them.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
export const cleanNote = (text: string) => text.replace(/\r\n?/g, '\n').replace(CONTROL, '').trim();
// A reason is one line: any line break becomes a space
export const cleanWhy = (text: string) => text.replace(/[\n\r\t\u2028\u2029]+/g, ' ').replace(CONTROL, '').trim();

const who = z.object({ person: personSchema, timeZone: z.string().refine(validZone) }).strict();
type Viewer = z.infer<typeof who>;

// The Game server resolves a session into person. Never accept an actor id from a browser.
// The server-to-server wrapper checks the admin bearer token, bounds reads and sets no-store.
function withViewer({ person, timeZone }: Viewer, read: (tx: Prisma.TransactionClient, userId: string, today: string) => Promise<unknown>, write = false) {
  if (!person.signedIn || !person.identifier) notFound();
  const identifier = person.identifier;
  return prisma.$transaction(async tx => {
    const matches = await tx.user.findMany({
      where: { isGuest: false, OR: [{ uuid: identifier }, { email: identifier }] }, select: { id: true },
    });
    if (matches.length !== 1) notFound();
    const user = matches[0];
    // The row is made on a person's first visit and rewritten only when the zone they send is new, so a plain read
    // of a calendar that has not changed writes nothing.
    const saved = await tx.dailyPublisher.findUnique({ where: { userId: user.id }, select: { timeZone: true } });
    if (saved?.timeZone !== timeZone) {
      await tx.dailyPublisher.upsert({
        where: { userId: user.id }, create: { userId: user.id, timeZone }, update: { timeZone },
      });
    }
    // A pin or a note is checked against what is published right now, so it waits for a publication that is being recorded
    // for the same person (recordPublish takes this same row) and then reads what that left behind. A plain read takes no lock.
    if (write) await tx.$queryRaw`SELECT 1 FROM daily_publishers WHERE user_id = ${user.id} FOR UPDATE`;
    return read(tx, user.id, localDay(new Date(), timeZone));
  });
}

const SETTLE_WAIT_MS = 2000;

/** Credit left waiting on a file that could not be read is also looked at when its owner opens their calendar. */
async function settleWaiting({ person }: Viewer): Promise<void> {
  if (!person.signedIn || !person.identifier) return;
  const identifier = person.identifier;
  const matches = await prisma.user.findMany({ where: { isGuest: false, OR: [{ uuid: identifier }, { email: identifier }] }, select: { id: true } });
  if (matches.length !== 1) return;
  const userId = matches[0].id;
  const waiting = await prisma.dailyPublication.findFirst({ where: { userId, OR: [{ personalWaits: { isEmpty: false } }, { teamWaits: { isEmpty: false } }] }, select: { artifactId: true } });
  if (!waiting) return;
  // The calendar does not wait long for slow storage: the look goes on by itself, and the next visit shows what it found
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([reconcileWork(userId, artifactFiles, waiting.artifactId), new Promise<void>((resolve) => { timer = setTimeout(resolve, SETTLE_WAIT_MS); })]);
  clearTimeout(timer);
}

export const me = artifactRoute('daily-publishing/me', 'game', who,
  async input => {
    await settleWaiting(input);
    return withViewer(input, personalView);
  }, { bodyBytes: BODY_BYTES });
export const team = artifactRoute('daily-publishing/team', 'game', who.extend({ teamId: z.string().min(1) }),
  input => withViewer(input, (tx, id, today) => teamView(tx, id, input.teamId, today)), { bodyBytes: BODY_BYTES });
export const note = artifactRoute('daily-publishing/note', 'game', who.extend({ date: z.iso.date(), note: z.string().max(NOTE_MAX).transform(cleanNote) }),
  input => withViewer(input, (tx, id) => saveNote(tx, id, input.date, input.note), true), { bodyBytes: BODY_BYTES });
export const pin = artifactRoute('daily-publishing/pin', 'game', who.extend({
  artifactId: z.string().min(1), version: z.int32().positive(), why: z.string().max(WHY_MAX).transform(cleanWhy).nullable(),
}), input => withViewer(input, (tx, id) => savePin(tx, id, input.artifactId, input.version, input.why), true), { bodyBytes: BODY_BYTES });
export const profile = artifactRoute('daily-publishing/profile', 'game', z.object({ userId: z.string().min(1) }).strict(),
  ({ userId }) => prisma.$transaction(tx => profilePins(tx, userId)), { bodyBytes: BODY_BYTES });

// Anyone may read a profile, so its pins carry the public credit, never the name of the Brick that made them.
async function profilePins(tx: Prisma.TransactionClient, userId: string) {
  const { pins } = await publicPins(tx, userId);
  const made = await tx.artifact.findMany({ where: { id: { in: pins.map(pin => pin.artifactId) } }, select: { id: true, makerBotId: true } });
  const botOf = new Map(made.map(artifact => [artifact.id, artifact.makerBotId]));
  const credited = [];
  for (const pin of pins) credited.push({ ...pin, makerName: (await publicMakerCredit(userId, botOf.get(pin.artifactId) ?? null, tx)).brickName });
  return { pins: credited };
}
