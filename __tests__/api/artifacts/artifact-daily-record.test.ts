import { publishArtifact, resetPruneClock, restoreVersion, setSharing, makeArtifact, changeArtifact, unpublishArtifact, copyArtifact, deleteArtifact } from '@/lib/artifact-service';
import { addBot, addUser, db, fakeFiles, legacyLink } from '../../helpers/artifacts-db';

jest.mock('@/lib/db', () => ({ prisma: jest.requireActual('../../helpers/artifacts-db').fakePrisma }));
jest.mock('@/lib/artifact-storage', () => ({ artifactFiles: jest.requireActual('../../helpers/artifacts-db').fakeFiles }));
jest.mock('@/lib/bot-access', () => ({ checkBotAccess: jest.fn(async () => ({ allowed: true })) }));
jest.mock('@/lib/bot-privacy', () => ({ loadBotPrivacy: jest.fn(async () => ({ hidden: false })) }));

/** What an owner does with their page is written to the daily record in the same step (lib/daily-publishing). */

const viewer = { person: { signedIn: true, identifier: 'uuid-owner', name: 'owner' }, inChat: true, chat: { kind: 'nearby' as const, ref: 'bubble-1' } };

describe('the daily record of publishing', () => {
  beforeEach(() => {
    db.reset();
    resetPruneClock();
    addUser('owner');
    addBot('bot1');
  });

  const receipts = () => db.publications.map(({ action, version, destination, personal, dayEarned }) => ({ action, version, destination, personal, dayEarned }));

  async function shared(openScope = 'link') {
    const made = await makeArtifact({ botId: 'bot1', kind: 'page', title: 'Garden', content: '<p>one</p>', person: viewer.person, chat: viewer.chat }, at('2026-12-20T08:00:00Z'));
    const id = made.artifact.id;
    await setSharing(id, viewer, { openScope });
    return id;
  }
  const at = (moment: string) => ({ files: fakeFiles, now: new Date(moment) });

  it('records a publish once, however often it is asked for, on the day in the sent zone', async () => {
    const id = await shared();
    await publishArtifact(id, viewer, { timeZone: 'Asia/Kuwait' }, at('2026-12-20T22:00:00Z'));
    await publishArtifact(id, viewer, { timeZone: 'Asia/Kuwait' }, at('2026-12-20T22:05:00Z'));
    expect(receipts()).toEqual([{ action: 'publish', version: 1, destination: 'link', personal: true, dayEarned: true }]);
    expect(db.publications[0]).toMatchObject({ localDate: '2026-12-21', timeZone: 'Asia/Kuwait', trigger: 'person' });
  });

  it('counts the day a publish succeeded, not the day its request began', async () => {
    const id = await shared();
    const begun = at('2026-12-20T23:59:59Z');
    await publishArtifact(id, viewer, {}, { ...begun, clock: () => new Date('2026-12-21T00:00:04Z') });
    expect(db.publications[0]).toMatchObject({ localDate: '2026-12-21', succeededAt: new Date('2026-12-21T00:00:04Z') });
  });

  it('publishes without a record of the zone when the zone cannot be used', async () => {
    const id = await shared();
    await publishArtifact(id, viewer, { timeZone: 'Nowhere/Place' }, at('2026-12-20T22:00:00Z'));
    expect(db.publications[0]).toMatchObject({ timeZone: 'UTC', localDate: '2026-12-20' });
  });

  it('records an unpublish, and earns nothing for publishing the same version again, restored or not', async () => {
    const id = await shared('public');
    db.pins.push({ userId: 'owner', artifactId: id, version: 1 });
    await publishArtifact(id, viewer, {}, at('2026-12-20T09:00:00Z'));
    await unpublishArtifact(id, viewer, at('2026-12-21T09:00:00Z'));
    expect(db.pins).toEqual([]);
    await changeArtifact({ artifactId: id, botId: 'bot1', content: '<p>two</p>', person: viewer.person, chat: viewer.chat } as never, at('2026-12-21T10:00:00Z'));
    await restoreVersion(id, 1, viewer, at('2026-12-22T09:00:00Z'));
    await publishArtifact(id, viewer, { version: 3 }, at('2026-12-22T10:00:00Z'));
    expect(receipts()).toEqual([
      { action: 'publish', version: 1, destination: 'discover', personal: true, dayEarned: true },
      { action: 'unpublish', version: 1, destination: 'discover', personal: false, dayEarned: false },
      { action: 'restore', version: 3, destination: 'discover', personal: false, dayEarned: false },
      { action: 'publish', version: 3, destination: 'discover', personal: false, dayEarned: false },
    ]);
  });

  it('records taking a page off its link, and removes its pin', async () => {
    const id = await shared();
    await publishArtifact(id, viewer, {}, at('2026-12-20T09:00:00Z'));
    db.pins.push({ userId: 'owner', artifactId: id, version: 1 });
    await setSharing(id, viewer, { openScope: 'chat' }, at('2026-12-20T10:00:00Z'));
    expect(receipts().at(-1)).toMatchObject({ action: 'share', version: 1, destination: 'link' });
    expect(db.pins).toEqual([]);
  });

  const change = (id: string, content: string, moment: string, summary?: string) =>
    changeArtifact({ artifactId: id, botId: 'bot1', content, summary, person: viewer.person, chat: viewer.chat } as never, at(moment));
  const earned = () => db.publications.filter((row) => row.dayEarned).map((row) => row.version);

  // An older link showed every version: however that mode ends, none of them is new work afterwards
  it.each([
    ['unpublishing', async (id: string) => void (await unpublishArtifact(id, viewer, at('2026-12-20T10:00:00Z')))],
    ['making it Public', async (id: string) => void (await setSharing(id, viewer, { openScope: 'public' }, at('2026-12-20T10:00:00Z')))],
    ['publishing', async (id: string) => void (await publishArtifact(id, viewer, { version: 2 }, at('2026-12-20T10:00:00Z')))],
  ])('earns nothing for a version an older link had shown, after %s', async (_name, end) => {
    const id = await shared();
    await change(id, '<p>two</p>', '2026-12-20T08:30:00Z');
    legacyLink(id);
    await end(id);
    await publishArtifact(id, viewer, { version: 1 }, at('2026-12-21T09:00:00Z'));
    await publishArtifact(id, viewer, { version: 2 }, at('2026-12-22T09:00:00Z'));
    expect(earned()).toEqual([]);
  });

  it('earns nothing for publishing an unchanged copy of one’s own public page, and a day for a changed one', async () => {
    const id = await shared();
    await publishArtifact(id, viewer, {}, at('2026-12-20T09:00:00Z'));
    const copy = (await copyArtifact(id, viewer, 1, at('2026-12-21T08:00:00Z'))).artifact.id;
    await setSharing(copy, viewer, { openScope: 'link' }, at('2026-12-21T08:30:00Z'));
    await publishArtifact(copy, viewer, {}, at('2026-12-21T09:00:00Z'));
    expect(earned()).toEqual([1]);
    await change(copy, '<p>new work</p>', '2026-12-22T08:00:00Z');
    await publishArtifact(copy, viewer, { version: 2 }, at('2026-12-22T09:00:00Z'));
    expect(earned()).toEqual([1, 2]);
  });

  it('takes a restored copy and its source as one work, whichever is published first and whatever a summary says', async () => {
    const id = await shared();
    await change(id, '<p>two</p>', '2026-12-20T08:30:00Z');
    await restoreVersion(id, 1, viewer, at('2026-12-20T08:45:00Z'));
    await publishArtifact(id, viewer, { version: 3 }, at('2026-12-20T09:00:00Z'));
    await publishArtifact(id, viewer, { version: 1 }, at('2026-12-21T09:00:00Z'));
    // A summary that only reads like a restore is new work
    await change(id, '<p>three</p>', '2026-12-22T08:00:00Z', 'Restored version 1');
    await publishArtifact(id, viewer, { version: 4 }, at('2026-12-22T09:00:00Z'));
    expect(earned()).toEqual([3, 4]);
  });

  it('records a published page put back on its link, and a public page deleted, leaving no pin', async () => {
    const id = await shared();
    await publishArtifact(id, viewer, {}, at('2026-12-20T09:00:00Z'));
    await setSharing(id, viewer, { openScope: 'chat' }, at('2026-12-20T10:00:00Z'));
    await setSharing(id, viewer, { openScope: 'public' }, at('2026-12-20T11:00:00Z'));
    expect(receipts().at(-1)).toMatchObject({ action: 'relist', version: 1, destination: 'discover' });
    db.pins.push({ userId: 'owner', artifactId: id, version: 1 });
    await deleteArtifact(id, viewer, at('2026-12-20T12:00:00Z'));
    expect(receipts().at(-1)).toMatchObject({ action: 'unpublish', version: 1 });
    expect(db.pins).toEqual([]);
  });

  it('keeps neither the publish nor its record when the step does not land', async () => {
    const id = await shared();
    db.nextSteps.push('down');
    await expect(publishArtifact(id, viewer, {}, at('2026-12-20T09:00:00Z'))).rejects.toThrow();
    expect(db.publications).toEqual([]);
    expect(db.artifacts[0].publishedVersion).toBeNull();
  });
});
