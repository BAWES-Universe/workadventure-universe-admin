import type { DailyPublication, Prisma } from '@prisma/client';
import { ArtifactError } from '@/lib/artifacts';
import { listTeams, teamMembers, visibleItems, type Item } from './access';
import { currentWeek, progress, rewards } from './progress';

type Tx = Prisma.TransactionClient;
type Day = { date: string; items: Item[]; note?: string };
type Entry = Pick<DailyPublication, 'userId' | 'artifactId' | 'version' | 'localDate' | 'teamCopyId' | 'teamCopyVersion'>;
const fields = { userId: true, artifactId: true, version: true, localDate: true, teamCopyId: true, teamCopyVersion: true };
const orderBy: Prisma.DailyPublicationOrderByWithRelationInput[] = [
  { localDate: 'asc' }, { succeededAt: 'asc' }, { requestId: 'asc' },
];

export function notFound(): never {
  throw new ArtifactError('not_found', 404, 'This is not available.');
}

// The user may have earned a day whose work is no longer available. Keep the day,
// but never substitute a newer version, a personal link or a cached title.
function calendars(events: Entry[], items: (Item | null)[]) {
  const people = new Map<string, Map<string, Day>>();
  events.forEach(({ userId, localDate }, i) => {
    const calendar = people.get(userId) ?? new Map<string, Day>();
    const day = calendar.get(localDate) ?? { date: localDate, items: [] as Item[] };
    const item = items[i];
    if (item) day.items.push(item);
    calendar.set(localDate, day);
    people.set(userId, calendar);
  });
  return people;
}

export async function publicPins(tx: Tx, userId: string) {
  // The one pinned last is first: a page shows that one at its top
  const pins = await tx.dailyProfilePin.findMany({ where: { userId }, orderBy: [{ pinnedAt: { sort: 'desc', nulls: 'last' } }, { artifactId: 'asc' }] });
  // A pin counts only for the publication it was made for: after a withdrawal and a new publication it is gone until chosen again
  const visible = await visibleItems(tx, pins.map(pin => ({ ...pin, teamCopyId: null, pinnedAt: pin.publishedAt })), { publicOwnerId: userId });
  return { pins: visible.flatMap((item, i) => item ? [{ ...item, why: pins[i].why }] : []) };
}

export async function personalView(tx: Tx, userId: string, today: string) {
  const events = await tx.dailyPublication.findMany({ where: { userId, personal: true }, select: fields, orderBy });
  const work = await visibleItems(tx, events, { ownerId: userId });
  const calendar = calendars(events, work).get(userId) ?? new Map<string, Day>();
  for (const { localDate, note } of await tx.dailyLearningNote.findMany({ where: { userId } })) {
    const day = calendar.get(localDate);
    if (day) day.note = note;
  }
  return {
    userId, today, doneToday: calendar.has(today),
    ...progress([...calendar.keys()], today, await rewards(tx)),
    days: [...calendar.values()], week: currentWeek(today),
    teams: await listTeams(tx, userId), ...await publicPins(tx, userId),
  };
}

export async function teamView(tx: Tx, viewerId: string, teamId: string, today: string) {
  const members = await teamMembers(tx, viewerId, teamId);
  if (!members) notFound();
  const events = await tx.dailyPublication.findMany({
    where: { team: true, teamId, userId: { in: members.map(member => member.id) } }, select: fields, orderBy,
  });
  const byPerson = calendars(events, await visibleItems(tx, events, { teamId, viewerId }));
  const settings = await rewards(tx);
  // The roster was read before the activity. Authorize again after reading it: someone whose access ended in between, the
  // viewer included, is not shown (a later change answers the next request).
  const current = await teamMembers(tx, viewerId, teamId);
  if (!current) notFound();
  const still = new Set(current.map(member => member.id));
  return {
    teamId, today, members: members.filter(member => still.has(member.id)).map(member => {
      const days = [...(byPerson.get(member.id)?.values() ?? [])];
      return { ...member, ...progress(days.map(day => day.date), today, settings), days };
    }),
  };
}

export async function saveNote(tx: Tx, userId: string, date: string, note: string) {
  const earned = await tx.dailyPublication.findFirst({
    where: { userId, localDate: date, dayEarned: true }, select: { userId: true },
  });
  if (!earned) notFound();
  if (note) {
    await tx.dailyLearningNote.upsert({
      where: { userId_localDate: { userId, localDate: date } },
      update: { note }, create: { userId, localDate: date, note },
    });
  } else await tx.dailyLearningNote.deleteMany({ where: { userId, localDate: date } });
  return { date, note };
}

export async function savePin(tx: Tx, userId: string, artifactId: string, version: number, why: string | null) {
  if (why === null) {
    await tx.dailyProfilePin.deleteMany({ where: { userId, artifactId, version } });
  } else {
    const [available] = await visibleItems(tx, [{ artifactId, version, teamCopyId: null }], { publicOwnerId: userId, pinning: true });
    if (!available) notFound();
    // Taken in the same statement that checked it: a withdrawal after this moment changes publishedAt for good
    const publishedAt = available.publishedAt ?? null;
    await tx.dailyProfilePin.upsert({
      where: { userId_artifactId: { userId, artifactId } },
      create: { userId, artifactId, version, why, publishedAt, pinnedAt: new Date() }, update: { version, why, publishedAt, pinnedAt: new Date() },
    });
  }
  return publicPins(tx, userId);
}
