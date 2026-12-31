import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { recheckDelayMs } from '@/lib/discover';

/**
 * The words organisers write on a Showcase (its introduction, and each collection's title and introduction) pass the same automatic
 * check as a public collection's words before anyone else sees them. What last passed stays on show while new words are checked.
 * The works need no check here: each is shown only while it is on Discover, or to the universe's members alone.
 *
 * A subject is "u:<universe>" for a Showcase's introduction and "g:<collection>" for a collection. Words are asked about only while
 * the Showcase is open and people outside the universe could see them: a public universe's introduction, and an "Anyone"
 * collection, in a private universe too. Words only members see are never sent anywhere.
 */
type Tx = Prisma.TransactionClient;
type State = 'checking' | 'needs_changes' | 'cant_verify';
export type Verdict = 'public' | 'needs_changes' | 'cant_verify';

export const isShowcaseWords = (ref: string) => ref.startsWith('u:') || ref.startsWith('g:');

type Row = { title: string; intro: string; shownTitle: string | null; shownIntro: string; state: State | 'passed'; revision: number };

async function read(tx: Tx, ref: string, hold = false): Promise<Row | null> {
  const id = ref.slice(2);
  const lock = hold ? Prisma.sql`FOR UPDATE OF w` : Prisma.empty;
  const [row] = await tx.$queryRaw<Row[]>(ref.startsWith('u:')
    ? Prisma.sql`SELECT '' AS title, w.intro, NULL AS "shownTitle", w.shown_intro AS "shownIntro", w.words_state AS state,
        w.words_revision AS revision
      FROM showcases w JOIN universes u ON u.id = w.universe_id AND u.is_public
      WHERE w.universe_id = ${id} AND w.closed_at IS NULL ${lock}`
    : Prisma.sql`SELECT w.title, w.intro, w.shown_title AS "shownTitle", w.shown_intro AS "shownIntro", w.words_state AS state,
        w.words_revision AS revision
      FROM showcase_collections w JOIN showcases s ON s.universe_id = w.universe_id AND s.closed_at IS NULL
      WHERE w.id = ${id} AND w.audience = 'anyone' ${lock}`);
  return row ?? null;
}

/** The words a check of this subject is about, or null when there is nothing to ask. */
export async function showcaseWords(tx: Tx, ref: string) {
  const row = await read(tx, ref);
  // Words that could not be verified are asked again under a new revision (recheckShowcaseWords)
  if (!row || row.state === 'cant_verify') return null;
  return { revision: row.revision, state: row.state, title: row.title, intro: row.intro };
}

/**
 * A verdict on one revision of the words. `replace` is a second answer about words that already had one. A pass puts the words on
 * show. A refusal leaves what passed before; if it is the words on show that are now refused, they come down.
 */
export async function acceptShowcaseWords(tx: Tx, ref: string, revision: number, verdict: Verdict, replace: boolean): Promise<boolean> {
  const row = await read(tx, ref, true);
  if (!row || row.revision !== revision || !(replace ? ['passed', 'needs_changes'] : ['checking']).includes(row.state)) return false;
  const showcase = ref.startsWith('u:');
  const onShow = row.state === 'passed';
  const shown = verdict === 'public' ? { title: row.title, intro: row.intro } : onShow ? { title: null, intro: '' } : undefined;
  const data = {
    wordsState: verdict === 'public' ? 'passed' : verdict,
    wordsUpdatedAt: new Date(),
    ...(shown ? { shownIntro: shown.intro, ...(showcase ? {} : { shownTitle: shown.title }) } : {}),
  };
  if (showcase) await tx.showcase.update({ where: { universeId: ref.slice(2) }, data });
  else await tx.showcaseCollection.update({ where: { id: ref.slice(2) }, data });
  return true;
}

/** One page of the subjects waiting for a check, after `after`. */
export async function pendingShowcaseWords(limit: number, after?: string): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ ref: string }[]>(Prisma.sql`
    SELECT ref FROM (
      SELECT 'u:' || s.universe_id AS ref FROM showcases s JOIN universes u ON u.id = s.universe_id AND u.is_public
        WHERE s.words_state = 'checking' AND s.closed_at IS NULL
      UNION ALL
      SELECT 'g:' || c.id FROM showcase_collections c
        JOIN showcases s ON s.universe_id = c.universe_id AND s.closed_at IS NULL
        WHERE c.words_state = 'checking' AND c.audience = 'anyone'
    ) waiting
    ${after ? Prisma.sql`WHERE ref > ${after}` : Prisma.empty}
    ORDER BY ref LIMIT ${limit}`);
  return rows.map(row => row.ref);
}

/**
 * Asks again about words that could not be verified, once their wait is over. One page after `after`; answers where to go on from,
 * or nothing after the last page.
 */
export async function recheckShowcaseWords(limit: number, allowed: (ref: string) => Promise<boolean>, after?: string): Promise<string | undefined> {
  const rows = await prisma.$queryRaw<{ ref: string; revision: number; updatedAt: Date }[]>(Prisma.sql`
    SELECT ref, revision, "updatedAt" FROM (
      SELECT 'u:' || universe_id AS ref, words_revision AS revision, words_updated_at AS "updatedAt" FROM showcases
        WHERE words_state = 'cant_verify'
      UNION ALL
      SELECT 'g:' || id, words_revision, words_updated_at FROM showcase_collections WHERE words_state = 'cant_verify' AND audience = 'anyone'
    ) failed
    ${after ? Prisma.sql`WHERE ref > ${after}` : Prisma.empty}
    ORDER BY ref LIMIT ${limit}`);
  for (const row of rows) {
    if (row.updatedAt.getTime() + recheckDelayMs(row.revision + 1) > Date.now() || !(await allowed(row.ref))) continue;
    const where = { wordsRevision: row.revision, wordsState: 'cant_verify' };
    const data = { wordsState: 'checking', wordsRevision: row.revision + 1, wordsUpdatedAt: new Date() };
    if (row.ref.startsWith('u:')) await prisma.showcase.updateMany({ where: { ...where, universeId: row.ref.slice(2) }, data });
    else await prisma.showcaseCollection.updateMany({ where: { ...where, id: row.ref.slice(2) }, data });
  }
  return rows.length === limit ? rows[rows.length - 1].ref : undefined;
}
