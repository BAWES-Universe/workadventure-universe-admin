const mockFind = jest.fn();
const mockVersion = jest.fn();
jest.mock('@/lib/db', () => ({ prisma: { artifact: { findUnique: (...args: unknown[]) => mockFind(...args) }, artifactVersion: { findUnique: (...args: unknown[]) => mockVersion(...args) } } }));
jest.mock('@/lib/app-direct/catalog', () => jest.requireActual('../helpers/example-gateway').catalogWithExample());

import { isOpenByLink } from '@/lib/app-direct/pay';

/** The public page's checkout is only for a page a visitor can see (game #2115). */
describe('isOpenByLink', () => {
  const row = (over: object) => mockFind.mockResolvedValue({ openScope: 'link', publishedVersion: null, expiresAt: null, ...over });
  // The published version's row is there unless a test says it is gone
  beforeEach(() => mockVersion.mockResolvedValue({ id: 'v' }));

  it('is yes for a link once a version is published, or for an older link whose page shows every change', async () => {
    row({ publishedVersion: 2 });
    await expect(isOpenByLink('a')).resolves.toBe(true);
    row({ followsLatest: true });
    await expect(isOpenByLink('a')).resolves.toBe(true);
  });

  it('is no for a link that was never published or was unpublished, so nobody pays on a page the visitor cannot see (Publish round 2)', async () => {
    row({});
    await expect(isOpenByLink('a')).resolves.toBe(false);
    row({ followsLatest: false, publishedVersion: null });
    await expect(isOpenByLink('a')).resolves.toBe(false);
  });

  it('is yes for Public only once a version is published, so nobody pays on a page they cannot see', async () => {
    row({ openScope: 'public' });
    await expect(isOpenByLink('a')).resolves.toBe(false);
    row({ openScope: 'public', publishedVersion: 1 });
    await expect(isOpenByLink('a')).resolves.toBe(true);
  });

  it('is no when the published version is gone, for a link and for Public, so nobody pays for a page the visitor is told is not there', async () => {
    mockVersion.mockResolvedValue(null);
    row({ publishedVersion: 2 });
    await expect(isOpenByLink('a')).resolves.toBe(false);
    row({ openScope: 'public', publishedVersion: 2 });
    await expect(isOpenByLink('a')).resolves.toBe(false);
    expect(mockVersion).toHaveBeenLastCalledWith({ where: { artifactId_number: { artifactId: 'a', number: 2 } }, select: { id: true } });
    // An older link that shows every change has no published version to lose
    row({ followsLatest: true });
    await expect(isOpenByLink('a')).resolves.toBe(true);
  });

  it('is no for a page only for its chat or private, one that ran out, or one that is not there', async () => {
    row({ openScope: 'chat', publishedVersion: 1 });
    await expect(isOpenByLink('a')).resolves.toBe(false);
    row({ openScope: 'me' });
    await expect(isOpenByLink('a')).resolves.toBe(false);
    row({ expiresAt: new Date(Date.now() - 1000) });
    await expect(isOpenByLink('a')).resolves.toBe(false);
    mockFind.mockResolvedValue(null);
    await expect(isOpenByLink('a')).resolves.toBe(false);
  });
});
