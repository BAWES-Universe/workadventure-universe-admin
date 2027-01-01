import { GET as collectionPage } from '@/app/collections/[id]/route';
import { GET as makerPage } from '@/app/makers/[handle]/route';
import { publicCollection } from '@/lib/discover-collections';
import { publicMaker } from '@/lib/discover-makers';
import { GalleryError } from '@/lib/discover-gallery';
import { discoverPage } from '@/lib/discover-browse';

jest.mock('@/lib/discover-collections', () => ({ publicCollection: jest.fn(), withFaces: jest.fn(async (list) => list) }));
jest.mock('@/lib/discover-browse', () => ({ discoverPage: jest.fn(async () => ({ items: [], next: null })) }));
jest.mock('@/lib/discover-makers', () => ({ publicMaker: jest.fn() }));

const open = (kind: string, locale: string) => {
  const request = new Request('http://localhost/', { headers: { 'accept-language': locale } });
  return kind === 'collection'
    ? collectionPage(request, { params: Promise.resolve({ id: 'removed' }) })
    : makerPage(request, { params: Promise.resolve({ handle: 'renamed' }) });
};

describe.each(['collection', 'maker'])('unavailable %s links', (kind) => {
  const reader = () => (kind === 'collection' ? publicCollection : publicMaker) as jest.Mock;
  beforeEach(() => (discoverPage as jest.Mock).mockResolvedValue({ items: [], next: null }));
  it.each([
    ['en-US', 404, 'ltr', kind === 'collection' ? 'This collection isn’t available' : 'This maker page isn’t available', kind === 'collection' ? 'The link may be old, or its maker made it private.' : 'The link may be old, or nothing on it is public right now.', 'Explore Discover'],
    ['ar-KW', 404, 'rtl', kind === 'collection' ? 'هذه المجموعة غير متاحة' : 'صفحة الصانع هذه غير متاحة', kind === 'collection' ? 'قد يكون الرابط قديمًا، أو أن صاحبها جعلها خاصة.' : 'قد يكون الرابط قديمًا، أو لا يوجد فيها شيء عام الآن.', 'تصفّح «اكتشف»'],
    ['en-US', 503, 'ltr', 'Something went wrong on our side', 'The page didn’t load this time. Try again in a moment.', 'Try again'],
    ['ar-KW', 503, 'rtl', 'حدث خطأ من جهتنا', 'لم تُحمّل الصفحة هذه المرة. حاول مرة أخرى بعد قليل.', 'حاول مجددًا'],
  ] as const)('renders %s status %i with one way forward', async (locale, status, dir, title, why, button) => {
    reader().mockRejectedValueOnce(status === 404 ? new GalleryError('not_found', 404) : new Error('internal failure'));
    const response = await open(kind, locale);
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const html = await response.text();
    expect(html).toContain(`<html lang="${locale.slice(0, 2)}" dir="${dir}">`);
    expect(html).toContain(`<title>${title}</title>`);
    expect(html).toContain(`<h1>${title}</h1>`);
    expect(html).toContain(`<p>${why}</p>`);
    expect(html).toContain(`>${button}</a>`);
    expect(html.match(/class="button"/g)).toHaveLength(1);
    // Nothing on Discover to show: no empty heading either
    expect(html).not.toContain('<h2>');
    expect(html).not.toContain('internal failure');
  });

  it('shows what is on Discover now under a dead link, credited as everywhere else, and nothing under a failure', async () => {
    const card = { listingId: 'l', kind: 'artifact', subjectId: 'quiz', version: 3, listedAt: new Date(), shelfId: null, starred: false,
      title: 'Pixel <Quiz>', artifactKind: 'app', makerName: 'Sara', makerHandle: null, brickName: 'Midas' };
    (discoverPage as jest.Mock).mockResolvedValue({ items: [card, { ...card, subjectId: 'maze', title: 'Moon Maze', makerName: null }], next: null });
    reader().mockRejectedValueOnce(new GalleryError('not_found', 404));
    const html = await (await open(kind, 'en')).text();
    expect(discoverPage).toHaveBeenCalledWith({ shelf: 'new', limit: 3 }, null);
    expect(html).toContain('<h2>On Discover now</h2>');
    expect(html).toContain('href="/a/quiz/v/3"');
    expect(html).toContain('<bdi>Sara with Midas Brick</bdi>');
    expect(html).toContain('<bdi>Midas Brick</bdi>');
    expect(html).toContain('Pixel &lt;Quiz&gt;');
    expect(html).not.toContain('<Quiz>');
    reader().mockRejectedValueOnce(new Error('down'));
    expect(await (await open(kind, 'en')).text()).not.toContain('On Discover now');
  });
});

it('gives a pasted collection link its name, its maker and its covers', async () => {
  (publicCollection as jest.Mock).mockResolvedValueOnce({ title: 'Friday "Arcade"', intro: '', curated: false, ownerName: 'Omar',
    entries: [{ kind: 'artifact', artifactKind: 'app', subjectId: 'quiz', version: 1, title: 'Pixel Quiz', makerName: 'Sara', brickName: 'Midas' }] });
  const html = await (await open('collection', 'en')).text();
  expect(html).toContain('<meta property="og:site_name" content="Universe">');
  expect(html).toContain('<meta property="og:title" content="Friday &quot;Arcade&quot;">');
  expect(html).toContain('<meta property="og:description" content="Collection by Omar">');
  expect(html).toMatch(/<meta property="og:image" content="http[^"]+\/collections\/removed\/cover\.jpg\?v=[0-9a-f]{16}">/);
  expect(html).toContain('Sara with Midas Brick');
});


it('keeps a collection image address stable until its visible picture changes', async () => {
  async function image(card: string) {
    (publicCollection as jest.Mock).mockResolvedValueOnce({
      title: 'Garden', intro: '', curated: false, ownerName: 'Sara',
      entries: [{ kind: 'artifact', artifactKind: 'page', subjectId: 'menu', version: 1, title: 'Menu', pictures: { card, clip: null } }],
    });
    const html = await (await open('collection', 'en')).text();
    return html.match(/<meta property="og:image" content="([^"]+)">/)?.[1];
  }
  const first = await image('https://cdn.example.test/one.webp');
  expect(first).toBeDefined();
  expect(await image('https://cdn.example.test/one.webp')).toBe(first);
  expect(await image('https://cdn.example.test/two.webp')).not.toBe(first);
});
