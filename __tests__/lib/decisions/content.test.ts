import type { Prisma } from '@prisma/client';
import { artifactFiles } from '@/lib/artifact-storage';
import { readSubject, listingFingerprint, inspectSubject } from '@/lib/decisions/content';
import { MAX_MEDIA_ITEMS, MAX_REF_CHARS, MAX_TEXT_CHARS } from '@/lib/decisions/engine';
import { collectionSubject } from '@/lib/decisions/collections';
import { DECISION_IMAGE_BYTES } from '@/lib/decisions/provider-media';

jest.mock('@/lib/db', () => ({ prisma: {} }));
jest.mock('@/lib/artifact-storage', () => ({ artifactFiles: { read: jest.fn() } }));
jest.mock('@/lib/decisions/collections', () => ({ collectionSubject: jest.fn() }));

const read = jest.mocked(artifactFiles.read);
const collection = jest.mocked(collectionSubject);
const verdict = jest.fn();
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const image = '<img src="' + png + '">';
const picture = Buffer.from(png.split(',')[1], 'base64');
const file = 'artifacts/sample/version/index.html';
const attachment = { name: 'cat.png', contentType: 'image/png', key: 'artifacts/sample/version/cat.png', sizeBytes: picture.byteLength };
const check = { epoch: 2, version: 7, state: 'checking', due: true, title: 'Lantern', template: null, held: false, kind: 'page', file, media: [] };
const query = jest.fn();
const versions = jest.fn();
const shelves = jest.fn();
const opening = jest.fn();
const openerSettings = jest.fn();
const tx = { $queryRaw: query, decisionReceipt: { findFirst: verdict }, brickTemplateVersion: { findUniqueOrThrow: versions }, discoverShelf: { findMany: shelves },
  pageOpening: { findUnique: opening }, pageOpenerSettings: { findUnique: openerSettings } } as unknown as Prisma.TransactionClient;
const load = () => readSubject(tx, 'l:dawn', 'live');

function source(body: string, fields = {}) {
  const row = { ...check, size: Buffer.byteLength(body), ...fields };
  query.mockResolvedValue([row]);
  read.mockResolvedValue(Buffer.from(body));
  return row;
}

beforeEach(() => {
  jest.resetAllMocks();
  shelves.mockResolvedValue([{ id: 'words', labelEn: 'Books', labelAr: 'كتب' }]);
  verdict.mockResolvedValue(false);
  source('Morning');
});

it('scopes refs, excludes held and delayed items, and returns no content on refusal', async () => {
  for (const ref of ['team:copy', 'a:artifact', 'l:', 'l:' + 'x'.repeat(MAX_REF_CHARS)]) {
    expect((await readSubject(tx, ref, 'live')).ok).toBe(false);
  }
  expect(query).not.toHaveBeenCalled();
  query.mockResolvedValue([]);
  expect((await load()).ok).toBe(false);
  for (const fields of [{ due: false }, { state: 'off' }, { state: 'cant_verify' }, { state: 'needs_changes' }]) {
    source('Morning', fields);
    expect((await load()).ok).toBe(false);
  }
  source('Morning', { held: true });
  expect(await load()).toEqual({ ok: false, reason: 'not_authorized' });
  expect(await inspectSubject(tx, 'l:dawn', 'shadow')).toEqual({ eligible: false, held: true, fingerprint: '' });
  expect(read).not.toHaveBeenCalled();
});

it('accepts a public listing in shadow only, unless a matching engine verdict allows replacement', async () => {
  source('Morning', { state: 'on_discover' });
  expect((await load()).ok).toBe(false);
  expect((await readSubject(tx, 'l:dawn', 'shadow')).ok).toBe(true);
  verdict.mockResolvedValue(true);
  expect((await load()).ok).toBe(true);
  source('Morning', { state: 'needs_changes' });
  verdict.mockResolvedValue(true);
  expect((await load()).ok).toBe(true);
  expect(verdict).toHaveBeenCalledWith({
    where: { subjectRef: 'l:dawn', fingerprint: listingFingerprint('dawn', 2, 7, 'Lantern'), applied: true }, select: { jobId: true },
  });
  source('Morning', { state: 'off' });
  expect((await load()).ok).toBe(false);
});

it('binds the exact published snapshot and suppresses metadata', async () => {
  const fp = listingFingerprint('dawn', 2, 7, 'Lantern');
  const cases = [fp, listingFingerprint('dusk', 2, 7, 'Lantern'), listingFingerprint('dawn', 2, 8, 'Lantern'),
    listingFingerprint('dawn', 3, 7, 'Lantern'), listingFingerprint('dawn', 2, 7, 'Paper')];
  expect(new Set(cases).size).toBe(5);
  expect(fp).toMatch(/^2\.[a-f0-9]{64}$/);
  expect(await load()).toEqual({ ok: true, subject: {
    fingerprint: fp, scope: 'on-discover', subjectRef: 'l:dawn', held: false, contains: ['text'], media: [], shelves: ['words'], shelfNames: [{ id: 'words', labelEn: 'Books', labelAr: 'كتب' }],
    text: 'Lantern\nMorning', textTruncated: false,
  } });
  expect(read).toHaveBeenCalledWith(file, { start: 0, end: 6 });
});

it('checks again after I/O even when the title alone changed or the setting went off', async () => {
  const current = source('Morning');
  query.mockResolvedValueOnce([{ ...current, title: 'Yesterday' }]);
  expect((await load()).ok).toBe(false);
  query.mockResolvedValueOnce([current]).mockResolvedValue([]);
  expect((await load()).ok).toBe(false);
});

it('reads the shared template snapshot and filters shelves restricted to artifacts', async () => {
  source('Morning', { template: 'sample' });
  versions.mockResolvedValue({ description: 'Lighthouse', firstThing: 'Ahoy', chatInstructions: 'Teach', needs: [], routines: [{ words: 'Divide' }] });
  const result = await load();
  expect(result).toMatchObject({ ok: true, subject: { contains: ['text'], text: expect.stringContaining('Divide') } });
  expect(versions).toHaveBeenCalledWith({ where: { templateId_number: { templateId: 'sample', number: 7 } },
    select: { description: true, firstThing: true, chatInstructions: true, needs: true, routines: true } });
  expect(shelves).toHaveBeenCalledWith(expect.objectContaining({ where: { artifactsOnly: false, retiredAt: null } }));
  expect(read).not.toHaveBeenCalled();
});

it('checks the whole ordered selection, keeps entry IDs out, and rejects stale, hidden or empty collections', async () => {
  const sample = { id: 'sunset', revision: 4, state: 'checking', title: 'Arcade', intro: 'Sky', entries: [
    { kind: 'artifact', title: 'Blue', subjectId: 'id-a', version: 3 }, { kind: 'brick_template', title: 'Orange', subjectId: 'id-b', version: 5 },
  ] };
  const get = () => readSubject(tx, 'c:sunset', 'live');
  collection.mockResolvedValue(sample);
  const result = await get();
  expect(result).toMatchObject({ ok: true, subject: { fingerprint: expect.stringMatching(/^4\./), shelves: [],
    text: JSON.stringify({ title: 'Arcade', intro: 'Sky', entries: [{ kind: 'artifact', title: 'Blue' }, { kind: 'brick_template', title: 'Orange' }] }) } });
  collection.mockResolvedValueOnce({ ...sample, entries: [...sample.entries].reverse() });
  expect((await get()).ok).toBe(false);
  collection.mockResolvedValue({ ...sample, state: 'public' });
  expect((await get()).ok).toBe(false);
  expect((await readSubject(tx, 'c:sunset', 'shadow')).ok).toBe(true);
  verdict.mockResolvedValue(true);
  expect((await get()).ok).toBe(true);
  collection.mockResolvedValue({ ...sample, state: 'needs_changes' });
  expect((await get()).ok).toBe(true);
  for (const value of [null, { ...sample, state: 'private' }, { ...sample, entries: [] }]) {
    collection.mockResolvedValue(value);
    expect((await get()).ok).toBe(false);
  }
  expect(read).not.toHaveBeenCalled();
});

it('passes the entire local image set as bounded bytes without a signed address, path or filename', async () => {
  const body = '<img src="cat.png" alt="Night">';
  source(body, { media: [attachment] });
  read.mockResolvedValueOnce(Buffer.from(body)).mockResolvedValueOnce(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(picture); controller.close(); },
  }));
  const result = await load();
  expect(result).toMatchObject({ ok: true, subject: { media: [{ kind: 'image', ref: png }], contains: ['text', 'image'], textTruncated: false } });
  expect(JSON.stringify(result)).not.toContain('cat.png');
  expect(JSON.stringify(result)).toContain('Night');
  expect(read).toHaveBeenLastCalledWith(attachment.key, { start: 0, end: picture.byteLength - 1 });
});

it('recognizes inline images in both pages and documents, without including bytes in text', async () => {
  for (const [kind, body] of [['page', image], ['page', '<img alt="Coral" src="' + png + '">'], ['markdown', '![Coral](' + png + ')']]) {
    source(body, { kind });
    const result = await load();
    expect(result).toMatchObject({ ok: true, subject: { media: [{ kind: 'image', ref: png }], contains: ['text', 'image'], textTruncated: false } });
    expect(result.ok && result.subject.text).not.toContain('base64');
  }
});

it('reads an image source wherever it stands among the attributes, and keeps the other attributes for the checks', async () => {
  for (const body of ['<img width="100" src="' + png + '">', "<img class='a' alt=\"Coral\" src='" + png + "' loading=\"lazy\">", '<IMG ALT="Coral" SRC="' + png + '" height=20>', '<img\n  alt="Coral"\n  src="' + png + '"\n/>']) {
    source(body);
    const result = await load();
    expect(result).toMatchObject({ ok: true, subject: { media: [{ kind: 'image', ref: png }], contains: ['text', 'image'] } });
    expect(result.ok && result.subject.text).not.toContain('base64');
  }
  source('<img alt="Coral" width="100" src="' + png + '">');
  const kept = await load();
  expect(kept.ok && kept.subject.text).toMatch(/Coral/);
});

it('still treats anything but a reviewed src as evidence it cannot read, wherever src stands', async () => {
  for (const body of ['<img width="100" src="https://example.invalid/page">', '<img width="100" src="' + png + '" srcset="other.png 2x">', '<img data-src="' + png + '">', '<img alt="x src=' + png + '">', '<img onerror="draw()" src="' + png + '">']) {
    source(body);
    expect(await load()).toMatchObject({ ok: true, subject: { contains: ['text', 'image'], media: [] } });
  }
});

it('never follows a remote URL, executes code or presents a partial picture set as complete', async () => {
  const fetch = jest.spyOn(global, 'fetch').mockRejectedValue(new Error());
  try {
    for (const fragment of ['<img src="https://example.invalid/page">', '<img srcset="unknown">', '<style>p{background:url(coral)}</style>',
      '<img src="data:image/png;base64,QUJD">', '<canvas>', '<script>draw()</script>', '![Fish][label]', '<svg>', '<iframe>', image.repeat(MAX_MEDIA_ITEMS)]) {
      source(image + fragment);
      expect(await load()).toMatchObject({ ok: true, subject: { contains: ['text', 'image'], media: [] } });
    }
    source('Drawing', { kind: 'svg' });
    expect(await load()).toMatchObject({ ok: true, subject: { contains: ['text', 'image'], media: [] } });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

it('requires unsupported modalities even when image and text are available', async () => {
  source('<audio></audio><video></video>');
  expect(await load()).toMatchObject({ ok: true, subject: { contains: ['text', 'audio', 'video'] } });
  source('<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">');
  expect(await load()).toMatchObject({ ok: true, subject: { contains: ['text', 'image', 'video'] } });
  source('Morning', { media: [{ ...attachment, name: 'song.mp3', key: 'artifacts/sample/version/song.mp3', contentType: 'audio/mpeg' }] });
  expect(await load()).toMatchObject({ ok: true, subject: { contains: ['text', 'audio'] } });
});

it('rejects incomplete, missing, invalid or misplaced objects and bounds reads', async () => {
  read.mockResolvedValueOnce(Buffer.from('Mo'));
  await expect(load()).rejects.toThrow('incomplete_version');
  source('Morning', { media: [{ ...attachment, key: 'another/place/cat.png' }] });
  await expect(load()).rejects.toThrow('invalid_media');
  source('Morning', { media: [{ ...attachment, sizeBytes: DECISION_IMAGE_BYTES + 1 }] });
  read.mockClear();
  expect(await load()).toMatchObject({ ok: true, subject: { media: [], contains: ['text', 'image'] } });
  expect(read).toHaveBeenCalledTimes(1);
  source('Morning', { size: -1 });
  await expect(load()).rejects.toThrow('invalid_version_size');
  source('Morning', { size: 2 });
  read.mockResolvedValueOnce(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Buffer.from('x')); controller.close(); },
  }));
  await expect(load()).rejects.toThrow('incomplete_version');
  read.mockResolvedValueOnce(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Buffer.from('xyz')); controller.close(); },
  }));
  await expect(load()).rejects.toThrow('invalid_version_size');
  read.mockResolvedValueOnce(Buffer.from([0xff, 0xff]));
  await expect(load()).rejects.toThrow();
  source('Morning', { file: null });
  await expect(load()).rejects.toThrow('invalid_version');
  read.mockClear();
  source('Morning', { size: DECISION_IMAGE_BYTES + MAX_TEXT_CHARS * 4 + 1 });
  expect(await load()).toMatchObject({ ok: true, subject: { textTruncated: true } });
  expect(read).not.toHaveBeenCalled();
});

it('counts cut text as partial and suppresses text that resembles a credential', async () => {
  source('M'.repeat(MAX_TEXT_CHARS));
  expect(await load()).toMatchObject({ ok: true, subject: { textTruncated: true, text: expect.stringMatching(new RegExp('^.{' + MAX_TEXT_CHARS + '}$', 's')) } });
  source('Demo link https://person:example@example.invalid/');
  expect(await load()).toMatchObject({ ok: true, subject: { textTruncated: true, text: '' } });
});
