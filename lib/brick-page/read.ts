import { prisma } from '@/lib/db';
import { home, pageAccess, relation, type Grant } from './access';
import { workFor } from './work';

type Skill = { id: string; topic: string; taught?: number; from?: string; hidden?: boolean };
type Line = {
  id: string; kind: string; topic?: string; learner?: string; person: string; when: string; hidden?: boolean;
};

export function forViewer(viewer: string) {
  // Keep these decisions for one request only. Ancestry never recursively expands another page.
  const seen = new Map<string, Promise<Grant | null>>();
  function access(id: string) {
    if (!seen.has(id)) seen.set(id, pageAccess(id, viewer));
    return seen.get(id)!;
  }
  async function history({ bot, own, ownerId }: Grant) {
    const rows = await prisma.brickHelp.findMany({
      where: { OR: [{ botId: bot.id }, { learnerId: bot.id }] },
      select: {
        id: true, botId: true, giverId: true, learnerId: true, kind: true, topic: true,
        thankedAt: true, revokedAt: true, hidden: true, giver: { select: { name: true } },
      }, orderBy: [{ thankedAt: 'desc' }, { id: 'asc' }],
    });
    const people: string[] = [];
    const helped: Line[] = [];
    const skills: Skill[] = [];
    const taught = new Map<string, Set<string>>();
    for (const row of rows) {
      const learning = row.learnerId === bot.id;
      const partnerId = learning ? row.botId : row.learnerId;
      const partner = partnerId ? await access(partnerId) : null;
      if (partnerId && !partner) continue;
      if (row.learnerId && row.giverId !== (learning ? ownerId : partner?.ownerId)) continue;
      const other = learning ? partner?.ownerId : row.giverId;
      if (!other || other === ownerId || await relation(ownerId, other) === 'blocked' ||
          await relation(viewer, other) === 'blocked') continue;
      if (row.topic && partner) {
        if (learning) {
          skills.push({ id: 'learned:' + row.id, topic: row.topic, from: partner.bot.name });
          continue;
        }
        const recipients = taught.get(row.topic) ?? new Set<string>();
        recipients.add(partner.bot.id);
        taught.set(row.topic, recipients);
      }
      if (!row.thankedAt || row.revokedAt || learning) continue;
      people.push(row.giverId);
      if (row.hidden && !own) continue;
      helped.push({
        id: row.id, kind: row.kind, person: row.giver.name ?? '', when: row.thankedAt.toISOString(),
        ...(row.topic && partner ? { topic: row.topic, learner: partner.bot.name } : {}),
        ...(own ? { hidden: row.hidden } : {}),
      });
    }
    for (const [topic, set] of taught) skills.unshift({ id: 'taught:' + topic, topic, taught: set.size });
    const visibleSkills = skills.flatMap(skill => {
      const hidden = bot.brickPageSettings?.hiddenSkills.includes(skill.id) ?? false;
      return own ? [{ ...skill, hidden }] : hidden ? [] : [skill];
    });
    return { skills: visibleSkills, helped, people };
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
    for (const child of children) if (await access(child.id)) madeCount++;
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
    return { bricks, thanks, people: people.size, helped };
  }
  return { page, person, history };
}
