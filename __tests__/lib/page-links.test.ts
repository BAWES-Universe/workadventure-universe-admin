import { withLinkOpener, withoutLinkOpener } from '@/lib/page-links';
import { artifactFiles } from '@/lib/artifact-storage';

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
    for (const own of [PAGE, '<script data-universe-links>1</script><p>after</p>', '<script>1</script>']) {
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

  it('is never put on a document or a drawing', async () => {
    send.mockResolvedValue({});
    await artifactFiles.put('a/1/index.md', '# Hello', 'text/markdown; charset=utf-8');
    expect(stored()).toBe('# Hello');
  });
});
