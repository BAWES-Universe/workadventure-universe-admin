import { Prisma, type PageOpening, type PrismaClient } from '@prisma/client';
import { prisma } from '@/lib/db';
import { inspectSubject, openedText, pageNeed, pageSource } from '@/lib/decisions/content';
import { GATE_TIMEOUT_MS, withDeadline } from '@/lib/decisions/engine';
import { failSubject } from '@/lib/decisions/receipt';
import { DECISION_IMAGE_BYTES } from '@/lib/decisions/provider-media';
import { recheckListing } from '@/lib/discover';
import { OpenerError, PAGE_VIEWS, openOverSocket, type OpenAnswer, type OpenPage } from './client';
import { readOpenerSettings, type OpenerValues } from './settings';

/**
 * The step between "this page draws things" and the decision models. A version that reading cannot show waits while the page
 * opener shows it; only a page that loaded, stayed inside its own files and was pictured whole goes on to the models. Everything
 * else is "can't check" with its reason, never a quiet pass. An opener that is down costs nothing: the page stays Checking.
 *
 * A few pictures do not show everything a page can do. What was covered is kept on the row; reports and holds stay the safety net.
 */

/** Why an opening did not give a full look. */
export type OpeningCause =
  | 'too_big' | 'sound_or_motion' | 'unreadable' | 'blank' | 'needs_network' | 'needs_3d' | 'frames' | 'too_long' | 'left_page'
  | 'pictures_missed' | 'too_much_text' | 'has_secret' | 'pictures_too_big' | 'slow' | 'crashed' | 'opener_refused' | 'opener_failed'
  | 'opener_bad_answer';
/** Causes a change of the settings can fix: those pages are asked again when the settings are saved. */
const FIXABLE: OpeningCause[] = ['too_big', 'slow', 'crashed', 'too_much_text', 'too_long', 'unreadable', 'pictures_missed', 'pictures_too_big'];
/** Longest one read of a version's files may take, and how often a file that cannot be read is tried (about four hours). */
const READ_MS = 60_000;
const READ_TRIES = 12;
const LONGEST_WAIT_MS = 30 * 60_000;
/** Waiting on the opener itself, never counted against a page. */
const OUTAGES = new Set(['opener_down', 'no_sandbox', 'opener_busy']);

const WAIT_MS = 30_000;
const PER_KICK = 25;
/** Content is kept at least this long, so the jobs of a page just opened are in line before anything looks for leftovers. */
const KEEP_MS = 10 * 60_000;

export interface PageStep {
  /**
   * May this version be put in line for the models? `wait`: it is being opened (or could not be). `settle`: the picture check
   * decides for real, so a page that cannot be shown is answered "can't check" now. `watching`: the picture model being tried.
   */
  check(ref: string, fingerprint: string, settle: boolean, watching?: string | null): Promise<'go' | 'wait'>;
  /**
   * Opened pages the model being tried has no job for yet. They are put in line at once: its own walk of the shelves can take
   * longer to come back round than an opened page is kept.
   */
  unasked(revisionId: string): Promise<string[]>;
  /** Deletes the words and pictures nothing is left to decide about. */
  sweep(): Promise<void>;
  /** Opens what is in line, in the background. One run at a time. */
  kick(): void;
  /** Resolves when the run in progress ends. */
  idle(): Promise<void>;
}

type Outcome =
  | { status: 'ready'; words: string; pictures: Array<{ view: string; ref: string }> }
  | { status: 'retry'; cause: OpeningCause }
  | { status: 'unverifiable'; cause: OpeningCause };

/** What one answer of the box is worth. */
export function judge(answer: OpenAnswer): Outcome {
  const no = (cause: OpeningCause): Outcome => ({ status: 'unverifiable', cause });
  if (answer.status === 'crashed') return { status: 'retry', cause: 'crashed' };
  if (answer.left) return no('left_page');
  // It asked for something that is not one of its files, so what a viewer sees was not all seen
  if (answer.outside > 0) return no('needs_network');
  if (answer.gaps.includes('webrtc')) return no('needs_network');
  if (answer.gaps.includes('3d')) return no('needs_3d');
  if (answer.gaps.includes('frames')) return no('frames');
  if (answer.status === 'slow') return { status: 'retry', cause: 'slow' };
  if (answer.status === 'blank') return no('blank');
  if (answer.wordsCut) return no('too_much_text');
  // Part of it lies where no picture was taken
  if (answer.gaps.includes('scroll')) return no('too_long');
  if (answer.imagesShown < answer.imagesGiven) return no('pictures_missed');
  const views = new Set(answer.pictures.map((picture) => picture.view));
  if (PAGE_VIEWS.some((view) => !views.has(view))) return { status: 'retry', cause: 'slow' };
  const pictures = answer.pictures.map(({ view, data }) => ({ view, ref: 'data:image/jpeg;base64,' + data.toString('base64') }));
  if (pictures.reduce((total, { ref }) => total + ref.length, 0) > DECISION_IMAGE_BYTES) return no('pictures_too_big');
  return { status: 'ready', words: answer.words, pictures };
}

export function createPageStep(options: { db?: PrismaClient; open?: OpenPage; now?: () => Date } = {}): PageStep {
  const database = () => options.db ?? prisma;
  const open = options.open ?? openOverSocket();
  const now = options.now ?? (() => new Date());
  let running: Promise<void> | null = null;

  const where = (ref: string, fingerprint: string) => ({ subjectRef_fingerprint: { subjectRef: ref, fingerprint } });

  async function check(ref: string, fingerprint: string, settle: boolean, watching: string | null = null): Promise<'go' | 'wait'> {
    if (!ref.startsWith('l:')) return 'go';
    const db = database();
    const row = await db.pageOpening.findUnique({ where: where(ref, fingerprint), select: { status: true } });
    if (row) {
      if (row.status === 'static' || row.status === 'ready') return 'go';
      if (row.status === 'unverifiable') {
        if (!settle) return 'go';
        await db.$transaction((tx) => failSubject(tx, ref, fingerprint, 'coverage_missing'));
        return 'wait';
      }
      // Its content was deleted after a verdict, and the question is open again: for real, or for a model being tried that has not seen it
      const unseen = row.status === 'done' && (settle || (!!watching && !(await db.decisionJob.findFirst({
        where: { subjectRef: ref, fingerprint, slot: 'picture-check', mode: 'shadow', revisionId: watching }, select: { id: true },
      }))));
      if (unseen) {
        await db.pageOpening.updateMany({ where: { subjectRef: ref, fingerprint, status: 'done' }, data: { status: 'pending', attempts: 0, cause: null, leaseUntil: null, runAfter: now() } });
      }
      return 'wait';
    }
    let need;
    try {
      need = await withDeadline(() => pageNeed(db, ref), READ_MS);
    } catch {
      // The files could not be read: in line, where the tries are counted and the cause is shown
      await db.pageOpening.createMany({ data: [{ subjectRef: ref, fingerprint, status: 'pending', cause: 'storage_unavailable', runAfter: now() }], skipDuplicates: true });
      return 'wait';
    }
    // Not readable now, or another version by now: the usual steps say so
    if (!need || need.fingerprint !== fingerprint) return 'go';
    await db.pageOpening.deleteMany({ where: { subjectRef: ref, fingerprint: { not: fingerprint } } });
    await db.pageOpening.createMany({ data: [{ subjectRef: ref, fingerprint, status: need.unseen ? 'pending' : 'static', runAfter: now() }], skipDuplicates: true });
    return need.unseen ? 'wait' : 'go';
  }

  async function unasked(revisionId: string): Promise<string[]> {
    const rows = await database().$queryRaw<Array<{ ref: string }>>`
      SELECT p."subject_ref" AS "ref" FROM "page_openings" p
      WHERE p."status" = 'ready' AND NOT EXISTS (
        SELECT 1 FROM "decision_jobs" j WHERE j."subject_ref" = p."subject_ref" AND j."fingerprint" = p."fingerprint"
        AND j."slot" = 'picture-check' AND j."mode" = 'shadow' AND j."revision_id" = ${revisionId})
      ORDER BY p."updated_at" DESC, p."subject_ref" LIMIT ${PER_KICK}`;
    return rows.map((row) => row.ref);
  }

  /** Words and pictures go once nothing is left to decide about that version. */
  async function sweep(): Promise<void> {
    await database().$executeRaw`
      UPDATE "page_openings" p SET "status" = 'done', "words" = NULL, "pictures" = NULL, "updated_at" = ${now()}
      WHERE p."status" = 'ready' AND p."updated_at" < ${new Date(now().getTime() - KEEP_MS)}
        AND NOT EXISTS (SELECT 1 FROM "decision_jobs" j WHERE j."subject_ref" = p."subject_ref" AND j."fingerprint" = p."fingerprint"
                        AND j."status" IN ('queued', 'running', 'waiting'))
        AND NOT EXISTS (SELECT 1 FROM "discover_listings" l WHERE 'l:' || l."id" = p."subject_ref" AND l."state" = 'checking')`;
  }

  /**
   * Takes what may be opened now, never more at once than set, however many Orbit processes there are. One owner's pages take turns
   * with everyone else's, and a page not yet tried goes before one tried again.
   */
  async function claim(settings: OpenerValues): Promise<Array<{ row: PageOpening; interrupted: boolean }>> {
    const at = now();
    const leaseUntil = new Date(at.getTime() + (settings.loadSeconds + settings.laterSeconds + 400) * 1000);
    return database().$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('page_openings'))`;
      const busy = await tx.pageOpening.count({ where: { status: 'pending', leaseUntil: { gt: at } } });
      if (busy >= settings.atOnce) return [];
      const rows = await tx.$queryRaw<Array<{ subjectRef: string; fingerprint: string; interrupted: boolean }>>`
        SELECT p."subject_ref" AS "subjectRef", p."fingerprint", p."lease_until" IS NOT NULL AS "interrupted"
        FROM "page_openings" p
        LEFT JOIN "discover_listings" l ON 'l:' || l."id" = p."subject_ref"
        LEFT JOIN "discover_items" i ON i."id" = l."item_id"
        LEFT JOIN "artifacts" a ON a."id" = i."artifact_id"
        WHERE p."status" = 'pending' AND p."run_after" <= ${at} AND (p."lease_until" IS NULL OR p."lease_until" <= ${at})
        ORDER BY row_number() OVER (PARTITION BY a."owner_id" ORDER BY p."attempts", p."run_after", p."subject_ref"),
          p."attempts", p."run_after", p."subject_ref"
        LIMIT ${settings.atOnce - busy}`;
      const taken: Array<{ row: PageOpening; interrupted: boolean }> = [];
      for (const { subjectRef, fingerprint, interrupted } of rows) {
        // Every run that ends writes the lease away. One still there means a run never ended (the server stopped under it), and
        // that is a try of this page too, so no page can take the server down over and over
        const data = { leaseUntil, claim: { increment: 1 }, ...(interrupted ? { attempts: { increment: 1 } } : {}) };
        taken.push({ row: await tx.pageOpening.update({ where: where(subjectRef, fingerprint), data }), interrupted });
      }
      return taken;
    });
  }

  /** One page. Every write names the claim, so a run that outlived its lease changes nothing. */
  async function openOne({ row, interrupted }: { row: PageOpening; interrupted: boolean }, settings: OpenerValues): Promise<'outage' | 'done'> {
    const db = database();
    const { subjectRef, fingerprint } = row;
    const mine = { subjectRef, fingerprint, claim: row.claim, status: 'pending' };
    const forget = async () => { await db.pageOpening.deleteMany({ where: mine }); };
    const write = async (data: Prisma.PageOpeningUpdateManyMutationInput) => {
      await db.pageOpening.updateMany({ where: mine, data: { leaseUntil: null, updatedAt: now(), ...data } });
    };
    const later = (ms: number) => new Date(now().getTime() + Math.min(LONGEST_WAIT_MS, ms));
    const cannot = (cause: OpeningCause, attempts = row.attempts, covered?: Prisma.InputJsonValue) =>
      write({ status: 'unverifiable', cause, attempts, words: null, pictures: Prisma.DbNull, ...(covered ? { covered } : {}) });
    const again = (cause: OpeningCause, covered?: Prisma.InputJsonValue) => {
      const attempts = row.attempts + 1;
      if (attempts > settings.retries) return cannot(cause, attempts, covered);
      return write({ cause, attempts, runAfter: later(WAIT_MS * 2 ** (attempts - 1)) });
    };
    const inTime = <T>(read: () => Promise<T>) => withDeadline(read, Math.max(GATE_TIMEOUT_MS, READ_MS));

    const attempt = async (): Promise<'outage' | 'done'> => {
      if (interrupted && row.attempts > settings.retries) { await cannot('opener_failed'); return 'done'; }
      let source;
      try {
        source = await inTime(() => pageSource(db, subjectRef, settings.maxPageMb * 1024 * 1024));
      } catch {
        // Storage did not give the files. Tried again with a growing wait; a file that never comes is damaged
        const attempts = row.attempts + 1;
        if (attempts > READ_TRIES) await cannot('unreadable', attempts);
        else await write({ cause: 'storage_unavailable', attempts, runAfter: later(WAIT_MS * 2 ** (attempts - 1)) });
        return 'done';
      }
      if (!source || source.fingerprint !== fingerprint) { await forget(); return 'done'; }
      if ('problem' in source) { await cannot(source.problem); return 'done'; }

      let answer: OpenAnswer;
      try {
        answer = await open({
          entry: source.entry,
          base: source.base,
          files: source.files,
          extra: source.extra,
          limits: { loadSeconds: settings.loadSeconds, laterSeconds: settings.laterSeconds, maxPictures: settings.maxPictures, maxWords: settings.maxTextKb * 1000 },
        });
      } catch (error) {
        const code = error instanceof OpenerError ? error.code : 'opener_failed';
        if (OUTAGES.has(code)) {
          console.warn('[PageOpener] not_answering', { code });
          await write({ cause: code, runAfter: later(WAIT_MS) });
          return 'outage';
        }
        console.warn('[PageOpener] open_failed', { code });
        if (code === 'too_big') await cannot('too_big');
        else await again(code as OpeningCause);
        return 'done';
      }

      // Still the same version, still allowed: only then is anything of it kept
      const current = await inTime(() => inspectSubject(db, subjectRef, 'shadow'));
      if (!current.eligible || current.fingerprint !== fingerprint) { await forget(); return 'done'; }
      const textBytes = settings.maxTextKb * 1000;
      const covered = {
        views: answer.pictures.map((picture) => picture.view), outside: answer.outside, images: answer.imagesShown,
        imagesGiven: answer.imagesGiven, refused: answer.refused, errors: answer.errors, gaps: answer.gaps, textBytes,
      };
      const outcome = judge(answer);
      if (outcome.status === 'retry') await again(outcome.cause, covered);
      else if (outcome.status === 'unverifiable') await cannot(outcome.cause, row.attempts, covered);
      else {
        // The text check must get all of it: a page that would be cut, or holds what may be a key, is not sent (or paid for) at all
        const text = openedText(source.title, outcome.words, source.code, textBytes);
        if (text.secret) await cannot('has_secret', row.attempts, covered);
        else if (text.truncated) await cannot('too_much_text', row.attempts, covered);
        else await write({ status: 'ready', cause: null, words: outcome.words, pictures: outcome.pictures, covered });
      }
      return 'done';
    };

    try {
      return await attempt();
    } catch {
      // Whatever went wrong counts as a try of this page, so one page can never hold the line
      console.warn('[PageOpener] open_failed', { code: 'unexpected' });
      await again('opener_failed');
      return 'done';
    }
  }

  async function run(): Promise<void> {
    let opened = 0;
    while (opened < PER_KICK) {
      const { values } = await readOpenerSettings(database());
      const rows = await claim(values);
      if (!rows.length) return;
      const results = await Promise.all(rows.map((taken) => openOne(taken, values)));
      // The box is not there: the rest would only be told the same
      if (results.includes('outage')) return;
      opened += rows.length;
    }
  }

  return {
    check,
    unasked,
    sweep,
    kick() {
      if (running) return;
      // Never the exception: it can quote what was read
      running = run().catch(() => console.warn('[PageOpener] run_failed')).finally(() => { running = null; });
    },
    idle: () => running ?? Promise.resolve(),
  };
}

/** What the screen says about openings: how many pages wait and why, and how many could not be shown and why. */
export async function openingCounts(db: PrismaClient = prisma): Promise<{ waiting: Record<string, number>; cannot: Record<string, number> }> {
  const rows = await db.$queryRaw<Array<{ status: string; cause: string | null; total: number }>>`
    SELECT p."status", p."cause", count(*)::int AS total FROM "page_openings" p
    JOIN "discover_listings" l ON 'l:' || l."id" = p."subject_ref"
    WHERE (p."status" = 'pending' AND l."state" = 'checking') OR (p."status" = 'unverifiable' AND l."state" = 'cant_verify')
    GROUP BY p."status", p."cause"`;
  const waiting: Record<string, number> = {};
  const cannot: Record<string, number> = {};
  for (const { status, cause, total } of rows) (status === 'pending' ? waiting : cannot)[cause ?? 'in_line'] = total;
  return { waiting, cannot };
}

/** After the settings change, the pages a setting can help are asked about again. */
export async function reopenAfterSettings(db: PrismaClient = prisma): Promise<number> {
  let asked = 0;
  let after: string | undefined;
  for (;;) {
    const rows = await db.pageOpening.findMany({
      where: { status: 'unverifiable', cause: { in: FIXABLE }, ...(after ? { subjectRef: { gt: after } } : {}) },
      select: { subjectRef: true, fingerprint: true }, orderBy: { subjectRef: 'asc' }, take: 200,
    });
    for (const { subjectRef, fingerprint } of rows) {
      const epoch = Number(fingerprint.split('.')[0]);
      // The row goes only once the question was really asked again: until then it says why the page was refused
      if (!(await recheckListing(subjectRef.slice(2), undefined, { epoch, reason: 'coverage_missing' }))) continue;
      await db.pageOpening.deleteMany({ where: { subjectRef, fingerprint, status: 'unverifiable' } });
      asked += 1;
    }
    if (rows.length < 200) return asked;
    after = rows[rows.length - 1].subjectRef;
  }
}
