/** @jest-environment node */
const mockTake = jest.fn();
const mockDetail = jest.fn();
const mockVersion = jest.fn();
jest.mock('@/lib/db', () => ({ prisma: { brickTemplateVersion: { findUniqueOrThrow: (...args: unknown[]) => mockVersion(...args) } } }));
jest.mock('@/lib/artifact-service', () => ({ openByLink: jest.fn() }));
jest.mock('@/lib/artifact-storage', () => ({ artifactFiles: {} }));
jest.mock('@/lib/discover-browse', () => ({ discoverDetail: (...args: unknown[]) => mockDetail(...args) }));
jest.mock('@/lib/artifact-picture', () => ({
  bytesOf: jest.fn(),
  encoded: async (bytes: Uint8Array) => bytes,
  escapeHtml: (text: string) => text,
  houseFonts: () => '',
  selected: jest.fn(),
  shelfPicture: jest.fn(),
  serviceAddress: () => 'http://pictures',
  takePicture: (...args: unknown[]) => mockTake(...args),
}));
import { coverImage, templatePicture } from '@/lib/discover-cover-image';

const words = (firstThing: string) => mockVersion.mockResolvedValue({ characterTextureId: null, firstThing });
beforeEach(() => {
  jest.clearAllMocks();
  mockDetail.mockResolvedValue({ item: { version: 1 } });
  mockTake.mockImplementation(async () => new Uint8Array([1, 2]));
});

it('draws a template once for all its visitors, and again for other words or another size', async () => {
  words('Plan my week');
  const answers = await Promise.all([1, 2, 3].map(() => templatePicture('a', 1, true)));
  answers.push(await templatePicture('a', 1, true));
  expect(answers).toEqual(Array(4).fill(new Uint8Array([1, 2])));
  expect(mockTake).toHaveBeenCalledTimes(1);
  await templatePicture('a', 1, false);
  expect(mockTake).toHaveBeenCalledTimes(2);
  words('Plan my month');
  await templatePicture('a', 1, true);
  expect(mockTake).toHaveBeenCalledTimes(3);
});

it('gives no kept cover once the template is not public, or moved on to another version', async () => {
  words('Water the plants');
  await templatePicture('a', 1, true);
  mockDetail.mockRejectedValue(new Error('gone'));
  await expect(templatePicture('a', 1, true)).rejects.toThrow('gone');
  mockDetail.mockResolvedValue({ item: { version: 2 } });
  await expect(templatePicture('a', 1, true)).rejects.toThrow('Unavailable');
});

it('draws again after the picture service failed', async () => {
  words('Read to me');
  mockTake.mockRejectedValueOnce(new Error('busy'));
  await expect(templatePicture('a', 1, true)).rejects.toThrow('busy');
  await expect(templatePicture('a', 1, true)).resolves.toEqual(new Uint8Array([1, 2]));
});

it("keeps a collection's cover too", async () => {
  words('Tell me a joke');
  const entries = [{ subjectId: 'a', kind: 'brick_template', version: 1, title: 'Joker' }];
  await coverImage(entries, 'Fun');
  expect(mockTake).toHaveBeenCalledTimes(2);
  await coverImage(entries, 'Fun');
  expect(mockTake).toHaveBeenCalledTimes(2);
});

it('lets go of the cover nobody asked for longest', async () => {
  words('First');
  await templatePicture('a', 1, true);
  for (let i = 0; i < 199; i++) {
    words(`Words ${i}`);
    await templatePicture('a', 1, true);
  }
  words('First');
  await templatePicture('a', 1, true);
  expect(mockTake).toHaveBeenCalledTimes(200);
  words('One more');
  await templatePicture('a', 1, true);
  words('First');
  await templatePicture('a', 1, true);
  expect(mockTake).toHaveBeenCalledTimes(201);
  words('Words 0');
  await templatePicture('a', 1, true);
  expect(mockTake).toHaveBeenCalledTimes(202);
});
