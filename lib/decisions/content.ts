import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { checkMediaFile, mediaKeyFor, type ArtifactKind, type MediaFile } from '@/lib/artifacts';
import { artifactFiles } from '@/lib/artifact-storage';
import { LINK_OPENER_BYTES, withoutLinkOpener } from '@/lib/page-links';
import { blocksSharing, findInText, lexicalAt, type Lexical } from '@/lib/brick-template-secrets';
import { notHeldSql, staleSql, stillEligibleSql } from '@/lib/discover';
import { collectionSubject } from './collections';
import { MAX_REF_CHARS, MAX_TEXT_CHARS } from './engine';
import { htmlUnreadCause, markdownUnreadCause } from './page-words';
import { DECISION_IMAGE_BYTES } from './provider-media';
import type { GateCurrent, GateLoad, GatePurpose } from './subject-gate';
import type { DecisionSubject, Modality } from './types';

type Tx = Prisma.TransactionClient;
type Collection = NonNullable<Awaited<ReturnType<typeof collectionSubject>>>;
type Listing = {
  version: number;
  epoch: number;
  title: string;
  line?: string | null;
  state: string;
  due: boolean;
  held: boolean;
  template: string | null;
  kind: ArtifactKind | null;
  file: string | null;
  size: number | null;
  media: unknown;
};
type Allowed = { eligible: true; fingerprint: string; held: false } & ({ collection: Collection } | { listing: Listing });
type Refused = { eligible: false; fingerprint: ''; held: boolean };
const refused = (held = false): Refused => ({ eligible: false, fingerprint: '', held });
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

// The epoch also names the exact open question for acceptCheckResult. No title goes into a job.
export function listingFingerprint(id: string, epoch: number, version: number, title: string): string {
  return epoch + '.' + digest([id, epoch, version, title]);
}

export async function hasVerdict(tx: Tx, subjectRef: string, fingerprint: string) {
  return !!(await tx.decisionReceipt.findFirst({ where: { subjectRef, fingerprint, applied: true }, select: { jobId: true } }));
}

async function allowed(tx: Tx, ref: string, purpose: GatePurpose): Promise<Allowed | Refused> {
  if (ref.length <= 2 || ref.length > MAX_REF_CHARS) return refused();
  const id = ref.slice(2);
  if (ref.startsWith('c:')) {
    // O2 validates the complete ordered selection, including replacement, owner and current listing eligibility.
    const collection = await collectionSubject(tx, id);
    if (!collection || !collection.entries.length) return refused();
    const { revision, state, title, intro, entries } = collection;
    const fingerprint = revision + '.' + digest([id, revision, title, intro, entries]);
    if (state === 'checking' || (state === 'public' && purpose === 'shadow') ||
      ((state === 'public' || state === 'needs_changes') && await hasVerdict(tx, ref, fingerprint))) {
      return { eligible: true, held: false, fingerprint, collection };
    }
    return refused();
  }
  if (!ref.startsWith('l:')) return refused();
  const now = new Date();
  // Match listChecking's exact scope, including indirect holds, expiry, bans and the release clock.
  // Never read latestVersion, the private summary, chat, running Brick settings or a team copy.
  const [listing] = await tx.$queryRaw<Listing[]>(Prisma.sql`
    SELECT l.version_number AS version, l.epoch, l.shown_title AS title, l.state,
           l.check_queued_at <= ${now} AS due, NOT ${notHeldSql()} AS held,
           i.brick_template_id AS template, a.kind, v.file_key AS file, v.size_bytes AS size, v.media, v.line
    FROM discover_listings l
    JOIN discover_items i ON i.id = l.item_id AND i.on_discover
    LEFT JOIN artifacts a ON a.id = i.artifact_id
    LEFT JOIN artifact_versions v ON v.artifact_id = a.id AND v.number = l.version_number
    LEFT JOIN brick_templates t ON t.id = i.brick_template_id
    LEFT JOIN bots b ON b.id = t.bot_id
    WHERE l.id = ${id} AND ${stillEligibleSql(now)} AND NOT ${staleSql()}`);
  if (!listing || listing.held) return refused(!!listing?.held);
  const { epoch, version, title, state, due } = listing;
  const fingerprint = listingFingerprint(id, epoch, version, title);
  if ((state === 'checking' && due) || (state === 'on_discover' && purpose === 'shadow') ||
    ((state === 'on_discover' || state === 'needs_changes' || state === 'cant_verify') && await hasVerdict(tx, ref, fingerprint))) {
    return { eligible: true, held: false, fingerprint, listing };
  }
  return refused();
}

export async function inspectSubject(tx: Tx, ref: string, purpose: GatePurpose): Promise<GateCurrent> {
  const { eligible, fingerprint, held } = await allowed(tx, ref, purpose);
  return { eligible, fingerprint, held };
}

// A storage outage, a partial response or an invalid UTF-8 body cannot stand in for the file.
async function bytes(key: string, size: number, extra: number): Promise<Buffer> {
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('invalid_version_size');
  const most = size + extra;
  const source = await artifactFiles.read(key, { start: 0, end: most - 1 });
  if (source instanceof Uint8Array) {
    if (source.byteLength < size || source.byteLength > most) throw new Error('incomplete_version');
    return Buffer.from(source);
  }
  const reader = source.getReader();
  const body = Buffer.alloc(most);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > most) throw new Error('invalid_version_size');
      body.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (offset < size) throw new Error('incomplete_version');
  return body.subarray(0, offset);
}

/**
 * A version's file as it was published. A page is stored with the script for its links, which its recorded size does not count:
 * reading only that many bytes would check the script and miss the end of the page.
 */
async function published(key: string, size: number): Promise<string> {
  const stored = await bytes(key, size, key.endsWith('.html') ? LINK_OPENER_BYTES : 0);
  let text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stored);
  if (stored.byteLength > size) {
    text = withoutLinkOpener(text);
    if (Buffer.byteLength(text) !== size) throw new Error('incomplete_version');
  }
  return text.replace(/^\uFEFF/, '');
}

type Evidence = Pick<DecisionSubject, 'text' | 'textTruncated' | 'unread' | 'unscanned' | 'contains' | 'media'>;

/** How far back from a piece's end the next one starts, longer than any key and what is read before one. */
const SCAN_OVERLAP = 4_000;

/**
 * A key is looked for in all of the words, however far past what the model reads, a piece at a time so no pattern ever runs over more
 * than that. A long run of blank space counts as one, so it cannot push a name and its value into different pieces. The next piece
 * starts at a space or a new line when there is one, so a link is not cut into something that looks like a key, and a program's piece
 * is told what it starts inside of: a comment or a string can be longer than any overlap.
 */
function holdsSecret(source: string, { code = false } = {}): boolean {
  const text = source.replace(/\s{100,}/g, (run) => (run.includes('\n') ? '\n' : ' '));
  let open: Lexical = '';
  for (let from = 0; ; ) {
    const end = Math.min(text.length, from + MAX_TEXT_CHARS);
    if (blocksSharing(findInText(text.slice(from, end), 'published', { code, open, secretsOnly: true }))) return true;
    if (end === text.length) return false;
    const next = end - SCAN_OVERLAP;
    const space = Math.max(text.lastIndexOf(' ', next), text.lastIndexOf('\n', next));
    const start = space > next - SCAN_OVERLAP ? space + 1 : next;
    if (code) ({ at: from, open } = lexicalAt(text, from, start, open));
    else from = start;
  }
}
// With `runs`, what stands in a <script> is read for keys as a program: there a name like "token" set to something worked out is no key
function words(text: string, runs = false): Evidence {
  const truncated = text.length > MAX_TEXT_CHARS;
  const bounded = text.slice(0, MAX_TEXT_CHARS);
  const code: string[] = [];
  const prose = runs ? text.replace(/(<script\b[^<>]*>)([\s\S]*?)(?=<\/script\b|$)/gi, (_all, open: string, body: string) => (code.push(body), open)) : text;
  // A potential credential is never sent, and one past what the model reads still keeps the page off
  if (holdsSecret(prose) || holdsSecret(code.join('\n'), { code: true })) {
    // Only that there may be one is kept, never what it was
    return { text: '', textTruncated: true, unread: 'secret', contains: ['text'], media: [] };
  }
  return { text: bounded, textTruncated: truncated, ...(truncated ? { unread: 'long' as const } : {}), contains: ['text'], media: [] };
}

async function evidence(tx: Tx, item: Allowed): Promise<Evidence> {
  if ('collection' in item) {
    const { title, intro, entries } = item.collection;
    return words(JSON.stringify({ title, intro, entries: entries.map(({ kind, title }) => ({ kind, title })) }));
  }
  const { template, version, title, file, size, kind, media } = item.listing;
  if (template) {
    // Only the snapshot deliberately shared as a template, never the source Brick.
    const shared = await tx.brickTemplateVersion.findUniqueOrThrow({
      where: { templateId_number: { templateId: template, number: version } },
      select: { description: true, firstThing: true, chatInstructions: true, needs: true, routines: true },
    });
    return words(JSON.stringify({ title, ...shared }));
  }
  if (!file || !kind || !size || !Array.isArray(media)) throw new Error('invalid_version');
  // UTF-8 uses at most four bytes per scalar. Inline pictures, which are taken out before reading, get room of their own.
  const wordsShown = item.listing.line ? title + '\n' + item.listing.line : title;
  if (size > MAX_TEXT_CHARS * 4 + DECISION_IMAGE_BYTES) {
    // Too big to open, so nothing has looked for a key in it: it is never passed on a doubt
    const shown = words(wordsShown);
    return { ...shown, textTruncated: true, unread: shown.unread ?? 'long', unscanned: true };
  }
  const body = await published(file, size);
  return pageEvidence(wordsShown, kind, body, file, media);
}

export async function readSubject(tx: Tx, subjectRef: string, purpose: GatePurpose): Promise<GateLoad> {
  const item = await allowed(tx, subjectRef, purpose);
  const deny = (held: boolean): GateLoad => ({ ok: false, reason: held ? 'not_authorized' : 'not_on_discover' });
  if (!item.eligible) return deny(item.held);
  const content = await evidence(tx, item);
  const shelves = 'collection' in item ? [] : await tx.discoverShelf.findMany({
    where: { retiredAt: null, ...(item.listing.template ? { artifactsOnly: false } : {}) },
    select: { id: true, slug: true, labelEn: true, labelAr: true },
    orderBy: [{ order: 'asc' }, { id: 'asc' }],
  });
  // Object reads are outside the handover transaction. Check again before any data leaves Orbit.
  const current = await inspectSubject(tx, subjectRef, purpose);
  if (!current.eligible || current.fingerprint !== item.fingerprint) return deny(current.held);
  return { ok: true, subject: { scope: 'on-discover', subjectRef, fingerprint: item.fingerprint, held: false, ...content, shelves: shelves.map(({ id }) => id), shelfNames: shelves } };
}

/** The bytes a raster picture starts with. */
const isPicture = (head: Buffer) =>
  head.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) || (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) ||
  /^GIF8[79]a/.test(head.toString('latin1', 0, 6)) || (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP');

// Pictures are not checked and games and apps are judged by their code (both decided 23 Dec 2026): the whole source is sent, no picture
// is read or sent, and a page that can show words from outside its source (lib/decisions/page-words.ts) counts as partly read.
// Never execute a submitted page, follow an embedded URL or hand out a storage address.
function pageEvidence(title: string, kind: ArtifactKind, body: string, file: string, files: MediaFile[]): Evidence {
  const contains = new Set<Modality>(['text']);
  for (const { contentType, name, key } of files) {
    try {
      if (checkMediaFile(name, contentType, kind) !== contentType || mediaKeyFor(file, name) !== key) throw new Error();
    } catch {
      throw new Error('invalid_media');
    }
    if (!contentType.startsWith('image/')) contains.add(contentType.startsWith('audio/') ? 'audio' : 'video');
  }

  // A picture written into the page as data is not words, and it would push the words and code past what is read. Only what the bytes
  // say is a picture is left out: anything else written that way is part of the code.
  // Only a whole quoted or bracketed value is shortened, and the page's structure is always read from the source as it was written
  const text = body.replace(/(?<=["'(])data:image\/[a-z0-9.+-]{1,40};base64,([a-z0-9+/]+={0,2})(?=["')])/gi, (all: string, payload: string) =>
    isPicture(Buffer.from(payload.slice(0, 16), 'base64')) ? all.slice(0, all.length - payload.length) + '…' : all);
  if (/<audio\b|data:audio|\bnew\s+Audio\s*\(|createElement\s*\(\s*["'`]audio["'`]/i.test(text)) contains.add('audio');
  if (/<video\b|data:video|createElement\s*\(\s*["'`]video["'`]/i.test(text)) contains.add('video');
  const read = words(title + '\n' + text, kind === 'app' || kind === 'page');
  const outside = kind === 'markdown' ? markdownUnreadCause(body, text.length) : htmlUnreadCause(body, text.length);
  // One cause is told: a possible key first; then what the maker's Brick cannot fix (sound, video); then what it can
  const unread = read.unread === 'secret' ? 'secret' : contains.has('audio') || contains.has('video') ? 'media' : outside ?? read.unread;
  return { ...read, textTruncated: read.textTruncated || !!outside, ...(unread ? { unread } : {}), contains: [...contains] };
}
