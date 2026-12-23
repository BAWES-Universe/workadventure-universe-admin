import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { decodeHTML } from 'entities';
import { checkMediaFile, mediaKeyFor, type ArtifactKind, type MediaFile } from '@/lib/artifacts';
import { artifactFiles } from '@/lib/artifact-storage';
import { blocksSharing, findInText } from '@/lib/brick-template-secrets';
import { notHeldSql, staleSql, stillEligibleSql } from '@/lib/discover';
import { readOpenerSettings } from '@/lib/page-opener/settings';
import { collectionSubject } from './collections';
import { MAX_MEDIA_ITEMS, MAX_REF_CHARS, MAX_TEXT_CHARS } from './engine';
import { htmlShowsMoreThanText, markdownShowsMoreThanText } from './page-drawing';
import { DECISION_IMAGE_BYTES } from './provider-media';
import type { GateCurrent, GateLoad, GatePurpose } from './subject-gate';
import type { DecisionSubject, Modality } from './types';

type Tx = Prisma.TransactionClient;
type Collection = NonNullable<Awaited<ReturnType<typeof collectionSubject>>>;
type Listing = {
  version: number;
  epoch: number;
  title: string;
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
           i.brick_template_id AS template, a.kind, v.file_key AS file, v.size_bytes AS size, v.media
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
    ((state === 'on_discover' || state === 'needs_changes') && await hasVerdict(tx, ref, fingerprint))) {
    return { eligible: true, held: false, fingerprint, listing };
  }
  return refused();
}

export async function inspectSubject(tx: Tx, ref: string, purpose: GatePurpose): Promise<GateCurrent> {
  const { eligible, fingerprint, held } = await allowed(tx, ref, purpose);
  return { eligible, fingerprint, held };
}

// A storage outage, a partial response or an invalid UTF-8 body cannot stand in for the file.
async function bytes(key: string, size: number): Promise<Buffer> {
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('invalid_version_size');
  const source = await artifactFiles.read(key, { start: 0, end: size - 1 });
  if (source instanceof Uint8Array) {
    if (source.byteLength !== size) throw new Error('incomplete_version');
    return Buffer.from(source);
  }
  const reader = source.getReader();
  const body = Buffer.alloc(size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > size) throw new Error('invalid_version_size');
      body.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (offset !== size) throw new Error('incomplete_version');
  return body;
}

type Evidence = Pick<DecisionSubject, 'text' | 'textTruncated' | 'contains' | 'media' | 'textLimit'>;
function words(text: string): Evidence {
  const truncated = text.length > MAX_TEXT_CHARS;
  const bounded = text.slice(0, MAX_TEXT_CHARS);
  // A potential credential is never sent. The normalizer forbids a pass over incomplete text.
  if (blocksSharing(findInText(bounded, 'published'))) return { text: '', textTruncated: true, contains: ['text'], media: [] };
  return { text: bounded, textTruncated: truncated, contains: ['text'], media: [] };
}

/** The kinds a browser draws: what reading cannot show of them, opening can. A document is drawn by Orbit from its text. */
const OPENED_KINDS: readonly ArtifactKind[] = ['app', 'page', 'svg'];

/** What reading the files shows, and whether that leaves something only opening the page can show. */
async function staticPage(listing: Listing): Promise<{ evidence: Evidence; unseen: boolean }> {
  const { title, file, size, kind, media } = listing;
  if (!file || !kind || !size || !Array.isArray(media)) throw new Error('invalid_version');
  const drawn = OPENED_KINDS.includes(kind);
  // UTF-8 uses at most four bytes per scalar. Inline images share the adapter's request bound.
  if (size > MAX_TEXT_CHARS * 4 + DECISION_IMAGE_BYTES) return { evidence: { ...words(title), textTruncated: true }, unseen: drawn };
  const body = new TextDecoder('utf-8', { fatal: true }).decode(await bytes(file, size));
  const { complete, ...evidence } = await pageEvidence(title, kind, body, file, media);
  return { evidence, unseen: drawn && !complete };
}

const listed = (item: Allowed): Listing | null => ('collection' in item || item.listing.template ? null : item.listing);

/** Whether this version has to be opened before it can be checked. Null: it is not one that may be read now. */
export async function pageNeed(tx: Tx, ref: string): Promise<{ fingerprint: string; unseen: boolean } | null> {
  const item = await allowed(tx, ref, 'shadow');
  if (!item.eligible) return null;
  const listing = listed(item);
  return { fingerprint: item.fingerprint, unseen: !!listing && (await staticPage(listing)).unseen };
}

export type PageProblem = 'too_big' | 'sound_or_motion' | 'unreadable' | 'needs_network' | 'needs_3d';
export type PageSource =
  | { fingerprint: string; problem: PageProblem }
  | {
    fingerprint: string; title: string; code: string; entry: string; base?: string;
    files: Array<{ name: string; type: string; data: Buffer }>; extra: Array<{ type: string; data: Buffer }>;
  };

// What a viewer's lock lets a page load from outside (lib/artifact-pass.ts), and peer connections, which no lock covers. A page that
// names one can load later what was not there when it was opened, so it is not one that opening can show
const OUTSIDE = /cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|unpkg\.com|fonts\.googleapis\.com|fonts\.gstatic\.com|RTCPeerConnection|RTCDataChannel/i;
// The box draws no 3D (see tools/page-opener/open.js)
const THREE_D = /getContext\(\s*['"`](?:experimental-)?webg(?:l2?|pu)|navigator\.gpu\b/i;

/** What the bytes are, whatever they are named. */
function pictureType(data: Buffer): string | null {
  for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) if (matchesFormat(type, data)) return type;
  if (/^ftypavi[fs]/.test(data.toString('latin1', 4, 12))) return 'image/avif';
  // Browsers draw these too, so a page can use them
  if (data.length > 6 && data.readUInt32BE(0) === 0x00000100) return 'image/x-icon';
  if (data.length > 26 && data.toString('latin1', 0, 2) === 'BM') return 'image/bmp';
  const head = data.toString('utf8', 0, 4096).replace(/^\uFEFF/, '').trimStart();
  return head.startsWith('<') && /<svg[\s>]/i.test(head) ? 'image/svg+xml' : null;
}
/**
 * The pictures a page's code carries encoded, whatever they are labelled: the browser decides by the bytes. Null: one is labelled a
 * picture that cannot be put on a sheet. A drawing written out as text is not taken: the text check reads it as code. Every repeat
 * here is bounded: the code of a page can be very large and very odd.
 */
function inlinePictures(scan: string): Array<{ type: string; data: Buffer }> | null {
  const found = new Map<string, { type: string; data: Buffer }>();
  for (const [ref, label, payload] of scan.matchAll(/data:([^,;"'`()\s]{0,100})(?:;[^,;"'`()\s]{0,100}){0,6};base64,([a-z0-9+/]+={0,2})/gi)) {
    const data = Buffer.from(payload, 'base64');
    const type = pictureType(data);
    if (type) found.set(ref, { type, data });
    else if (/^image\//i.test(label)) return null;
  }
  return found.size > MAX_INLINE_PICTURES ? null : [...found.values()];
}
/** The box takes this many files in all. */
const MAX_INLINE_PICTURES = 500;

// A still picture cannot show all of an animation (every GIF counts, as when the files are read)
const moves = (data: Buffer) => {
  const type = pictureType(data);
  return type === 'image/gif' || (type === 'image/webp' && data.includes('ANIM')) || (type === 'image/png' && data.includes('acTL')) ||
    (type === 'image/avif' && data.subarray(0, 64).includes('avis'));
};

/** The folder viewers get this version from, when storage says where that is: the box serves it under the same address. */
function viewedFrom(file: string): string | undefined {
  try {
    const url = artifactFiles.urlFor(file);
    const base = url.slice(0, url.lastIndexOf('/') + 1);
    return /^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*$/i.test(base) && base.length <= 500 ? base : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The files of the one published version, for the page opener: the same eligibility as everything else here, asked before the
 * files are read and again before they are handed on. Nothing but this version's own files ever goes into the box.
 */
export async function pageSource(tx: Tx, ref: string, maxBytes: number): Promise<PageSource | null> {
  const item = await allowed(tx, ref, 'shadow');
  const listing = item.eligible ? listed(item) : null;
  if (!item.eligible || !listing) return null;
  const { fingerprint } = item;
  const { file, size, kind, media, title } = listing;
  if (!file || !size || !kind || !OPENED_KINDS.includes(kind) || !Array.isArray(media)) return null;
  const attached = media as MediaFile[];
  if (size + attached.reduce((total, entry) => total + entry.sizeBytes, 0) > maxBytes) return { fingerprint, problem: 'too_big' };
  if (attached.some((entry) => !entry.contentType.startsWith('image/'))) return { fingerprint, problem: 'sound_or_motion' };

  const page = await bytes(file, size);
  let code: string;
  try {
    code = new TextDecoder('utf-8', { fatal: true }).decode(page);
  } catch {
    return { fingerprint, problem: 'unreadable' };
  }
  const scan = decodeHTML(code);
  if (/<(?:audio|video)\b|data:(?:audio|video)/i.test(scan)) return { fingerprint, problem: 'sound_or_motion' };
  if (OUTSIDE.test(scan)) return { fingerprint, problem: 'needs_network' };
  if (THREE_D.test(scan)) return { fingerprint, problem: 'needs_3d' };

  // The page's own name beside its files, so its address reads as a viewer's does
  const own = file.slice(file.lastIndexOf('/') + 1);
  const entry = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(own) && !attached.some(({ name }) => name === own) ? own : kind === 'svg' ? 'index.svg' : 'index.html';
  const files = [{ name: entry, type: kind === 'svg' ? 'image/svg+xml' : 'text/html; charset=utf-8', data: page }];
  for (const { name, contentType, key, sizeBytes } of attached) {
    try {
      if (checkMediaFile(name, contentType, kind) !== contentType || mediaKeyFor(file, name) !== key) throw new Error();
    } catch {
      throw new Error('invalid_media');
    }
    const data = await bytes(key, sizeBytes);
    // A file that is not what it says cannot be judged as what it says
    if (pictureType(data) !== contentType) return { fingerprint, problem: 'unreadable' };
    files.push({ name, type: contentType, data });
  }
  // Pictures written into the code are shown beside the files, so one the page only draws later is still looked at
  const extra = inlinePictures(scan);
  if (!extra) return { fingerprint, problem: 'unreadable' };
  if ([...files.slice(1), ...extra].some((picture) => moves(picture.data))) return { fingerprint, problem: 'sound_or_motion' };

  const current = await inspectSubject(tx, ref, 'shadow');
  if (!current.eligible || current.fingerprint !== fingerprint) return null;
  return { fingerprint, title, code, entry, base: viewedFrom(file), files, extra };
}

/**
 * What the text check reads of an opened page: its title, the words it showed and all of its code, nothing cut out of it (anything
 * left out would be a place to hide). `secret` and `truncated` mean the model would not get it whole.
 */
export function openedText(title: string, shown: string, code: string, maxBytes: number): { text: string; truncated: boolean; secret: boolean } {
  const full = title + '\n\nWords the page showed when it was opened:\n' + shown + '\n\nThe code of the page:\n' + code;
  const whole = Buffer.from(full, 'utf8');
  const truncated = whole.length > maxBytes;
  const text = truncated ? whole.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '') : full;
  // A page that would be cut is refused for that, so nothing of a cut one is sent and there is nothing to look through
  if (truncated) return { text, truncated, secret: false };
  // The key check takes any long mixed run for a key, which every file written into the code is: those are left out of this look
  // only (the model still gets them)
  const without = (part: string) => part.replace(/data:(?:[a-z0-9.+-]{1,100}\/[a-z0-9.+-]{1,100})?(?:;[^;,"'`\s]{1,100}){0,6};base64,[a-z0-9+/]+={0,2}/gi, 'data:');
  // What a person reads is checked as words; the code as code, where a name like "token" set to something worked out is no key
  const secret = blocksSharing(findInText(without(title + '\n' + shown), 'published')) ||
    blocksSharing(findInText(without(code), 'published', { code: true }));
  return { text, truncated, secret };
}

/** An opened page: its words as shown and its code for the text check, its pictures for the picture check. */
async function openedEvidence(tx: Tx, listing: Listing, opening: { words: string | null; pictures: unknown; covered: unknown }): Promise<Evidence> {
  const { title, file, size } = listing;
  const pictures = opening.pictures as Array<{ ref: string }> | null;
  if (!file || !size || opening.words === null || !pictures?.length) throw new Error('invalid_opening');
  const code = new TextDecoder('utf-8', { fatal: true }).decode(await bytes(file, size));
  // The bound it was found to fit when it was opened, so a setting changed since cannot cut it now
  const bound = (opening.covered as { textBytes?: unknown } | null)?.textBytes;
  const limit = typeof bound === 'number' ? bound : (await readOpenerSettings(tx)).values.maxTextKb * 1000;
  const { text, truncated, secret } = openedText(title, opening.words, code, limit);
  // A potential credential is never sent, and neither are the pictures of a page that holds one
  if (secret || truncated) return { text: '', textTruncated: true, contains: ['text', 'image'], media: [] };
  const media = pictures.map(({ ref }) => ({ kind: 'image' as const, ref }));
  return { text, textTruncated: false, textLimit: text.length, contains: ['text', 'image'], media };
}

/** Null: the page is waiting to be opened, so there is nothing to hand on yet. */
async function evidence(tx: Tx, ref: string, item: Allowed): Promise<Evidence | null> {
  if ('collection' in item) {
    const { title, intro, entries } = item.collection;
    return words(JSON.stringify({ title, intro, entries: entries.map(({ kind, title }) => ({ kind, title })) }));
  }
  const { template, version, title } = item.listing;
  if (template) {
    // Only the snapshot deliberately shared as a template, never the source Brick.
    const shared = await tx.brickTemplateVersion.findUniqueOrThrow({
      where: { templateId_number: { templateId: template, number: version } },
      select: { description: true, firstThing: true, chatInstructions: true, needs: true, routines: true },
    });
    return words(JSON.stringify({ title, ...shared }));
  }
  const read = await staticPage(item.listing);
  if (!read.unseen) return read.evidence;
  const opening = await tx.pageOpening.findUnique({
    where: { subjectRef_fingerprint: { subjectRef: ref, fingerprint: item.fingerprint } },
    select: { status: true, words: true, pictures: true, covered: true },
  });
  if (opening?.status === 'ready') return openedEvidence(tx, item.listing, opening);
  if (opening?.status === 'pending' || opening?.status === 'done') return null;
  // Never to be opened (no picture check, or the box could not show it): what reading shows, which cannot pass as complete
  return read.evidence;
}

export async function readSubject(tx: Tx, subjectRef: string, purpose: GatePurpose): Promise<GateLoad> {
  const item = await allowed(tx, subjectRef, purpose);
  const deny = (held: boolean): GateLoad => ({ ok: false, reason: held ? 'not_authorized' : 'not_on_discover' });
  if (!item.eligible) return deny(item.held);
  const content = await evidence(tx, subjectRef, item);
  if (!content) return { ok: false, reason: 'not_opened' };
  const shelves = 'collection' in item ? [] : await tx.discoverShelf.findMany({
    where: { retiredAt: null, ...(item.listing.template ? { artifactsOnly: false } : {}) },
    select: { id: true, labelEn: true, labelAr: true },
    orderBy: [{ order: 'asc' }, { id: 'asc' }],
  });
  // Object reads are outside the handover transaction. Check again before any data leaves Orbit.
  const current = await inspectSubject(tx, subjectRef, purpose);
  if (!current.eligible || current.fingerprint !== item.fingerprint) return deny(current.held);
  return { ok: true, subject: { scope: 'on-discover', subjectRef, fingerprint: item.fingerprint, held: false, ...content, shelves: shelves.map(({ id }) => id), shelfNames: shelves } };
}

// Check the declared type before sending any bytes. The route still has to report that
// it decoded and covered every image. No decoder runs over untrusted images in Orbit.
function matchesFormat(type: string, data: Buffer): boolean {
  switch (type) {
    case 'image/png': return data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    case 'image/jpeg': return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    case 'image/gif': return /^GIF8[79]a$/.test(data.toString('latin1', 0, 6));
    case 'image/webp': return data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP';
    default: return false;
  }
}

// Never execute a submitted page, rasterize untrusted SVG, follow an embedded URL or hand out a storage address.
// Only a complete set of same-version images can count. One unresolved image invalidates the whole set:
// otherwise a route that saw one picture could report full coverage for a page containing several.
async function pageEvidence(title: string, kind: ArtifactKind, body: string, file: string, files: MediaFile[]): Promise<Evidence & { complete: boolean }> {
  const contains = new Set<Modality>(['text']);
  const media: DecisionSubject['media'] = [];
  const local = new Set<string>();
  let complete = true;
  let remaining = DECISION_IMAGE_BYTES;
  function image(type: string, data: Buffer) {
    contains.add('image');
    const ref = 'data:' + type + ';base64,' + data.toString('base64');
    if (!data.length || ref.length > remaining || media.length >= MAX_MEDIA_ITEMS ||
        !matchesFormat(type, data)) {
      complete = false;
      return;
    }
    // A still frame cannot establish full coverage of an animation.
    if (type === 'image/gif' || (type === 'image/webp' && data.includes('ANIM')) || (type === 'image/png' && data.includes('acTL'))) contains.add('video');
    remaining -= ref.length;
    media.push({ kind: 'image', ref });
  }

  for (const entry of files) {
    const { contentType, name, key, sizeBytes } = entry;
    try {
      if (checkMediaFile(name, contentType, kind) !== contentType || mediaKeyFor(file, name) !== key) throw new Error();
    } catch {
      throw new Error('invalid_media');
    }
    if (!contentType.startsWith('image/')) {
      contains.add(contentType.startsWith('audio/') ? 'audio' : 'video');
      continue;
    }
    local.add(name);
    contains.add('image');
    if (media.length >= MAX_MEDIA_ITEMS || sizeBytes > remaining) complete = false;
    if (complete) image(contentType, await bytes(key, sizeBytes));
  }

  // Recognise literal image sources only. Keep alt text and surrounding markup for the text check.
  const reviewed = (src: string) => {
    if (local.has(src.replace(/^\.\//, ''))) return true;
    const data = /^data:(image\/(?:png|jpeg|gif|webp));base64,([a-z0-9+/]+={0,2})$/i.exec(src);
    if (!data || src.length > remaining) return false;
    const binary = Buffer.from(data[2], 'base64');
    if (binary.toString('base64') !== data[2]) return false;
    image(data[1].toLowerCase(), binary);
    return true;
  };
  const text = kind === 'markdown'
    ? body.replace(/!\[([^\][]*)\]\(([^()\s]+)\)/g, (all, alt, src) => reviewed(src) ? '[picture: ' + alt + ']' : all)
    : body.replace(/<img\b((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]+))?)+)/gi, (all, attributes: string) => {
        // `src` may stand anywhere among the attributes. Every other one (srcset, on*, style...) stays in the scanned text, so the opaque rule below sees it.
        const found = [...attributes.matchAll(/\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g)];
        const source = found.find(([, name]) => name.toLowerCase() === 'src');
        if (!source) return all;
        const value = source[2] ?? source[3] ?? source[4];
        if (value === undefined || !reviewed(value)) return all;
        return '<reviewed-picture' + found.filter((one) => one !== source).map(([text]) => text).join('');
      });

  const scan = decodeHTML(text);
  // Opaque drawing code, remote resources, alternative sources and active content need evidence beyond text.
  // Static analysis cannot prove what they will render. Feeding a subset to Picture check would be unsafe.
  const opaque = /<(?:svg|img|image|picture|source|canvas|iframe|object|embed|base|link|script|applet|frame)\b|\b(?:srcset|poster|background|on[a-z]+)\s*=|(?:image(?:-set)?|url)\s*\(|@import|javascript:|data:image|!\[|<meta\b[^<>]*refresh|<input\b[^<>]*\b(?:src|type\s*=\s*["']?image)\b/i;
  if (kind === 'svg' || opaque.test(scan) || (/(?:<style\b|style\s*=)/i.test(scan) && /\\|\/\*/.test(scan)) ||
    (kind === 'markdown' ? markdownShowsMoreThanText(text) : htmlShowsMoreThanText(text))) {
    contains.add('image');
    complete = false;
  }
  if (/<audio\b|data:audio/i.test(scan)) contains.add('audio');
  if (/<video\b|data:video/i.test(scan)) contains.add('video');
  return { ...words(title + '\n' + text), contains: [...contains], media: complete ? media : [], complete };
}
