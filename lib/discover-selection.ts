import { listedMedia, type ListingMedia, type PublicMedia } from './listing-previews';
import { Prisma, type DiscoverCollectionEntry } from '@prisma/client';
import { canOpen, linkFollowsLatest, seesPublishedOnly } from '@/lib/artifacts';
import { discoverListingSql, type ItemRef } from '@/lib/discover';
import { namesOnPages, pageOwners, personFields, shownPeople } from '@/lib/discover-credit';
import { withNumbers, type Numbers } from '@/lib/discover-counts';
import type { Tx, Viewer } from '@/lib/discover-gallery';

export type Ref = { kind: ItemRef['kind']; subjectId: string };
export type Choice = Pick<DiscoverCollectionEntry, 'kind' | 'subjectId' | 'listingId' | 'epoch' | 'version'>;
export type Selection = Choice & PublicMedia & {
  ownerId: string | null;
  title: string;
  artifactKind: string | null;
  makerName: string | null;
  makerHandle: string | null;
  brickName: string | null;
  /** Whether this item may name its maker: a template, or a page whose owner's "Show my name" is on. */
  named?: boolean;
};

export const key = (item: Pick<Choice, 'kind' | 'subjectId'>) => item.kind + ':' + item.subjectId;

export function choice({ kind, subjectId, version, listingId, epoch }: Selection): Choice {
  return { kind, subjectId, version, listingId, epoch };
}

/** Only public fields. Neither the Orbit identity nor a reference to a running Brick leaves this boundary. */
export function entry(item: Selection, reviewReplacement = false) {
  const { kind, subjectId, version, title, listingId, epoch, artifactKind, makerName, makerHandle, brickName } = item;
  return { ...(item.pictures ? {pictures:item.pictures} : {}), ...(item.line ? {line:item.line} : {}), kind, subjectId, version, title, listingId, epoch, artifactKind, makerName, makerHandle, brickName, reviewReplacement, unavailable: false };
}

/** The public numbers and a signed-in viewer's own stars go with a list, so the game asks nothing more for each card. */
export async function withStars<T extends { kind: string; subjectId: string }>(tx: Tx, viewer: Viewer, items: T[]): Promise<(T & Partial<Numbers> & { starred?: boolean })[]> {
  const { signedIn, identifier } = viewer.person;
  if (!items.length) return items;
  const users = signedIn && identifier
    ? await tx.user.findMany({ where: { isGuest: false, OR: [{ uuid: identifier }, { email: identifier }] }, select: { id: true } })
    : [];
  if (users.length !== 1) return withNumbers(items, null, tx);
  const userId = users[0].id;
  const ids = (kind: Ref['kind']) => items.filter(item => item.kind === kind).map(item => item.subjectId);
  const named = (kind: string, subjectId: string) => kind + ':' + subjectId;
  const [pages, templates] = await Promise.all([
    tx.artifactStar.findMany({ where: { userId, artifactId: { in: ids('artifact') } }, select: { artifactId: true } }),
    tx.brickTemplateStar.findMany({ where: { userId, templateId: { in: ids('brick_template') } }, select: { templateId: true } }),
  ]);
  const starred = new Set([
    ...pages.map(star => named('artifact', star.artifactId)),
    ...templates.map(star => named('brick_template', star.templateId)),
  ]);
  return (await withNumbers(items, userId, tx)).map(item => ({ ...item, starred: starred.has(named(item.kind, item.subjectId)) }));
}

export function missing(item: Choice, reviewReplacement: boolean) {
  return {
    kind: item.kind, subjectId: item.subjectId, version: item.version, title: '', listingId: null, epoch: null,
    artifactKind: null, makerName: null, makerHandle: null, brickName: null, pictures: undefined, reviewReplacement, unavailable: true,
  };
}

/**
 * Same live read predicate as New, including indirect holds, bans and publication gates.
 * A template goes by its shared name and a page by the Brick it was made with; the person is named beside it only by the credit rule.
 */
export async function listed(tx: Tx, request: { refs: Choice[] | Ref[] } | { maker: string } | { admin: true }) {
  const now = new Date();
  if ('refs' in request && !request.refs.length) return [];
  const where = 'refs' in request ? Prisma.sql`AND (
    i.artifact_id = ANY(${request.refs.filter(r => r.kind === 'artifact').map(r => r.subjectId)}::text[]) OR
    i.brick_template_id = ANY(${request.refs.filter(r => r.kind === 'brick_template').map(r => r.subjectId)}::text[]))`
    : 'maker' in request ? Prisma.sql`AND COALESCE(a.owner_id, t.maker_id) = ${request.maker}` : Prisma.empty;
  const person = personFields(Prisma.sql`d."ownerId"`, Prisma.sql`d.named`, true);
  const rows = await tx.$queryRaw<(Selection & ListingMedia)[]>`
    SELECT d."mediaKeys", d.pick, d."blankTitle", d.introduction, d.kind, d."subjectId", d."listingId", d.epoch, d.version, d.title, d."artifactKind", d."ownerId",
           ${person.name} AS "makerName", ${person.handle} AS "makerHandle",
           CASE WHEN d.kind = 'brick_template' THEN d.title ELSE d.brick END AS "brickName", d.named
      FROM (
        SELECT CASE WHEN a.id IS NOT NULL THEN 'artifact' ELSE 'brick_template' END AS kind,
               COALESCE(a.id, t.id) AS "subjectId", COALESCE(a.owner_id, t.maker_id) AS "ownerId",
               l.id AS "listingId", l.epoch, l.version_number AS version, l.shown_title AS title,
               pv.pictures AS "mediaKeys", pv.choice AS pick, pv.blank AS "blankTitle", pv.line AS introduction,
               a.kind AS "artifactKind", a.maker_name AS brick, (a.id IS NULL OR ${namesOnPages(Prisma.sql`a.owner_id`)}) AS named, l.listed_at
          ${discoverListingSql(now)}
          ${where}
      ) d
      JOIN users u ON u.id = d."ownerId" AND NOT u.is_guest
      ORDER BY d.listed_at DESC, d."listingId" DESC`;
  return rows.map(listedMedia);
}

/** Private saves never confer access. Re-evaluate even a retained row, from the
 * viewer and chat vouched for by the game. No chat claim means no chat access. */
export async function privateItems(tx: Tx, refs: Choice[] | Ref[], ownerId: string, viewer: Viewer): Promise<Selection[]> {
  const pages = refs.filter(r => r.kind === 'artifact').map(r => r.subjectId);
  const templates = refs.filter(r => r.kind === 'brick_template').map(r => r.subjectId);
  const items: Selection[] = [];
  const blank = { listingId: null, epoch: null, makerName: null, makerHandle: null, brickName: null };
  if (pages.length) {
    const rows = await tx.artifact.findMany({ where: { id: { in: pages } }, select: {
      id: true, kind: true, title: true, ownerId: true, openScope: true, changeScope: true, expiresAt: true, chatKind: true, chatRef: true,
      followsLatest: true, latestVersion: true, publishedVersion: true, publishedTitle: true, makerName: true,
    } });
    const people = await pageOwners(tx, rows.flatMap(page => (page.ownerId ? [page.ownerId] : [])));
    const candidates: Selection[] = [];
    for (const page of rows) {
      const inChat = viewer.inChat && !!viewer.chat && viewer.chat.kind === page.chatKind && viewer.chat.ref === page.chatRef;
      const asker = { userId: ownerId, inChat };
      if (!canOpen(page, asker, new Date())) continue;
      const pinned = seesPublishedOnly(page, asker) && !linkFollowsLatest(page);
      const version = pinned ? page.publishedVersion : page.latestVersion;
      if (!version) continue;
      candidates.push({ ...blank, kind: 'artifact', subjectId: page.id, version, ownerId: page.ownerId,
        brickName: page.makerName, makerName: page.ownerId ? people.get(page.ownerId) ?? null : null,
        artifactKind: page.kind, title: pinned ? page.publishedTitle ?? page.title : page.title });
    }
    const versions = await tx.artifactVersion.findMany({
      where: { OR: candidates.map(v => ({ artifactId: v.subjectId, number: v.version })) },
      select: { artifactId: true },
    });
    const present = new Set(versions.map(v => v.artifactId));
    items.push(...candidates.filter(row => present.has(row.subjectId)));
  }
  if (templates.length) {
    const rows = await tx.$queryRaw<{ subjectId: string; ownerId: string; version: number; title: string }[]>`
      SELECT t.id AS "subjectId", t.maker_id AS "ownerId", v.number AS version, v.name AS title
      FROM brick_templates t JOIN bots b ON b.id = t.bot_id
      JOIN brick_template_versions v ON v.template_id = t.id AND v.number = t.current_version
      WHERE t.id = ANY(${templates}::text[]) AND t.stopped_at IS NULL AND b.deleted_at IS NULL`;
    const people = await shownPeople(tx, rows.map(row => row.ownerId));
    for (const row of rows) {
      items.push({ ...blank, ...row, kind: 'brick_template', artifactKind: null, brickName: row.title, makerName: people.get(row.ownerId) ?? null });
    }
  }
  return items;
}
