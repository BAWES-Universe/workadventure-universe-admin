import { generateMetadata } from '@/app/a/[id]/page';
import { generateMetadata as versionMetadata } from '@/app/a/[id]/v/[version]/page';
import { ArtifactError } from '@/lib/artifacts';
import { openByLink, type PublicView } from '@/lib/artifact-service';

jest.mock('@/lib/artifact-service', () => ({ openByLink: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const opened = openByLink as jest.MockedFunction<typeof openByLink>;
const page: PublicView = { title: 'Dubai trip, day 3', kind: 'page', makerName: 'Laura', byName: null, version: 4, url: 'https://artifacts.example/p.html', content: null };
const metadataFor = (id: string) => generateMetadata({ params: Promise.resolve({ id }) });

describe('what a pasted artifact link previews as', () => {
  beforeEach(() => opened.mockReset());

  it('names the artifact and who made it, and nothing of its content', async () => {
    opened.mockResolvedValue({ ...page, content: '# Secret notes' });
    const metadata = await metadataFor('a1');
    expect(metadata.title).toBe('Dubai trip, day 3');
    expect(metadata.description).toBe('By Laura Brick');
    expect(metadata.openGraph).toEqual({
      title: 'Dubai trip, day 3', description: 'By Laura Brick', siteName: 'Universe',
      images: [{ url: '/a/a1/cover.jpg?v=4&p=pending', width: 1200, height: 630, alt: 'Dubai trip, day 3' }],
    });
    expect(JSON.stringify(metadata)).not.toContain('Secret notes');
    expect(JSON.stringify(metadata)).not.toContain('artifacts.example');
    expect(metadata.robots).toEqual({ index: false, follow: false });
  });

  it('shows the public line before the credit, for each format', async () => {
    for (const [kind, name] of [['app', 'Mini app'], ['markdown', 'Document'], ['svg', 'Drawing']] as const) {
      opened.mockResolvedValue({ ...page, kind, line: name });
      expect((await metadataFor(`k-${kind}`)).description).toBe(`${name} By Laura Brick`);
    }
  });

  it('names the person with their Brick when the link may show their name', async () => {
    opened.mockResolvedValue({ ...page, byName: 'AH(Melon)', makerName: 'Brick' });
    expect((await metadataFor('named')).description).toBe('By AH(Melon) with Brick');
  });

  it('keeps the plain "Universe" for a link that is not available or could not be loaded', async () => {
    opened.mockRejectedValueOnce(new ArtifactError('not_found', 404, 'No such artifact.'));
    const gone = await metadataFor('gone');
    expect(gone).toEqual({ title: 'Universe', robots: { index: false, follow: false }, referrer: 'no-referrer' });
    opened.mockRejectedValueOnce(new Error('db down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect((await metadataFor('broken')).title).toBe('Universe');
  });

  it('opens the version a card names in the path, or nothing, and treats anything else there as a link that is not available', async () => {
    opened.mockResolvedValue(page);
    const forVersion = (id: string, version: string) => versionMetadata({ params: Promise.resolve({ id, version }) });
    const third = await forVersion('ver-3', '3');
    expect(third.title).toBe('Dubai trip, day 3');
    expect(JSON.stringify(third.openGraph)).toContain('/a/ver-3/cover.jpg?v=3&p=pending');
    expect(opened).toHaveBeenLastCalledWith('ver-3', undefined, 3);
    // The plain address has no version, and a query on it does not give it one
    await generateMetadata({ params: Promise.resolve({ id: 'ver-none' }), searchParams: Promise.resolve({ v: '3' }) } as never);
    expect(opened).toHaveBeenLastCalledWith('ver-none');
    opened.mockClear();
    for (const [index, version] of ['abc', '0', '01', '-1', '2.5', '1e3', '9999999999', '1%2F2'].entries()) {
      expect(await forVersion(`ver-bad-${index}`, version)).toEqual({ title: 'Universe', robots: { index: false, follow: false }, referrer: 'no-referrer' });
    }
    expect(opened).not.toHaveBeenCalled();
  });
});
