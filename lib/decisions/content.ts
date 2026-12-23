import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { decodeHTML } from 'entities';
import { checkMediaFile, mediaKeyFor, type ArtifactKind, type MediaFile } from '@/lib/artifacts';
import { artifactFiles } from '@/lib/artifact-storage';
import { blocksSharing, findInText } from '@/lib/brick-template-secrets';
import { notHeldSql, staleSql, stillEligibleSql } from '@/lib/discover';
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

type Evidence = Pick<DecisionSubject, 'text' | 'textTruncated' | 'contains' | 'media'>;
function words(text: string): Evidence {
  const truncated = text.length > MAX_TEXT_CHARS;
  const bounded = text.slice(0, MAX_TEXT_CHARS);
  // A potential credential is never sent. The normalizer forbids a pass over incomplete text.
  if (blocksSharing(findInText(bounded, 'published'))) return { text: '', textTruncated: true, contains: ['text'], media: [] };
  return { text: bounded, textTruncated: truncated, contains: ['text'], media: [] };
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
  // UTF-8 uses at most four bytes per scalar. Inline images share the adapter's request bound.
  if (size > MAX_TEXT_CHARS * 4 + DECISION_IMAGE_BYTES) return { ...words(title), textTruncated: true };
  const body = new TextDecoder('utf-8', { fatal: true }).decode(await bytes(file, size));
  return pageEvidence(title, kind, body, file, media);
}

export async function readSubject(tx: Tx, subjectRef: string, purpose: GatePurpose): Promise<GateLoad> {
  const item = await allowed(tx, subjectRef, purpose);
  const deny = (held: boolean): GateLoad => ({ ok: false, reason: held ? 'not_authorized' : 'not_on_discover' });
  if (!item.eligible) return deny(item.held);
  const content = await evidence(tx, item);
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
async function pageEvidence(title: string, kind: ArtifactKind, body: string, file: string, files: MediaFile[]): Promise<Evidence> {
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
  return { ...words(title + '\n' + text), contains: [...contains], media: complete ? media : [] };
}
