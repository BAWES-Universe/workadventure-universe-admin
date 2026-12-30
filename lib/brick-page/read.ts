import { prisma } from '@/lib/db';
import { home, PAGE, pageAccess, type Grant } from './access';
import { workFor } from './work';

type Skill = { id: string; topic: string; title?: string; taught?: number; from?: string; hidden?: boolean };
type Line = {
  id: string; kind: string; topic?: string; title?: string; learner?: string; person: string; when: string; hidden?: boolean;
};

// Lines are read this many at a time, so a long record never means one query for each line.
const BATCH = 100;

const select = {
  id: true, botId: true, giverId: true, learnerId: true, kind: true, topic: true, title: true,
  thankedAt: true, revokedAt: true, hidden: true, giver: { select: { name: true } },
} as const;

/** Runs the same check for many Bricks, a few at a time so one page never takes every database connection. */
async function inGroups<T>(items: T[], run: (item: T) => Promise<unknown>) {
  for (let i = 0; i < items.length; i += 10) await Promise.all(items.slice(i, i + 10).map(run));
}

// Newest thanks first. A lesson nobody has thanked yet counts as newest, as the database orders it.
function newest(a: { id: string; at: string | null }, b: { id: string; at: string | null }) {
  if (a.at !== b.at) return a.at === null ? -1 : b.at === null ? 1 : b.at.localeCompare(a.at);
  return a.id.localeCompare(b.id);
}

/** The time a line is sorted by stays inside this file. */
function withoutAt<T extends { at: unknown }>(line: T): Omit<T, 'at'> {
  const copy: Omit<T, 'at'> & { at?: unknown } = { ...line };
  delete copy.at;
  return copy;
}

export function forViewer(viewer: string) {
  // Keep these decisions for one request only. Ancestry never recursively expands another page.
  const seen = new Map<string, Promise<Grant | null>>();
  function access(id: string) {
    if (!seen.has(id)) seen.set(id, pageAccess(id, viewer));
    return seen.get(id)!;
  }

  async function history({ bot, own, ownerId }: Grant) {
    const hiddenSkills = bot.brickPageSettings?.hiddenSkills ?? [];
    const checked = new Set<string>();
    const blocked = new Set<string>();
    // Blocks between either of these two and everyone on a batch of lines, in two queries.
    async function check(others: string[]) {
      const fresh = [...new Set(others)].filter(id => !checked.has(id));
      if (!fresh.length) return;
      fresh.forEach(id => checked.add(id));
      const mine = [...new Set([ownerId, viewer])];
      const [blocks, pairs] = await Promise.all([
        prisma.playerBlock.findMany({
          where: { OR: [{ blockerId: { in: mine }, blockedId: { in: fresh } }, { blockerId: { in: fresh }, blockedId: { in: mine } }] },
          select: { blockerId: true, blockedId: true },
        }),
        prisma.friendship.findMany({
          where: { status: 'blocked', OR: [{ user1Id: { in: mine }, user2Id: { in: fresh } }, { user1Id: { in: fresh }, user2Id: { in: mine } }] },
          select: { user1Id: true, user2Id: true },
        }),
      ]);
      for (const [a, b] of [
        ...blocks.map(x => [x.blockerId, x.blockedId]), ...pairs.map(x => [x.user1Id, x.user2Id]),
      ]) {
        if (mine.includes(a) && a !== b) blocked.add(b);
        if (mine.includes(b) && a !== b) blocked.add(a);
      }
    }

    const people: string[] = [];
    let helped: (Line & { at: string })[] = [];
    let learned: (Skill & { at: string | null })[] = [];
    const taught = new Map<string, { topic: string; title?: string; to: Set<string> }>();
    let after: string | undefined;
    for (;;) {
      const rows = await prisma.brickHelp.findMany({
        where: { OR: [{ botId: bot.id }, { learnerId: bot.id }], ...(after ? { id: { gt: after } } : {}) },
        select, orderBy: { id: 'asc' }, take: BATCH,
      });
      const partnerOf = (row: (typeof rows)[number]) => row.learnerId === bot.id ? row.botId : row.learnerId;
      await inGroups([...new Set(rows.map(partnerOf).filter((id): id is string => !!id))], access);
      const found = await Promise.all(rows.map(async row => {
        const learning = row.learnerId === bot.id;
        const partnerId = partnerOf(row);
        const partner = partnerId ? await access(partnerId) : null;
        if (partnerId && !partner) return null;
        if (row.learnerId && row.giverId !== (learning ? ownerId : partner?.ownerId)) return null;
        const other = learning ? partner?.ownerId : row.giverId;
        if (!other || other === ownerId) return null;
        return { row, learning, partner, other };
      }));
      const shown = found.filter(line => line !== null);
      await check(shown.map(line => line.other));
      for (const { row, learning, partner, other } of shown) {
        if (blocked.has(other)) continue;
        const title = row.topic === 'custom' && row.title ? row.title : undefined;
        const at = row.thankedAt?.toISOString() ?? null;
        if (row.topic && partner) {
          if (learning) {
            const id = 'learned:' + row.id;
            if (own || !hiddenSkills.includes(id)) {
              learned.push({ id, topic: row.topic, ...(title ? { title } : {}), from: partner.bot.name, at });
            }
            continue;
          }
          const key = title ? row.topic + ':' + title : row.topic;
          const entry = taught.get(key) ?? { topic: row.topic, title, to: new Set<string>() };
          entry.to.add(partner.bot.id);
          taught.set(key, entry);
        }
        if (!at || row.revokedAt || learning) continue;
        people.push(row.giverId);
        if (row.hidden && !own) continue;
        helped.push({
          id: row.id, kind: row.kind, person: row.giver.name ?? '', when: at, at,
          ...(row.topic && partner ? { topic: row.topic, ...(title ? { title } : {}), learner: partner.bot.name } : {}),
          ...(own ? { hidden: row.hidden } : {}),
        });
      }
      // Only a page of each list is kept. The totals above count every line.
      helped = helped.sort(newest).slice(0, PAGE);
      learned = learned.sort(newest).slice(0, PAGE);
      if (rows.length < BATCH) break;
      after = rows[rows.length - 1].id;
    }
    const skills: Skill[] = [...taught]
      .sort(([a, x], [b, y]) => y.to.size - x.to.size || a.localeCompare(b))
      .map(([key, { topic, title, to }]) => ({ id: 'taught:' + key, topic, ...(title ? { title } : {}), taught: to.size }));
    skills.push(...learned.map(withoutAt));
    const visibleSkills = skills.flatMap(skill => {
      const hidden = hiddenSkills.includes(skill.id);
      return own ? [{ ...skill, hidden }] : hidden ? [] : [skill];
    }).slice(0, PAGE);
    return { skills: visibleSkills, helped: helped.map(withoutAt) as Line[], people };
  }

  async function page(id: string) {
    const grant = await access(id);
    if (!grant) return null;
    const { bot, own, ownerId, visibility } = grant;
    const who = await prisma.user.findUnique({ where: { id: viewer }, select: { uuid: true, isGuest: true } });
    if (!who || who.isGuest) return null;
    const { skills, helped, people } = await history(grant);
    const work = await workFor(id, viewer, who.uuid);
    if (!own && !skills.length && !helped.length && !work.length && !people.length) return null;
    const parent = bot.madeByBrickId ? await access(bot.madeByBrickId) : null;
    const children = await prisma.bot.findMany({
      where: { ownerId, madeByBrickId: id, roomId: null, deletedAt: null }, select: { id: true },
    });
    let madeCount = 0;
    await inGroups(children, async child => { if (await access(child.id)) madeCount++; });
    const visit = await home(id, viewer);
    return {
      id, name: bot.name, description: bot.description, ownerName: bot.owner?.name ?? '',
      since: bot.createdAt.toISOString(), own, ...(own ? { visibility } : {}),
      ...(bot.characterTextureId ? { look: bot.characterTextureId } : {}),
      ...(parent?.ownerId === ownerId ? { madeBy: parent.bot.name } : {}), madeCount,
      ...(visit ? { visit } : {}), thanks: people.length, people: new Set(people).size,
      skills, helped, work,
    };
  }

  async function person(uuid: string) {
    const rows = await prisma.bot.findMany({
      where: { owner: { uuid, isGuest: false }, roomId: null, deletedAt: null }, select: { id: true },
    });
    const bricks: { id: string; name: string; thanks: number }[] = [];
    const helped: (Line & { brick: string; brickId: string })[] = [];
    const people = new Set<string>();
    let thanks = 0;
    for (const { id } of rows) {
      const grant = await access(id);
      if (!grant) continue;
      const record = await history(grant);
      if (!grant.own && !record.people.length && !record.skills.length) {
        // Match the same empty-page rule even for a Brick with no thanks yet.
        if (!(await page(id))) continue;
      }
      bricks.push({ id, name: grant.bot.name, thanks: record.people.length });
      for (const line of record.helped) helped.push({ ...line, brick: grant.bot.name, brickId: id });
      for (const giver of record.people) people.add(giver);
      thanks += record.people.length;
    }
    helped.sort((a, b) => b.when.localeCompare(a.when));
    return { bricks: bricks.slice(0, PAGE), thanks, people: people.size, helped: helped.slice(0, PAGE) };
  }
  return { page, person, history };
}
