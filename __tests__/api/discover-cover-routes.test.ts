import { GET as artifactCover } from '@/app/a/[id]/cover.png/route';
import { GET as collectionCover } from '@/app/collections/[id]/cover.png/route';
import { openByLink } from '@/lib/artifact-service';
import { publicCollection } from '@/lib/discover-collections';
import { coverImage } from '@/lib/discover-cover-image';

jest.mock('@/lib/artifact-service', () => ({ openByLink: jest.fn() }));
jest.mock('@/lib/discover-collections', () => ({ publicCollection: jest.fn() }));
jest.mock('@/lib/public-artifact-page', () => ({ askedVersion: (raw?: string) => (raw === undefined ? 0 : /^[1-9]\d*$/.test(raw) ? Number(raw) : -1) }));
jest.mock('@/lib/discover-cover-image', () => ({
  coverImage: jest.fn(() => new Response('png', { headers: { 'Content-Type': 'image/png' } })),
  artifactCover: (id: string, view: unknown) => coverImage([{id,view}] as never,'test'),
}));

const at = (id: string, query = '') => [new Request(`http://localhost/x${query}`), { params: Promise.resolve({ id }) }] as const;

beforeEach(() => jest.clearAllMocks());

it('draws an artifact only from what its link shows now', async () => {
  (openByLink as jest.Mock).mockResolvedValue({ title: 'Pixel Quiz', kind: 'app', content: 'never drawn' });
  expect((await artifactCover(...at('quiz'))).status).toBe(200);
  expect(openByLink).toHaveBeenCalledWith('quiz');
  expect(coverImage).toHaveBeenCalledWith([{id:'quiz',view:expect.objectContaining({title:'Pixel Quiz'})}],'test');
  await artifactCover(...at('quiz', '?v=3'));
  expect(openByLink).toHaveBeenLastCalledWith('quiz', undefined, 3);
});

it('has no picture for a link that is gone, private or asked for in the wrong way', async () => {
  (openByLink as jest.Mock).mockRejectedValue(new Error('not found'));
  expect((await artifactCover(...at('gone'))).status).toBe(404);
  (openByLink as jest.Mock).mockClear();
  expect((await artifactCover(...at('quiz', '?v=abc'))).status).toBe(404);
  expect(openByLink).not.toHaveBeenCalled();
  (publicCollection as jest.Mock).mockRejectedValue(new Error('private'));
  expect((await collectionCover(...at('hidden'))).status).toBe(404);
  expect(coverImage).not.toHaveBeenCalled();
});

it('draws a public collection from its covers', async () => {
  (publicCollection as jest.Mock).mockResolvedValue({ entries: [{ title: 'Pixel Quiz', artifactKind: 'app', kind: 'artifact' }, { title: 'Racer', artifactKind: null, kind: 'brick_template' }] });
  expect((await collectionCover(...at('arcade'))).status).toBe(200);
  expect(coverImage).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({title:'Racer'})]),undefined);
  (publicCollection as jest.Mock).mockResolvedValue({ entries: [] });
  expect((await collectionCover(...at('empty'))).status).toBe(404);
});
