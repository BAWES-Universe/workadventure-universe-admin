import type { Prisma } from '@prisma/client';
import { artifactFiles } from '@/lib/artifact-storage';
import { readSubject, listingFingerprint, inspectSubject } from '@/lib/decisions/content';
import { MAX_MEDIA_ITEMS, MAX_REF_CHARS, MAX_TEXT_CHARS } from '@/lib/decisions/engine';
import { collectionSubject } from '@/lib/decisions/collections';
import { DECISION_IMAGE_BYTES } from '@/lib/decisions/provider-media';
import { LINK_OPENER_BYTES, storedWithLinkOpener } from '@/lib/page-links';

jest.mock('@/lib/db', () => ({ prisma: {} }));
jest.mock('@/lib/artifact-storage', () => ({ artifactFiles: { read: jest.fn() } }));
jest.mock('@/lib/decisions/collections', () => ({ collectionSubject: jest.fn() }));

const read = jest.mocked(artifactFiles.read);
const collection = jest.mocked(collectionSubject);
const verdict = jest.fn();
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const image = '<img src="' + png + '">';
const file = 'artifacts/sample/version/index.html';
const attachment = { name: 'cat.png', contentType: 'image/png', key: 'artifacts/sample/version/cat.png', sizeBytes: 70 };
const check = { epoch: 2, version: 7, state: 'checking', due: true, title: 'Lantern', template: null, held: false, kind: 'page', file, media: [] };
const query = jest.fn();
const versions = jest.fn();
const shelves = jest.fn();
const tx = { $queryRaw: query, decisionReceipt: { findFirst: verdict }, brickTemplateVersion: { findUniqueOrThrow: versions }, discoverShelf: { findMany: shelves } } as unknown as Prisma.TransactionClient;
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
  expect(read).toHaveBeenCalledWith(file, { start: 0, end: 6 + LINK_OPENER_BYTES });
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

// Pictures are not checked: none is read or sent, and a page does not wait because it has them
it('reads no attached picture and does not mark the page as holding one', async () => {
  const body = '<img src="cat.png" alt="Night">';
  source(body, { media: [attachment] });
  const result = await load();
  expect(result).toMatchObject({ ok: true, subject: { media: [], contains: ['text'], textTruncated: false } });
  expect(JSON.stringify(result)).toContain('Night');
  expect(read).toHaveBeenCalledTimes(1);
});

it('takes pictures written into a page or document as data out of the words', async () => {
  const long = 'data:image/png;base64,iVBORw0KGgo' + 'A'.repeat(MAX_TEXT_CHARS * 2);
  for (const [kind, body] of [['page', '<p>Coral</p><img alt="Fish" src="' + long + '">'], ['page', '<p>Coral</p><style>p{background:url(' + long + ')}</style>'], ['markdown', 'Coral\n\n![Fish](' + long + ')']]) {
    source(body, { kind });
    const result = await load();
    expect(result).toMatchObject({ ok: true, subject: { media: [], contains: ['text'], textTruncated: false } });
    expect(result.ok && result.subject.text).toContain('Coral');
    expect(result.ok && result.subject.text).not.toContain('AAAA');
  }
  source('<p>data:image/png;base64,wordsinplainsight</p>');
  const shown = await load();
  expect(shown.ok && shown.subject.text).toContain('wordsinplainsight');
});

it('lets pictures of any kind through on their words, and holds what can show words not in the source', async () => {
  const fetch = jest.spyOn(global, 'fetch').mockRejectedValue(new Error());
  try {
    for (const fragment of ['<img src="https://example.invalid/page">', '<img srcset="unknown">', '<style>p{background:url(coral)}</style>', '<canvas></canvas>', '<svg></svg>', image.repeat(MAX_MEDIA_ITEMS + 1)]) {
      source(image + fragment);
      expect(await load()).toMatchObject({ ok: true, subject: { contains: ['text'], media: [], textTruncated: false } });
    }
    for (const fragment of ['<script>draw()</script>', '<img onerror="draw()" src="x">']) {
      source('Coral ' + fragment);
      expect(await load()).toMatchObject({ ok: true, subject: { contains: ['text'], media: [], textTruncated: false, text: expect.stringContaining('draw()') } });
    }
    for (const fragment of ['<script src="x.js"></script>', '<iframe></iframe>', '<script>import("https://unpkg.com/x")</script>']) {
      source('Coral ' + fragment);
      expect(await load()).toMatchObject({ ok: true, subject: { contains: ['text'], media: [], textTruncated: true } });
    }
    source('<svg><text>Drawing</text></svg>', { kind: 'svg' });
    expect(await load()).toMatchObject({ ok: true, subject: { contains: ['text'], textTruncated: false } });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

it('requires unsupported modalities even when image and text are available', async () => {
  source('<audio></audio><video></video>');
  expect(await load()).toMatchObject({ ok: true, subject: { contains: ['text', 'audio', 'video'] } });
  source('<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">');
  expect(await load()).toMatchObject({ ok: true, subject: { contains: ['text'] } });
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
  expect(await load()).toMatchObject({ ok: true, subject: { media: [], contains: ['text'] } });
  expect(read).toHaveBeenCalledTimes(1);
  source('Morning', { size: -1 });
  await expect(load()).rejects.toThrow('invalid_version_size');
  source('Morning', { size: 2 });
  read.mockResolvedValueOnce(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Buffer.from('x')); controller.close(); },
  }));
  await expect(load()).rejects.toThrow('incomplete_version');
  read.mockResolvedValueOnce(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Buffer.from('x'.repeat(3 + LINK_OPENER_BYTES))); controller.close(); },
  }));
  await expect(load()).rejects.toThrow('invalid_version_size');
  read.mockResolvedValueOnce(Buffer.from('xyz'));
  await expect(load()).rejects.toThrow('incomplete_version');
  read.mockResolvedValueOnce(Buffer.from([0xff, 0xff]));
  await expect(load()).rejects.toThrow();
  source('Morning', { file: null });
  await expect(load()).rejects.toThrow('invalid_version');
  read.mockClear();
  source('Morning', { size: DECISION_IMAGE_BYTES + MAX_TEXT_CHARS * 4 + 1 });
  expect(await load()).toMatchObject({ ok: true, subject: { textTruncated: true } });
  expect(read).not.toHaveBeenCalled();
});

it('reads a stored page to its end, past the script storage adds for its links', async () => {
  for (const page of ['<p>The last words</p>', '\uFEFF<!doctype html><html><head></head><body>مرحبا, the last words</body></html>']) {
    const row = source(page);
    const stored = Buffer.from(storedWithLinkOpener(page));
    expect(stored.byteLength).toBeGreaterThan(row.size);
    read.mockImplementation(async (_key, range) => stored.subarray(range!.start, range!.end + 1));
    expect(await load()).toMatchObject({ ok: true, subject: { textTruncated: false, text: 'Lantern\n' + page.replace('\uFEFF', '') } });
  }
});

it('counts cut text as partial and suppresses text that resembles a credential', async () => {
  source('M'.repeat(MAX_TEXT_CHARS));
  expect(await load()).toMatchObject({ ok: true, subject: { textTruncated: true, text: expect.stringMatching(new RegExp('^.{' + MAX_TEXT_CHARS + '}$', 's')) } });
  source('Demo link https://person:example@example.invalid/');
  expect(await load()).toMatchObject({ ok: true, subject: { textTruncated: true, text: '' } });
});

it('says why part of a version was not read, and never what a key was', async () => {
  const unread = async (body: string) => {
    source(body);
    const got = await load();
    if (!got.ok) throw new Error('not loaded');
    return got.subject.unread;
  };
  expect(await unread('<p>Plain words</p>')).toBeUndefined();
  expect(await unread('<script src="https://cdn.jsdelivr.net/npm/x.js"></script>')).toBe('code');
  expect(await unread('<iframe src="https://example.invalid/"></iframe>')).toBe('embed');
  expect(await unread('<link rel="stylesheet" href="https://example.invalid/a.css">')).toBe('code');
  expect(await unread('<style>@import "https://example.invalid/a.css";</style>')).toBe('code');
  // Nothing is loaded by these, so "from another website" would be wrong
  for (const page of [
    '<meta http-equiv="refresh" content="0;url=https://example.invalid">',
    '<base href="https://example.invalid/">',
    '<script>new RTCPeerConnection()</script>',
    '<script>location.href = "https://example.invalid"</script>',
    '<a href="https://example.invalid">go</a><script>document.querySelector("a").click()</script>',
  ]) expect(await unread(page)).toBe('other');
  expect(await unread('M'.repeat(MAX_TEXT_CHARS + 1))).toBe('long');
  // Sound cannot be fixed by a Brick, so it is the cause told even beside one that can
  expect(await unread('<audio></audio><iframe></iframe>')).toBe('media');
  // A possible key comes before everything, and only that there may be one is kept
  expect(await unread('<audio></audio><p>password: Zx9qLm4TvB7n</p>')).toBe('secret');
  source('<p>password: Zx9qLm4TvB7n</p>');
  expect(JSON.stringify(await load())).not.toContain('Zx9qLm4TvB7n');
});

it.each([
  ['an escaped quote', '="', '\\"', '";'],
  ['the opening of a comment', '=1;', '/*/', ' */'],
])('keeps its place in a program with no blank space, when %s stands where one piece ends and the next begins', async (_case, before, mark, after) => {
  // With no space or new line near, the next piece starts 4,000 characters before the end of this one: here, between the mark's two
  const cut = MAX_TEXT_CHARS - 4_000;
  const open = 'a' + before;
  const code = open + 'x'.repeat(cut - 1 - open.length) + mark + 'x'.repeat(8_000) + ' password: ExampleOnlySecret' + after;
  source('<script>' + code + '</script>');
  expect(await load()).toMatchObject({ ok: true, subject: { unread: 'secret', text: '' } });
});

it('reads code as code when looking for keys, and keeps what only calls itself a picture', async () => {
  source('<script>const secret = Math.random(); const token = this.nextToken();</script>');
  expect(await load()).toMatchObject({ ok: true, subject: { textTruncated: false, text: expect.stringContaining('nextToken') } });
  source('<script>const apiKey = "Zx9qLm4TvB7n";</script>');
  expect(await load()).toMatchObject({ ok: true, subject: { textTruncated: true, text: '' } });
  source('<p>password: Zx9qLm4TvB7n</p>');
  expect(await load()).toMatchObject({ ok: true, subject: { textTruncated: true, text: '' } });
  source('<script>show(atob(x.src = "data:image/png;base64,aGlkZGVud29yZHM"))</script>');
  expect(await load()).toMatchObject({ ok: true, subject: { text: expect.stringContaining('aGlkZGVud29yZHM') } });
});

it('counts sound made by the code, and reads the page as written, not as shortened', async () => {
  source('<script>new Audio("a.mp3").play()</script>');
  expect(await load()).toMatchObject({ ok: true, subject: { contains: ['text', 'audio'] } });
  source('<meta data:image/gif;base64,R0lGODlhAAAA/http-equiv=refresh content="0;url=https://example.invalid">');
  expect(await load()).toMatchObject({ ok: true, subject: { textTruncated: true } });
  source('<p>data:image/gif;base64,R0lGODlhAAAA/SendMoneyTo</p>');
  expect(await load()).toMatchObject({ ok: true, subject: { text: expect.stringContaining('SendMoneyTo') } });
});

