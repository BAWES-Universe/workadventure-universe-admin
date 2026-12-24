import { withLinkOpener, withoutLinkOpener } from '@/lib/page-links';
import { artifactFiles } from '@/lib/artifact-storage';
import { storePagesAgain } from '@/lib/page-links-backfill';

const send = jest.fn();
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: (command: unknown) => send(command) })),
  PutObjectCommand: jest.fn((input: unknown) => ({ input })),
  GetObjectCommand: jest.fn((input: unknown) => ({ input })),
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
    expect(served.startsWith(PAGE)).toBe(true);
    expect(served).toContain('<script data-universe-links>');
    expect(withLinkOpener(served)).toBe(served);
    expect(withoutLinkOpener(served)).toBe(PAGE);
  });

  it('leaves what a page wrote itself where it is', () => {
    const quoting = "<script>var s='<script data-universe-links>';run()</script>";
    for (const own of [PAGE, '<script data-universe-links>1</script><p>after</p>', '<script data-universe-links>own()</script>', quoting, '<script>1</script>']) {
      expect(withoutLinkOpener(own)).toBe(own);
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
      withLinkOpener(PAGE).slice(PAGE.length, -1),
    ];
    for (const page of pages) {
      send.mockReset().mockResolvedValue({});
      await artifactFiles.put('a/1/index.html', page, 'text/html; charset=utf-8');
      bucketHolds(stored());
      expect(await artifactFiles.get('a/1/index.html')).toBe(page);
      bucketHolds(page);
      expect(await artifactFiles.get('a/1/index.html')).toBe(page);
    }
  });

  it('is never put on a document or a drawing', async () => {
    send.mockResolvedValue({});
    await artifactFiles.put('a/1/index.md', '# Hello', 'text/markdown; charset=utf-8');
    expect(stored()).toBe('# Hello');
  });
});

describe('storing older pages again', () => {
  const rows = [{ id: 'a', fileKey: 'a/1/index.html' }, { id: 'b', fileKey: 'b/1/index.html' }];
  const db = () => ({ artifactVersion: { findMany: jest.fn().mockResolvedValueOnce(rows).mockResolvedValue([]) } });
  const files = () => ({ get: jest.fn().mockResolvedValue(PAGE), put: jest.fn().mockResolvedValue(undefined) });

  it('only counts unless told to write', async () => {
    const stored = files();
    expect(await storePagesAgain(db() as never, stored, false)).toEqual({ pages: 2, failed: 0 });
    expect(stored.put).not.toHaveBeenCalled();
  });

  it('stores each page as it was written, asks only for pages, and carries on past one that fails', async () => {
    const stored = files();
    stored.get.mockRejectedValueOnce(new Error('gone'));
    const database = db();
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await storePagesAgain(database as never, stored, true)).toEqual({ pages: 2, failed: 1 });
    expect(stored.put.mock.calls).toEqual([['b/1/index.html', PAGE, 'text/html; charset=utf-8']]);
    expect(database.artifactVersion.findMany.mock.calls[0][0].where).toEqual({ artifact: { kind: { in: ['app', 'page'] } } });
    expect(database.artifactVersion.findMany.mock.calls[1][0].where.id).toEqual({ gt: 'b' });
    quiet.mockRestore();
  });
});
