import { generateMetadata } from '@/app/a/[id]/page';
import { ArtifactError } from '@/lib/artifacts';
import { openByLink, type PublicView } from '@/lib/artifact-service';

jest.mock('@/lib/artifact-service', () => ({ openByLink: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const opened = openByLink as jest.MockedFunction<typeof openByLink>;
const page: PublicView = { title: 'Dubai trip, day 3', kind: 'page', makerName: 'Laura', version: 4, url: 'https://artifacts.example/p.html', content: null };
const metadataFor = (id: string) => generateMetadata({ params: Promise.resolve({ id }) });

describe('what a pasted artifact link previews as', () => {
  beforeEach(() => opened.mockReset());

  it('names the artifact and who made it, and nothing of its content', async () => {
    opened.mockResolvedValue({ ...page, content: '# Secret notes' });
    const metadata = await metadataFor('a1');
    expect(metadata.title).toBe('Dubai trip, day 3');
    expect(metadata.description).toBe('Page by Laura');
    expect(metadata.openGraph).toEqual({ title: 'Dubai trip, day 3', description: 'Page by Laura' });
    expect(JSON.stringify(metadata)).not.toContain('Secret notes');
    expect(JSON.stringify(metadata)).not.toContain('artifacts.example');
    expect(metadata.robots).toEqual({ index: false, follow: false });
  });

  it('uses the same kind names as the game cards', async () => {
    for (const [kind, name] of [['app', 'Mini app'], ['markdown', 'Document'], ['svg', 'Drawing']] as const) {
      opened.mockResolvedValue({ ...page, kind });
      expect((await metadataFor(`k-${kind}`)).description).toBe(`${name} by Laura`);
    }
  });

  it('keeps the plain "Universe" for a link that is not available or could not be loaded', async () => {
    opened.mockRejectedValueOnce(new ArtifactError('not_found', 404, 'No such artifact.'));
    const gone = await metadataFor('gone');
    expect(gone).toEqual({ title: 'Universe', robots: { index: false, follow: false }, referrer: 'no-referrer' });
    opened.mockRejectedValueOnce(new Error('db down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect((await metadataFor('broken')).title).toBe('Universe');
  });

  it('opens the version a card names, or nothing, and treats anything else in ?v as a link that is not available', async () => {
    opened.mockResolvedValue(page);
    expect((await generateMetadata({ params: Promise.resolve({ id: 'ver-3' }), searchParams: Promise.resolve({ v: '3' }) })).title).toBe('Dubai trip, day 3');
    expect(opened).toHaveBeenLastCalledWith('ver-3', undefined, 3);
    await metadataFor('ver-none');
    expect(opened).toHaveBeenLastCalledWith('ver-none');
    opened.mockClear();
    for (const [index, v] of ['abc', '0', '01', '-1', '2.5', '1e3', '9999999999', ['1', '2']].entries()) {
      const metadata = await generateMetadata({ params: Promise.resolve({ id: `ver-bad-${index}` }), searchParams: Promise.resolve({ v }) });
      expect(metadata).toEqual({ title: 'Universe', robots: { index: false, follow: false }, referrer: 'no-referrer' });
    }
    expect(opened).not.toHaveBeenCalled();
  });
});
