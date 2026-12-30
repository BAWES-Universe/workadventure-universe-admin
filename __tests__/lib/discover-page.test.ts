import { GET as collectionPage } from '@/app/collections/[id]/route';
import { GET as makerPage } from '@/app/makers/[handle]/route';
import { publicCollection } from '@/lib/discover-collections';
import { publicMaker } from '@/lib/discover-makers';
import { GalleryError } from '@/lib/discover-gallery';

jest.mock('@/lib/discover-collections', () => ({ publicCollection: jest.fn() }));
jest.mock('@/lib/discover-makers', () => ({ publicMaker: jest.fn() }));

describe.each(['collection', 'maker'])('unavailable %s links', (kind) => {
  it.each([
    ['en-US', 404, 'ltr', 'This link is not available', ''],
    ['ar-KW', 404, 'rtl', 'هذا الرابط غير متاح', ''],
    ['en-US', 503, 'ltr', 'This could not be loaded', 'Try again in a moment.'],
    ['ar-KW', 503, 'rtl', 'تعذّر التحميل', 'حاول مرة أخرى بعد قليل.'],
  ] as const)('renders %s status %i', async (locale, status, dir, title, retry) => {
    const reader = kind === 'collection' ? publicCollection : publicMaker;
    (reader as jest.Mock).mockRejectedValueOnce(status === 404 ? new GalleryError('not_found', 404) : new Error('internal failure'));
    const request = new Request('http://localhost/', { headers: { 'accept-language': locale } });
    const response = kind === 'collection'
      ? await collectionPage(request, { params: Promise.resolve({ id: 'removed' }) })
      : await makerPage(request, { params: Promise.resolve({ handle: 'renamed' }) });
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const html = await response.text();
    expect(html).toContain(`<html lang="${locale.slice(0, 2)}" dir="${dir}">`);
    expect(html).toContain(`<title>${title}</title>`);
    expect(html).toContain(`<h1>${title}</h1>`);
    if (retry) expect(html).toContain(`<p>${retry}</p>`);
    else expect(html).not.toContain('<p>');
    expect(html).not.toContain('internal failure');
  });
});
