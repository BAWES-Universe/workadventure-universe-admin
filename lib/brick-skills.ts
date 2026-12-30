import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { goalsRoom } from '@/lib/brick-items';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';
import { ownAiState } from '@/lib/bot-ai-credentials';
import { windowStart } from '@/lib/reply-limits';
import { getUniverseAiReplyLimits } from '@/lib/bot-limits';
import { readSkill, skillMd, type Checked, type RawFile, type ReadSkill, type SkillFile, type SkillProblem } from '@/lib/brick-skills/format';
import { unzip } from '@/lib/brick-skills/zip';
import { fetchFromGitHub, parseGitHubLink } from '@/lib/brick-skills/github';
import { asReleased, UNIVERSE_SKILLS, universeFiles, universeSkill } from '@/lib/brick-skills/universe';

/**
 * A Brick's skills (the approved redraw of item 21): the steps it follows for one kind of job, in the Agent Skills format. A skill is
 * words and files, never a tool, an App or a permission.
 *
 * One from a link or a file is a draft until its owner adds it: its files are looked over here, then the bot server has the Brick's own
 * AI read every one of them (that call is usage like any other), and only then can it be added. One that comes from Universe, or that
 * the owner taught in chat and saved, is added at once.
 */

export type SkillSource = 'taught' | 'link' | 'file' | 'universe';
export type SkillStatus = 'checking' | 'checked' | 'refused' | 'added';

export const MAX_SKILLS = 100;
const DRAFTS: SkillStatus[] = ['checking', 'checked', 'refused'];
/** A check whose server went away is handed out again after this long. */
const LEASE_MS = 5 * 60_000;
/** Before a check that could not run (the AI is resting, or no usage is left) is tried again. */
const WAIT_MS = 60_000;
const MAX_TRIES = 3;
/** A draft nobody added goes after this long. */
const DRAFT_MS = 24 * 60 * 60_000;

export interface SkillCard {
  id: string;
  title: string;
  description: string;
  source: SkillSource;
  /** Where it came from, for one from a link: `github.com/owner/repository`. */
  origin: string | null;
  on: boolean;
  addedAt: string;
  programs: number;
  files: number;
}

export interface SkillDetail extends Omit<SkillCard, 'files'> {
  status: SkillStatus;
  /** Why the check refused it. */
  reason: string | null;
  /** A check that has not run yet because the Brick's AI cannot be used right now. */
  waiting?: 'ai' | 'usage';
  /** For a draft: the skill of the same name it would take the place of. */
  replaces?: { title: string; source: SkillSource };
  files: SkillFile[];
}

type Row = Prisma.BrickSkillGetPayload<object>;

const filesOf = (row: { files: Prisma.JsonValue }) => (Array.isArray(row.files) ? row.files : []) as unknown as SkillFile[];

const cardOf = (row: Row): SkillCard => ({
  id: row.id,
  title: row.title,
  description: row.description,
  source: row.source as SkillSource,
  origin: row.origin,
  on: row.on,
  addedAt: row.createdAt.toISOString(),
  programs: row.programs,
  files: filesOf(row).length,
});

export interface UniverseChoice {
  name: string;
  title: { en: string; ar: string };
  about: { en: string; ar: string };
  added: boolean;
}

/** The Skills screen: what the Brick has, and what comes ready from Universe. */
export async function skillsOf(botId: string): Promise<{ skills: SkillCard[]; universe: UniverseChoice[] }> {
  const rows = await prisma.brickSkill.findMany({ where: { botId, status: 'added' }, orderBy: { createdAt: 'desc' } });
  return {
    skills: rows.flatMap(asReleased).map(cardOf),
    universe: UNIVERSE_SKILLS.map((skill) => ({ name: skill.name, title: skill.title, about: skill.about, added: rows.some((row) => row.name === skill.name && row.source === 'universe') })),
  };
}

async function mayUse(bot: { ownerId: string | null; aiProviderRef: string | null }, now: Date): Promise<boolean> {
  if (!bot.ownerId || !bot.aiProviderRef) return false;
  return bot.aiProviderRef !== UNIVERSE_AI_REF || (await goalsRoom(bot.ownerId, now)).ok;
}

/** One skill or draft, with every file, so its owner can read all of it. */
export async function skillOf(botId: string, id: string, now: Date = new Date()): Promise<SkillDetail | null> {
  const [row] = (await prisma.brickSkill.findMany({ where: { id, botId }, take: 1 })).flatMap(asReleased);
  if (!row) return null;
  let waiting: SkillDetail['waiting'];
  if (row.status === 'checking') {
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: botId }, select: { ownerId: true, aiProviderRef: true } });
    if ((await ownAiState(botId)) !== 'ready') waiting = 'ai';
    else if (!(await mayUse(bot, now))) waiting = 'usage';
  }
  const [same] = row.status === 'added' ? [] : (await prisma.brickSkill.findMany({ where: { botId, name: row.name, status: 'added' }, take: 1, select: { name: true, title: true, source: true } })).flatMap(asReleased);
  return {
    ...cardOf(row),
    status: row.status as SkillStatus,
    reason: row.reason,
    ...(waiting ? { waiting } : {}),
    ...(same ? { replaces: { title: same.title, source: same.source as SkillSource } } : {}),
    files: filesOf(row),
  };
}

export type SkillFrom = { link: string } | { zip: Buffer } | { files: SkillFile[] };

async function readFrom(from: SkillFrom): Promise<Checked<ReadSkill & { source: SkillSource; origin: string | null }>> {
  let raw: Checked<RawFile[]>;
  let origin: string | null = null;
  if ('link' in from) {
    const link = parseGitHubLink(from.link);
    if (!link) return { ok: false, problem: 'bad_link' };
    origin = `github.com/${link.owner}/${link.repo}`;
    raw = await fetchFromGitHub(link);
  } else if ('zip' in from) {
    raw = unzip(from.zip);
  } else {
    raw = { ok: true, value: from.files.map((file) => ({ path: file.path, bytes: Buffer.from(file.text, 'utf8') })) };
  }
  if (!raw.ok) return raw;
  const read = readSkill(raw.value);
  return read.ok ? { ok: true, value: { ...read.value, source: 'link' in from ? 'link' : 'file', origin } } : read;
}

/** "Look": reads the files and, if they pass, keeps them as a draft for the check. One draft a Brick at a time. */
export async function lookAt(botId: string, from: SkillFrom): Promise<Checked<{ id: string }>> {
  const read = await readFrom(from);
  if (!read.ok) return read;
  const { name, title, description, files, programs, source, origin } = read.value;
  const [, row] = await prisma.$transaction([
    prisma.brickSkill.deleteMany({ where: { botId, status: { in: DRAFTS } } }),
    prisma.brickSkill.create({ data: { botId, name, title, description, source, origin, files: files as unknown as Prisma.InputJsonValue, programs, status: 'checking' } }),
  ]);
  return { ok: true, value: { id: row.id } };
}

/** One from Universe that this release withdrew is shown to nobody, so it goes before it can take a place in the list or hold a name. */
async function dropWithdrawn(tx: Prisma.TransactionClient, botId: string): Promise<void> {
  const rows = await tx.brickSkill.findMany({ where: { botId, status: 'added', source: 'universe' }, select: { id: true, name: true, source: true } });
  const gone = rows.filter((row) => !asReleased(row).length).map((row) => row.id);
  if (gone.length) await tx.brickSkill.deleteMany({ where: { id: { in: gone } } });
}

/** "Add to …": only a draft that passed the check, in place of one of the same name. */
export async function addSkill(botId: string, id: string): Promise<'added' | 'full' | 'not_checked'> {
  const full = new Error('full');
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await tx.brickSkill.findFirst({ where: { id, botId, status: 'checked' }, select: { name: true } });
      if (!row) return 'not_checked';
      // The draft is taken first, which holds it: after a Cancel that got there first, nothing is replaced
      const { count } = await tx.brickSkill.updateMany({ where: { id, botId, status: 'checked' }, data: { status: 'added', on: true, createdAt: new Date() } });
      if (!count) return 'not_checked';
      await tx.brickSkill.deleteMany({ where: { botId, name: row.name, status: 'added', id: { not: id } } });
      await dropWithdrawn(tx, botId);
      // A full list is left exactly as it was, the draft too
      if ((await tx.brickSkill.count({ where: { botId, status: 'added' } })) > MAX_SKILLS) throw full;
      return 'added';
    });
  } catch (error) {
    if (error === full) return 'full';
    throw error;
  }
}

export async function cancelDraft(botId: string, id: string): Promise<void> {
  await prisma.brickSkill.deleteMany({ where: { id, botId, status: { in: DRAFTS } } });
}

export async function setSkillOn(botId: string, id: string, on: boolean): Promise<boolean> {
  return (await prisma.brickSkill.updateMany({ where: { id, botId, status: 'added' }, data: { on } })).count > 0;
}

export async function removeSkill(botId: string, id: string): Promise<boolean> {
  return (await prisma.brickSkill.deleteMany({ where: { id, botId, status: 'added' } })).count > 0;
}

async function freeName(tx: Prisma.TransactionClient, botId: string, name: string): Promise<string> {
  const taken = new Set((await tx.brickSkill.findMany({ where: { botId, status: 'added' }, select: { name: true } })).map((row) => row.name));
  let next = 2;
  while (taken.has(`${name.slice(0, 60)}-${next}`)) next++;
  return `${name.slice(0, 60)}-${next}`;
}

async function addOwn(botId: string, data: { name: string; title: string; description: string; source: SkillSource; files: SkillFile[] }): Promise<'added' | 'full'> {
  return prisma.$transaction(async (tx) => {
    // Nothing is replaced unseen. Their own newer steps for the same job, or the same Universe skill again, take its place; of two
    // other skills with one name, both stay and one takes the next free one. A taught job is the same only by its whole title: its
    // name keeps Latin letters alone, so titles in other letters can share one
    const same = data.source === 'taught' ? { title: data.title } : { name: data.name };
    await dropWithdrawn(tx, botId);
    const mine = await tx.brickSkill.findFirst({ where: { botId, status: 'added', source: data.source, ...same }, select: { id: true, name: true } });
    // Said before anything is changed: a full list is left exactly as it was
    if (!mine && (await tx.brickSkill.count({ where: { botId, status: 'added' } })) >= MAX_SKILLS) return 'full';
    let name = mine?.name ?? data.name;
    if (mine) await tx.brickSkill.delete({ where: { id: mine.id } });
    else {
      const other = await tx.brickSkill.findFirst({ where: { botId, name, status: 'added' }, select: { id: true, source: true } });
      // One from Universe is known by its name, so it keeps it and the newcomer moves
      if (other?.source === 'universe') name = await freeName(tx, botId, name);
      else if (other) await tx.brickSkill.update({ where: { id: other.id }, data: { name: await freeName(tx, botId, name) } });
    }
    await tx.brickSkill.create({ data: { ...data, name, botId, files: data.files as unknown as Prisma.InputJsonValue, status: 'added' } });
    return 'added';
  });
}

export async function addUniverseSkill(botId: string, name: string, language: 'en' | 'ar' = 'en'): Promise<'added' | 'full' | 'unknown'> {
  const skill = universeSkill(name);
  if (!skill) return 'unknown';
  return addOwn(botId, { name, title: skill.title[language], description: skill.description, source: 'universe', files: universeFiles(skill) });
}

/** The name a taught skill is filed under: its title in the format's letters, or a plain one for a title written in other letters. */
export function nameFor(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56)
    .replace(/-+$/, '');
  if (slug.length >= 3) return slug;
  // The same title gets the same name, so saving it again takes its place
  let hash = 0;
  for (const char of title.trim()) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
  return `skill-${hash.toString(36)}`;
}

/** "Save skill" in chat: exactly the title and steps the card showed. */
export async function teachSkill(botId: string, title: string, steps: string): Promise<'added' | 'full'> {
  const name = nameFor(title);
  const description = `Use when asked to: ${title}. ${steps}`.replace(/\s+/g, ' ').slice(0, 1024);
  return addOwn(botId, { name, title, description, source: 'taught', files: [{ path: 'SKILL.md', text: skillMd(name, description, `# ${title}\n\n${steps}`) }] });
}

export interface EnabledSkill {
  name: string;
  title: string;
  description: string;
  /** Written by someone other than its owner or us: while the Brick follows it, anything an App would change waits for a yes. */
  third?: boolean;
}

/** Written by someone other than its owner or us. */
const byOthers = (source: string) => source === 'link' || source === 'file';

/** What the bot server tells a Brick: the skills that are on. */
export async function enabledSkills(botIds: string[]): Promise<Map<string, EnabledSkill[]>> {
  const rows = botIds.length
    ? await prisma.brickSkill.findMany({
        where: { botId: { in: botIds }, status: 'added', on: true },
        orderBy: { createdAt: 'asc' },
        select: { botId: true, name: true, title: true, description: true, source: true },
      })
    : [];
  const byBot = new Map<string, EnabledSkill[]>();
  for (const { botId, name, title, description, source } of rows.flatMap(asReleased)) {
    byBot.set(botId, [...(byBot.get(botId) ?? []), { name, title, description, ...(byOthers(source) ? { third: true } : {}) }]);
  }
  return byBot;
}

/** One file of a skill that is on, for the Brick to read; SKILL.md when no file is named. Who wrote it is said with the words themselves. */
export async function readSkillFile(botId: string, name: string, path = 'SKILL.md'): Promise<{ text: string; files: string[]; third: boolean } | null> {
  const [row] = (await prisma.brickSkill.findMany({ where: { botId, name, status: 'added', on: true }, take: 1, select: { name: true, files: true, source: true } })).flatMap(asReleased);
  if (!row) return null;
  const files = filesOf(row);
  const file = files.find((one) => one.path === path.replace(/^\.\//, ''));
  return file ? { text: file.text, files: files.map((one) => one.path), third: byOthers(row.source) } : null;
}

export interface SkillCheck {
  id: string;
  lease: string;
  botId: string;
  userId: string;
  title: string;
  files: SkillFile[];
}

const LIVE_BRICK = { roomId: null, deletedAt: null, enabled: true, ownerId: { not: null } } as const;

/** At most one draft for the bot server to check now. */
export async function claimCheck(now: Date = new Date()): Promise<SkillCheck | null> {
  await prisma.brickSkill.deleteMany({ where: { status: { in: DRAFTS }, createdAt: { lt: new Date(now.getTime() - DRAFT_MS) } } });
  const due = await prisma.brickSkill.findMany({
    where: { status: 'checking', OR: [{ claimedUntil: null }, { claimedUntil: { lte: now } }], bot: LIVE_BRICK },
    orderBy: { createdAt: 'asc' },
    take: 10,
    include: { bot: { select: { ownerId: true, aiProviderRef: true, owner: { select: { uuid: true } } } } },
  });
  for (const row of due) {
    const asRead = { id: row.id, status: 'checking', claimedUntil: row.claimedUntil };
    if (row.attempts >= MAX_TRIES) {
      await prisma.brickSkill.updateMany({ where: asRead, data: { status: 'refused', reason: 'check_failed', lease: null, claimedUntil: null } });
      continue;
    }
    const ai = await ownAiState(row.botId);
    if (ai !== 'ready' || !(await mayUse(row.bot, now))) {
      await prisma.brickSkill.updateMany({ where: asRead, data: { claimedUntil: new Date(now.getTime() + WAIT_MS), ...(ai === 'gone' ? { attempts: { increment: 1 } } : {}) } });
      continue;
    }
    const lease = randomUUID();
    const { count } = await prisma.brickSkill.updateMany({ where: asRead, data: { lease, claimedUntil: new Date(now.getTime() + LEASE_MS), attempts: { increment: 1 } } });
    if (!count) continue;
    // A check on Universe AI is use of the owner's usage window like any other
    if (row.bot.aiProviderRef === UNIVERSE_AI_REF) await windowStart(`ua:person:${row.bot.ownerId}`, (await getUniverseAiReplyLimits()).windowHours, now);
    return { id: row.id, lease, botId: row.botId, userId: row.bot.owner!.uuid, title: row.title, files: filesOf(row) };
  }
  return null;
}

/**
 * Asked before each part of a check: whether it is still wanted (not cancelled or replaced) and the owner still has usage for it.
 * A yes keeps the check with this server for another lease.
 */
export async function stillWanted(id: string, lease: string, now: Date = new Date()): Promise<boolean> {
  const row = await prisma.brickSkill.findFirst({ where: { id, lease, status: 'checking', bot: LIVE_BRICK }, select: { bot: { select: { ownerId: true, aiProviderRef: true } } } });
  if (!row || !(await mayUse(row.bot, now))) return false;
  return (await prisma.brickSkill.updateMany({ where: { id, lease, status: 'checking' }, data: { claimedUntil: new Date(now.getTime() + LEASE_MS) } })).count > 0;
}

/** What the check found. A harmful skill's files are dropped: there is nothing more to do with them. */
export async function takeVerdict(id: string, lease: string, ok: boolean, reason: string): Promise<boolean> {
  const { count } = await prisma.brickSkill.updateMany({
    where: { id, lease, status: 'checking' },
    data: ok ? { status: 'checked', lease: null, claimedUntil: null } : { status: 'refused', reason: reason.slice(0, 300) || 'harmful', files: [], lease: null, claimedUntil: null },
  });
  return count > 0;
}

/** A check that did not finish waits and is tried again. Only one that broke counts as a try. */
export async function putBackCheck(id: string, lease: string, broke: boolean, now: Date = new Date()): Promise<void> {
  await prisma.brickSkill.updateMany({
    where: { id, lease, status: 'checking' },
    data: { lease: null, claimedUntil: new Date(now.getTime() + (broke ? 0 : WAIT_MS)), ...(broke ? {} : { attempts: { decrement: 1 } }) },
  });
}

export type { SkillProblem };
