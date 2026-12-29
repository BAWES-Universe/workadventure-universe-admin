import { withLinkOpener, withoutLinkOpener } from '@/lib/page-links';
import { artifactFiles } from '@/lib/artifact-storage';
import { bucketPages, storePagesAgain } from '@/lib/page-links-backfill';

const send = jest.fn();
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: (command: unknown) => send(command) })),
  PutObjectCommand: jest.fn((input: object) => ({ kind: 'put', input })),
  GetObjectCommand: jest.fn((input: object) => ({ kind: 'get', input })),
  DeleteObjectCommand: jest.fn((input: object) => ({ kind: 'delete', input })),
}));

beforeAll(() => {
  process.env.ARTIFACTS_S3_BUCKET = 'bucket';
  process.env.ARTIFACTS_S3_ENDPOINT = 'https://s3.example.test';
  process.env.ARTIFACTS_S3_ACCESS_KEY_ID = 'key';
  process.env.ARTIFACTS_S3_SECRET_ACCESS_KEY = 'secret';
  process.env.ARTIFACTS_PUBLIC_URL = 'https://files.example.test';
});
beforeEach(() => send.mockReset());

const PAGE = '<!doctype html><a href="https://site.example/">Go</a>';
const stored = () => (send.mock.calls[0][0] as { input: { Body: string } }).input.Body;
const bucketHolds = (text: string) => send.mockResolvedValue({ Body: { transformToString: async () => text } });

describe('the script that opens a page’s links in a new tab', () => {
  it('goes on once, however often it is added, and comes off again', () => {
    const served = withLinkOpener(PAGE);
    expect(served.startsWith('<!doctype html><script data-universe-links>')).toBe(true);
    expect(served.endsWith('</script><a href="https://site.example/">Go</a>')).toBe(true);
    expect(withLinkOpener(served)).toBe(served);
    expect(withoutLinkOpener(served)).toBe(PAGE);
  });

  it('leaves what a page wrote itself where it is', () => {
    const quoting = "<script>var s='<script data-universe-links>';run()</script>";
    for (const own of [PAGE, '<script data-universe-links>1</script><p>after</p>', '<script data-universe-links>own()</script>', quoting, '<script>1</script>']) {
      expect(withoutLinkOpener(own)).toBe(own);
    }
  });

  it('goes after the doctype and the html and head tags, so nothing left open in the page can swallow it', () => {
    const opener = withLinkOpener('');
    for (const [before, after] of [
      ['<!DOCTYPE html>', '<textarea>Notes'],
      ['\uFEFF<!-- saved -->\n <?xml version="1.0"?>\n<!doctype html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN">', '<p>old</p>'],
      ['<!--> <!---> <!doctype html>', '<title>Trip'],
      ['', '<textarea>Notes'],
      ['\uFEFF', '<p>no doctype</p>'],
      ['', '<!-- unfinished <!doctype html>'],
      ['', '<p>first</p><!doctype html>'],
      ['<!-- a --!><!doctype html>', '<p>bang</p>'],
      ['<!foo></ bar></><!doctype html>', '<p>odd</p>'],
      ['', '<!-- a --!><textarea> --> <!doctype html></textarea>'],
      ['', '<!--!><!doctype html>'],
      ['', '<!---!><!doctype html>'],
      ['<!----!><!doctype html>', '<p>empty</p>'],
      ['', `${'<!---->'.repeat(5000)}<p>many comments</p>`],
      ['<!doctype html><html lang="ar" dir="rtl">\n<head data-theme="a>b" data-x=\'>\' data-y=c>', '<title>Trip'],
      ['<!doctype html>\n<!-- c -->\n<HTML>\n<!-- d -->\n<Head>', '<script>first()</script>'],
      ['<html a"b data="x"y>', '<p>loose attributes</p>'],
      ['<head>', '<p>no doctype</p>'],
      ['<!doctype html><html>', '<body><header>not the head</header>'],
      ['<!doctype html>', '<header>not the head</header><headx>'],
      ['<!doctype html>', '<head data-open="'],
      ['<!doctype html>', '<html unfinished'],
    ]) {
      expect(withLinkOpener(before + after)).toBe(before + opener + after);
      expect(withoutLinkOpener(before + opener + after)).toBe(before + after);
    }
  });

  it('comes off only where it is put: a copy anywhere else is the page’s own', () => {
    const opener = withLinkOpener('');
    for (const own of [
      `<!doctype html><textarea>${opener}</textarea>`,
      `<!doctype html><meta charset="utf-8">${opener}<p>moved by an edit of the stored file</p>`,
      `<p>${opener}</p>`,
      `<!-- ${opener} -->`,
      `<p>appended</p>${opener}`,
    ]) {
      expect(withoutLinkOpener(own)).toBe(own);
      expect(withoutLinkOpener(withLinkOpener(own))).toBe(own);
    }
  });

  it('is on a stored page and not on the page read back', async () => {
    send.mockResolvedValue({});
    await artifactFiles.put('a/1/index.html', PAGE, 'text/html; charset=utf-8');
    expect(stored()).toBe(withLinkOpener(PAGE));
    bucketHolds(stored());
    expect(await artifactFiles.get('a/1/index.html')).toBe(PAGE);
  });

  it('gives a page back byte for byte, whether it was stored with the script or before there was one', async () => {
    const pages = [
      '',
      PAGE,
      `${PAGE}\n\r\n  `,
      '\uFEFF<p>مرحبا 👋</p>',
      '<p>open comment</p><!--',
      '<script>never closed',
      '<p>Mine</p><script data-universe-links>own()</script>',
      "<script>var s='<script data-universe-links>';run()</script>",
      // A page that quotes the whole script keeps its quote
      `<!doctype html><textarea>${withLinkOpener('')}</textarea>`,
      `<p>${withLinkOpener('')}</p>`,
      '<!doctype html><html lang="ar"><head data-a="1"><title>Trip</title>',
      // All of the script but its last character
      withLinkOpener('').slice(0, -1),
    ];
    for (const page of pages) {
      send.mockReset().mockResolvedValue({});
      await artifactFiles.put('a/1/index.html', page, 'text/html; charset=utf-8');
      bucketHolds(stored());
      expect(await artifactFiles.get('a/1/index.html')).toBe(page);
      // Read as it is, as a page stored before there was a script would be
      bucketHolds(page);
      expect(await artifactFiles.get('a/1/index.html')).toBe(page);
    }
  });

  it('gives back a page written with the script already in its place, and serves it with one', async () => {
    const opener = withLinkOpener('');
    for (const page of [opener, `${opener}<p>copied</p>`, withLinkOpener(PAGE), withLinkOpener(withLinkOpener('<!doctype html><head></head>'))]) {
      send.mockReset().mockResolvedValue({});
      await artifactFiles.put('a/1/index.html', page, 'text/html; charset=utf-8');
      bucketHolds(stored());
      const read = await artifactFiles.get('a/1/index.html');
      expect(read).toBe(page);
      // A private page is served from what is read back
      expect(withLinkOpener(read)).toBe(page);
    }
  });

  it('is never put on a document or a drawing', async () => {
    send.mockResolvedValue({});
    await artifactFiles.put('a/1/index.md', '# Hello', 'text/markdown; charset=utf-8');
    expect(stored()).toBe('# Hello');
  });
});

describe('storing older pages again', () => {
  type Command = { kind: 'put' | 'get' | 'delete'; input: { Key: string; Body?: string; IfMatch?: string; ContentType?: string; CacheControl?: string } };
  const files = new Map<string, { text: string; mark: string }>();
  let writes = 0;

  /** A bucket that honours `IfMatch` as S3 and R2 do, unless told not to. */
  function bucket({ honoursCondition = true, afterRead = () => {} }: { honoursCondition?: boolean | 'presence'; afterRead?: (key: string) => void } = {}) {
    send.mockImplementation(async ({ kind, input }: Command) => {
      const held = files.get(input.Key);
      if (kind === 'delete') {
        files.delete(input.Key);
        return {};
      }
      if (kind === 'get') {
        if (!held) throw Object.assign(new Error('NoSuchKey'), { $metadata: { httpStatusCode: 404 } });
        afterRead(input.Key);
        return { ETag: held.mark, Body: { transformToString: async () => held.text } };
      }
      if (honoursCondition && input.IfMatch !== undefined && (!held || (honoursCondition !== 'presence' && held.mark !== input.IfMatch))) {
        throw Object.assign(new Error('refused'), { $metadata: { httpStatusCode: held ? 412 : 404 } });
      }
      files.set(input.Key, { text: input.Body as string, mark: `"${++writes}"` });
      return {};
    });
  }
  const holds = (key: string, text: string) => files.set(key, { text, mark: `"${++writes}"` });
  const rows = ['a', 'b', 'c'].map((id) => ({ id, fileKey: `${id}/1/index.html` }));
  const db = () => ({ artifactVersion: { findMany: jest.fn().mockResolvedValueOnce(rows).mockResolvedValue([]) } });
  const puts = () => send.mock.calls.filter(([command]) => (command as Command).kind === 'put');

  beforeEach(() => {
    files.clear();
    holds('a/1/index.html', PAGE);
    holds('b/1/index.html', withLinkOpener(PAGE));
  });

  it('only counts unless told to write, and counts only the pages that lack the script', async () => {
    bucket();
    const lines: string[] = [];
    expect(await storePagesAgain(db() as never, bucketPages(), false, (line) => lines.push(line))).toEqual({ lacking: 1, stored: 0, already: 1, gone: 1, failed: 0 });
    expect(puts()).toHaveLength(0);
    expect(lines).toEqual([]);
  });

  it('stores the pages that lack it, over the copy read, and names versions and never addresses', async () => {
    bucket();
    const lines: string[] = [];
    const database = db();
    expect(await storePagesAgain(database as never, bucketPages(), true, (line) => lines.push(line))).toEqual({ lacking: 1, stored: 1, already: 1, gone: 1, failed: 0 });
    expect(files.get('a/1/index.html')?.text).toBe(withLinkOpener(PAGE));
    expect(puts()).toHaveLength(1);
    expect((puts()[0][0] as Command).input).toMatchObject({ Key: 'a/1/index.html', ContentType: 'text/html; charset=utf-8', CacheControl: 'public, max-age=31536000, immutable' });
    expect((puts()[0][0] as Command).input.IfMatch).toBeDefined();
    expect(lines).toEqual(['stored a']);
    expect(database.artifactVersion.findMany.mock.calls[0][0].where).toEqual({ artifact: { kind: { in: ['app', 'page'] } } });
    expect(database.artifactVersion.findMany.mock.calls[1][0].where.id).toEqual({ gt: 'c' });
  });

  it('never puts back a page removed between the read and the write', async () => {
    bucket({ afterRead: (key) => files.delete(key) });
    const lines: string[] = [];
    expect(await storePagesAgain(db() as never, bucketPages(), true, (line) => lines.push(line))).toMatchObject({ stored: 0, gone: 2, failed: 0 });
    expect(files.has('a/1/index.html')).toBe(false);
    expect(lines).toEqual(['left alone a: it changed or was removed']);
  });

  it('carries on past a page that cannot be read, and says which version', async () => {
    const lines: string[] = [];
    const pages = bucketPages();
    bucket();
    const read = jest.fn(pages.read).mockRejectedValueOnce(new TypeError('secret/key'));
    expect(await storePagesAgain(db() as never, { ...pages, read }, true, (line) => lines.push(line))).toMatchObject({ failed: 1, already: 1, gone: 1 });
    expect(lines).toEqual(['failed a: TypeError']);
  });

  it('checks first that the bucket refuses a write over a changed or removed file, and leaves nothing behind', async () => {
    for (const honoursCondition of [true, false]) {
      files.clear();
      bucket({ honoursCondition });
      expect(await bucketPages().refusesStale()).toBe(honoursCondition);
      expect(files.size).toBe(0);
    }
    // A store that only looks at whether the file is there
    files.clear();
    bucket({ honoursCondition: 'presence' });
    expect(await bucketPages().refusesStale()).toBe(false);
    expect(files.size).toBe(0);
  });
});
