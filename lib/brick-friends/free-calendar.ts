import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { isTimeZone, TIME_ZONE_KEY } from '@/lib/brick-item-time';

type Slot = { start: string; end: string };
type Calendar = Slot & { free: Slot[]; busy: Slot[]; timeZone: string };
type Db = Prisma.TransactionClient;

// RFC 5545 §§3.6.4 and 3.8.2.6. Only explicitly published UTC free periods are
// positive evidence. A gap, a partial export or a list of events is never free.
// https://www.rfc-editor.org/rfc/rfc5545#section-3.6.4
function utc(text: string) {
  if (!/^\d{8}T\d{6}Z$/.test(text)) return null;
  const date = new Date(text.replace(/^(....)(..)(..)T(..)(..)(..)Z$/, '$1-$2-$3T$4:$5:$6Z'));
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString().replace(/[-:]/g, '').replace('.000', '') === text ? date.toISOString() : null;
}

export function readFreeBusy(text: string, now: Date, timeZone: string): Calendar | null {
  const lines = text.trim().replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const from = lines.indexOf('BEGIN:VFREEBUSY');
  const to = lines.indexOf('END:VFREEBUSY');
  if (lines[0] !== 'BEGIN:VCALENDAR' || lines.at(-1) !== 'END:VCALENDAR' ||
      !lines.includes('VERSION:2.0') || !lines.includes('METHOD:PUBLISH') ||
      from < 1 || to <= from || lines.filter(s => /^(BEGIN|END):/.test(s)).length !== 4) return null;
  let start: string | null = null;
  let end: string | null = null;
  const free: Slot[] = [];
  const busy: Slot[] = [];
  for (const line of lines.slice(from + 1, to)) {
    if (/^(UID|DTSTAMP|ORGANIZER|CONTACT|URL|COMMENT)[:;]/.test(line)) continue;
    if (line.startsWith('DTSTART:') && !start) {
      start = utc(line.slice('DTSTART:'.length));
      if (!start) return null;
    } else if (line.startsWith('DTEND:') && !end) {
      end = utc(line.slice('DTEND:'.length));
      if (!end) return null;
    } else {
      const match = /^FREEBUSY(?:;FBTYPE=(FREE|BUSY|BUSY-UNAVAILABLE|BUSY-TENTATIVE))?:(.+)$/.exec(line);
      if (!match) return null;
      for (const item of match[2].split(',')) {
        const parts = item.split('/');
        const a = utc(parts[0]), b = utc(parts[1]);
        if (parts.length !== 2 || !a || !b || a >= b) return null;
        (match[1] === 'FREE' ? free : busy).push({ start: a, end: b });
      }
    }
  }
  if (!start || !end || start >= end || end <= now.toISOString() || !free.length) return null;
  // No old or already-started slot, no reported slot outside the publish window.
  const upcoming = free.filter(x => x.start >= start && x.start > now.toISOString() && x.end <= end);
  return upcoming.length ? { start, end, free: upcoming, busy, timeZone } : null;
}

/**
 * A free/busy calendar already published to this Brick by its owner in their DM.
 * The .txt spelling also works with the existing plain text reader. No App is called.
 * No arbitrary attachment search, no URL retrieval, no model extraction. If a new
 * snapshot is incomplete, fail closed instead of reverting to an older schedule.
 */
export async function publishedCalendar(tx: Db, brickId: string, now = new Date()) {
  const brick = await tx.bot.findFirst({
    where: { id: brickId, roomId: null, enabled: true, deletedAt: null, goneAt: null },
    select: { ownerId: true },
  });
  if (!brick?.ownerId) return null;
  const file = await tx.botFile.findFirst({
    where: { botId: brickId, ownerId: brick.ownerId, source: 'person', chatKind: 'dm',
      name: { in: ['availability.ifb', 'availability.ifb.txt'] } },
    orderBy: { number: 'desc' },
    select: { id: true, textState: true, uploadProven: true, expiresAt: true, textChars: true },
  });
  if (!file?.uploadProven || file.textState !== 'kept' || (file.expiresAt && file.expiresAt <= now)) return null;
  const exists = await tx.$queryRaw<{id:string}[]>`SELECT id FROM bot_files WHERE id = ${file.id} FOR SHARE`;
  if (!exists.length) return null;
  const parts = await tx.botFilePart.findMany({ where: { botFileId: file.id }, orderBy: { number: 'asc' }, select: { text: true, start: true } });
  let text = '';
  for (const part of parts) {
    if (part.start !== text.length) return null;
    text += part.text;
  }
  if (text.length !== file.textChars) return null;
  const zone = await tx.userPreference.findUnique({ where: { userId_key: { userId: brick.ownerId, key: TIME_ZONE_KEY } }, select: { value: true } });
  const data = readFreeBusy(text, now, isTimeZone(zone?.value) ? zone.value : 'UTC');
  if (!data) return null;
  const seal = createHash('sha256').update(JSON.stringify([file.id, data])).digest('hex');
  return { data, seal };
}

export async function hasFreeCalendar(tx: Db, brickId: string) {
  return (await publishedCalendar(tx, brickId)) !== null;
}

// Exact allowlist on both servers. In particular, an extra sentence or a mixed
// question can never turn "Always" into permission to send other information.
export function asksForTimes(question: string, owner: string | null) {
  const text = question.trim().toLowerCase();
  const name = owner?.trim().toLowerCase();
  const starts = ['when are you free'];
  const ar = ['متى تكون متفرغ', 'متى تكونين متفرغة'];
  if (name) {
    starts.push(`when is ${name} free`);
    ar.push(`متى تكون ${name} متفرغة`, `متى يكون ${name} متفرغ`);
  }
  return starts.some(x => text.startsWith(x) && /^(?: for dinner)?(?: this week)?\?$/.test(text.slice(x.length)))
    || ar.some(x => text.startsWith(x) && /^(?: للعشاء)?(?: هذا الأسبوع)?؟$/.test(text.slice(x.length)));
}

// Reconstruct the permitted text on the authority that commits the answer.
// Even a worker's proposed text cannot be used for an automatic Send.
export function calendarWords(data: Calendar, arabic: boolean, until: Date) {
  const format = new Intl.DateTimeFormat(arabic ? 'ar-EG' : 'en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit',
    hour12: true, timeZone: data.timeZone, timeZoneName: 'short',
  });
  const lines = new Set<string>();
  for (const slot of data.free) {
    if (slot.end > until.toISOString()) continue;
    if (data.busy.some(x => x.start < slot.end && x.end > slot.start)) continue;
    const minute = 60 * 1000;
    const start = Math.ceil(Date.parse(slot.start) / minute) * minute;
    const end = Math.floor(Date.parse(slot.end) / minute) * minute;
    if (start < end) lines.add(`${format.format(start)} – ${format.format(end)}`);
  }
  return lines.size ? [arabic ? 'أوقات الفراغ' : 'Free times', ...lines].join('\n') : null;
}
