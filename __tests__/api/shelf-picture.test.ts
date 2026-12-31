/** @jest-environment node */
const mockVersion = jest.fn();
const mockBytes = jest.fn(async (_files: unknown, name: string) => Buffer.from(name));
jest.mock('@/lib/db', () => ({ prisma: { artifactVersion: { findUnique: () => mockVersion() } } }));
jest.mock('@/lib/artifact-service', () => ({ openByLink: jest.fn() }));
jest.mock('@/lib/artifact-storage', () => ({ artifactFiles: { urlFor: (key: string) => `https://files.test/${key}` } }));
jest.mock('@/lib/discover-browse', () => ({ discoverDetail: jest.fn() }));
jest.mock('@/lib/artifact-picture', () => ({
  ...jest.requireActual('@/lib/artifact-picture'),
  bytesOf: (files: unknown, key: string) => mockBytes(files, key),
}));
import { previewKey, shelfPicture } from '@/lib/artifact-picture';
import { publicPicture } from '@/lib/discover-cover-image';
import { listedMedia } from '@/lib/listing-previews';

const key = (slot: string) => previewKey('artifacts/quiz/v1/index.html', slot);
const pictures = Object.fromEntries(['card', 'link', 'owncard', 'ownlink', 'moment1card', 'moment2card'].map((slot) => [slot, key(slot)]));
const listed = (pick: string, more = {}) =>
  listedMedia({ kind: 'artifact', subjectId: 'quiz', version: 1, mediaKeys: pictures, pick, ...more }).pictures?.card;

it("never puts a picture the owner sent in on Discover, and keeps every choice of the page's own", () => {
  expect(listed('own')).toBe(`https://files.test/${key('card')}`);
  expect(listed('own', { blankTitle: true })).toBe(`https://files.test/${key('moment2card')}`);
  expect(listed('own', { mediaKeys: { owncard: key('owncard') } })).toBeUndefined();
  expect(listed('auto')).toBe(`https://files.test/${key('card')}`);
  expect(listed('moment1')).toBe(`https://files.test/${key('moment1card')}`);
});

it("keeps it on the page's own link, and off a shared collection's cover", async () => {
  mockVersion.mockResolvedValue({ pictures, choice: 'own' });
  const seen = async (pick?: typeof shelfPicture) => String(await publicPicture('quiz', 1, pick ? 'card' : 'link', 0, pick));
  expect(await seen()).toBe(key('ownlink'));
  expect(await seen(shelfPicture)).toBe(key('card'));
});
