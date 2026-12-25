/**
 * The owner's actions write the daily publishing record (lib/daily-publishing/events.ts). Which of them earns a day is the
 * recorder's own rule, tested against a real database in daily-publishing-db.test.ts.
 */
import { publishSchema } from '@/lib/artifact-http';
import { publishArtifact, restoreVersion, setSharing, unpublishArtifact } from '@/lib/artifact-service';
import { addUser, db, fakeFiles } from '../helpers/artifacts-db';

jest.mock('@/lib/db', () => ({ prisma: jest.requireActual('../helpers/artifacts-db').fakePrisma }));

const ctx = () => ({ files: fakeFiles, now: new Date() });
const owner = () => ({ person: { signedIn: true, identifier: 'omar@example.com' }, inChat: false });
const recorded = () => db.publications.map(({ action, version, personal, dayEarned, destination }) => ({ action, version, personal, dayEarned, destination }));

beforeEach(() => {
  db.reset();
  addUser('omar');
  db.artifacts.push({
    id: 'page-1', ownerId: 'omar', makerBotId: 'bot-1', makerName: 'Scout', title: 'Report', kind: 'page', openScope: 'link', changeScope: 'owner',
    latestVersion: 1, chatKind: null, chatRef: null, expiresAt: null, publishedVersion: null, publishedTitle: null, publishedAt: null, followsLatest: false, copiedFromId: null,
    createdAt: new Date(), updatedAt: new Date(),
  });
  db.versions.push({ id: 'v1', artifactId: 'page-1', number: 1, title: 'Report', fileKey: 'artifacts/page-1/v1-a/index.html', sizeBytes: 2, media: [], summary: null, publishedAt: null, createdAt: new Date() });
  db.files.set('artifacts/page-1/v1-a/index.html', 'v1');
});

test('the first publish of a version earns; publishing it again records it and earns nothing', async () => {
  await publishArtifact('page-1', owner(), {}, ctx());
  await publishArtifact('page-1', owner(), {}, { files: fakeFiles, now: new Date(Date.now() + 1000) });
  expect(recorded()).toEqual([
    { action: 'publish', version: 1, personal: true, dayEarned: true, destination: 'link' },
    { action: 'publish', version: 1, personal: false, dayEarned: false, destination: 'link' },
  ]);
});

test('a publish counts on the day where the person is, and a zone nobody knows never stops it', async () => {
  const evening = new Date('2026-12-14T22:00:00Z'); // 01:00 on the 15th in Kuwait
  expect(publishSchema.safeParse({ viewer: owner(), timeZone: 'Asia/Kuwait' }).success).toBe(true);
  await publishArtifact('page-1', owner(), { timeZone: 'Asia/Kuwait' }, { files: fakeFiles, now: evening });
  await publishArtifact('page-1', owner(), { timeZone: 'Not/AZone' }, { files: fakeFiles, now: new Date(evening.getTime() + 1000) });
  // The fake database remembers no zone, so the second falls back to UTC
  expect(db.publications.map((row) => row.localDate)).toEqual(['2026-12-15', '2026-12-14']);
});

test('restoring a published version and publishing it again is not new work', async () => {
  await publishArtifact('page-1', owner(), {}, ctx());
  db.artifacts[0].latestVersion = 2;
  db.versions.push({ id: 'v2', artifactId: 'page-1', number: 2, title: 'Report', fileKey: 'artifacts/page-1/v1-a/index.html', sizeBytes: 2, media: [], summary: 'A change', publishedAt: null, createdAt: new Date() });
  await restoreVersion('page-1', 1, owner(), ctx());
  await publishArtifact('page-1', owner(), {}, { files: fakeFiles, now: new Date(Date.now() + 1000) });
  expect(recorded().slice(1)).toEqual([
    { action: 'restore', version: 3, personal: false, dayEarned: false, destination: 'link' },
    { action: 'publish', version: 3, personal: false, dayEarned: false, destination: 'link' },
  ]);
});

test('unpublish and taking the link away are recorded; widening who can open it is not', async () => {
  await publishArtifact('page-1', owner(), {}, ctx());
  await setSharing('page-1', owner(), { openScope: 'public' }, ctx());
  await unpublishArtifact('page-1', owner(), ctx());
  await setSharing('page-1', owner(), { openScope: 'chat' }, ctx());
  await setSharing('page-1', owner(), { openScope: 'link' }, ctx());
  expect(recorded().map((row) => row.action)).toEqual(['publish', 'unpublish', 'share']);
});

test('a publish that does not land records nothing', async () => {
  db.nextSteps.push('undone');
  await expect(publishArtifact('page-1', owner(), {}, ctx())).rejects.toThrow();
  expect(db.publications).toHaveLength(0);
});
