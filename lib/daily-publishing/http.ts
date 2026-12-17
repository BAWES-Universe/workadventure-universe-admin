import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { artifactRoute, personSchema } from '@/lib/artifact-http';
import { localDay, validZone } from './record';
import { notFound, personalView, publicPins, saveNote, savePin, teamView } from './read';

const who = z.object({ person: personSchema, timeZone: z.string().refine(validZone) }).strict();
type Viewer = z.infer<typeof who>;

// The Game server resolves a session into person. Never accept an actor id from a browser.
// The server-to-server wrapper checks the admin bearer token, bounds reads and sets no-store.
function withViewer({ person, timeZone }: Viewer, read: (tx: Prisma.TransactionClient, userId: string, today: string) => Promise<unknown>) {
  if (!person.signedIn || !person.identifier) notFound();
  const identifier = person.identifier;
  return prisma.$transaction(async tx => {
    const matches = await tx.user.findMany({
      where: { isGuest: false, OR: [{ uuid: identifier }, { email: identifier }] }, select: { id: true },
    });
    if (matches.length !== 1) notFound();
    const user = matches[0];
    await tx.dailyPublisher.upsert({
      where: { userId: user.id }, create: { userId: user.id, timeZone }, update: { timeZone },
    });
    return read(tx, user.id, localDay(new Date(), timeZone));
  });
}

export const me = artifactRoute('daily-publishing/me', 'game', who,
  input => withViewer(input, personalView));
export const team = artifactRoute('daily-publishing/team', 'game', who.extend({ teamId: z.string().min(1) }),
  input => withViewer(input, (tx, id, today) => teamView(tx, id, input.teamId, today)));
export const note = artifactRoute('daily-publishing/note', 'game', who.extend({ date: z.iso.date(), note: z.string().trim() }),
  input => withViewer(input, (tx, id) => saveNote(tx, id, input.date, input.note)));
export const pin = artifactRoute('daily-publishing/pin', 'game', who.extend({
  artifactId: z.string().min(1), version: z.int32().positive(), why: z.string().trim().nullable(),
}), input => withViewer(input, (tx, id) => savePin(tx, id, input.artifactId, input.version, input.why)));
export const profile = artifactRoute('daily-publishing/profile', 'game', z.object({ userId: z.string().min(1) }).strict(),
  ({ userId }) => prisma.$transaction(tx => publicPins(tx, userId)));
