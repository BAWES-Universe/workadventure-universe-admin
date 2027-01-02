// ROLES_DB_TEST=yes against a migrated throwaway PostgreSQL database. Every identity and item is invented.
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/bricks/discover/notices/route';
import { prisma } from '@/lib/db';
import { acceptCheckResult, setOnDiscover } from '@/lib/discover';
import { claimDiscoverNotice, discoverNoticeDone, NOTICE_LEASE_MS } from '@/lib/discover-notices';
import { askForReview } from '@/lib/discover-cases';
import { createBrick } from '@/lib/brick-create';

const db = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const id = randomUUID().slice(0, 8);
const address = `@sara-${id}:example.test`;
let sara: string;
let botId: string;
const items: string[] = [];
const artifacts: string[] = [];

type Outcome = Parameters<typeof acceptCheckResult>[0]['outcome'];

async function page(outcome: Outcome, over: { chatKind?: string; chatRef?: string; makerBotId?: string } = {}) {
  const { id: artifactId } = await prisma.artifact.create({
    data: {
      ownerId: sara, makerBotId: over.makerBotId ?? botId, makerName: 'Scout', title: 'Sky Harbor', kind: 'page', openScope: 'link',
      chatKind: over.chatKind ?? 'dm', chatRef: over.chatRef ?? '!private:example.test',
      latestVersion: 1, publishedVersion: 1, publishedTitle: 'Sky Harbor',
      versions: { create: { number: 1, fileKey: randomUUID(), sizeBytes: 10 } },
    },
  });
  artifacts.push(artifactId);
  const ref = { kind: 'artifact' as const, id: artifactId };
  const itemId = (await setOnDiscover(ref, { on: true }, sara)).itemId!;
  items.push(itemId);
  const listing = await prisma.discoverListing.findFirstOrThrow({ where: { itemId } });
  expect((await acceptCheckResult({ listingId: listing.id, epoch: listing.epoch, outcome })).accepted).toBe(true);
  return { artifactId, itemId, listingId: listing.id, ref };
}
const secret: Outcome = { kind: 'cant_verify', reason: 'secret_found' };
const scam: Outcome = { kind: 'needs_changes', reason: 'policy_scam' };

/** Everything waiting, claimed one at a time (other suites may leave their own). */
async function mine(now?: Date) {
  const found = [];
  for (;;) {
    const notice = await claimDiscoverNotice(now);
    if (!notice) return found;
    if (notice.address === address) found.push(notice);
  }
}

db('the Brick message about a page a check said no to', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = process.env.BOT_SERVICE_TOKEN || 'notice-service-token';
    const uuid = 'sara' + id;
    sara = (await prisma.user.create({ data: { uuid, name: 'Sara', email: uuid + '@example.test', matrixChatId: address } })).id;
    botId = (await createBrick({ ownerId: sara, name: 'Scout' })).id;
  });
  afterAll(async () => {
    await prisma.discoverEvent.deleteMany({ where: { itemId: { in: items } } });
    await prisma.discoverCase.deleteMany({ where: { itemId: { in: items } } });
    await prisma.artifact.deleteMany({ where: { id: { in: artifacts } } });
    await prisma.discoverGate.deleteMany({ where: { subjectId: { in: artifacts } } });
    await prisma.user.deleteMany({ where: { id: sara } });
    await prisma.$disconnect();
  });

  it('offers one message for a rule broken or a key found, naming the chat it was made in', async () => {
    const first = await page(secret);
    const second = await page(scam, { chatKind: 'nearby', chatRef: 'nearby-place' });
    const found = await mine();
    expect(found).toHaveLength(2);
    expect(found[0]).toMatchObject({ botId, address, room: '!private:example.test', artifactId: first.artifactId, version: 1, reason: 'secret_found', title: 'Sky Harbor' });
    expect(found[1]).toMatchObject({ artifactId: second.artifactId, reason: 'policy_scam' });
    // Made in a nearby chat: no room is named, so it can only go to their private chat with the Brick
    expect(found[1].room).toBeUndefined();
    // Claimed: not offered again until the claim runs out, and never once done
    expect(await mine()).toEqual([]);
    await discoverNoticeDone(found[0].key);
    expect((await mine(new Date(Date.now() + NOTICE_LEASE_MS + 1000))).map((notice) => notice.artifactId)).toEqual([second.artifactId]);
    await discoverNoticeDone(found[1].key);
    // Off and on again is the same version: nothing more is said
    await setOnDiscover(first.ref, { on: false }, sara);
    await setOnDiscover(first.ref, { on: true }, sara);
    expect(await mine(new Date(Date.now() + 10 * NOTICE_LEASE_MS))).toEqual([]);
  });

  it('says nothing when the page is listed, could not be checked, or is no longer on Discover', async () => {
    await page({ kind: 'pass' });
    await page({ kind: 'cant_verify', reason: 'check_unavailable' });
    const off = await page(scam);
    await setOnDiscover(off.ref, { on: false }, sara);
    const unpublished = await page(scam);
    await prisma.artifact.update({ where: { id: unpublished.artifactId }, data: { publishedVersion: null } });
    await page(scam, { makerBotId: 'gone-' + id });
    expect(await mine()).toEqual([]);
  });

  it('says nothing once the maker has asked a person to look', async () => {
    const asked = await page(scam);
    await askForReview(asked.itemId, sara);
    expect(await mine(new Date(Date.now() + 100 * NOTICE_LEASE_MS))).toEqual([]);
    // One asked before the finding was part of what the case stores counts too
    const { number, heldRev } = await prisma.discoverCase.findFirstOrThrow({ where: { itemId: asked.itemId } });
    await prisma.discoverCase.update({ where: { number }, data: { heldRev: heldRev!.split(':', 3).join(':') } });
    expect(await mine(new Date(Date.now() + 200 * NOTICE_LEASE_MS))).toEqual([]);
  });

  it('says nothing about a title or a publication that has moved on before Discover caught up', async () => {
    const renamed = await page(scam);
    // As an older Orbit does it: the artifact changes and nothing tells Discover
    await prisma.artifact.update({ where: { id: renamed.artifactId }, data: { publishedTitle: 'Harbor Two' } });
    const ended = await page(scam);
    await prisma.discoverListing.update({ where: { id: ended.listingId }, data: { gateGen: { increment: 1 } } });
    expect(await mine(new Date(Date.now() + 300 * NOTICE_LEASE_MS))).toEqual([]);
  });

  it('is quiet about a finding a person kept off, and not about another finding on the same page', async () => {
    const kept = await page(scam);
    const { versionNumber } = await prisma.discoverListing.findUniqueOrThrow({ where: { id: kept.listingId } });
    await prisma.discoverEvent.create({ data: { itemId: kept.itemId, listingId: kept.listingId, kind: 'review', data: { version: versionNumber, reason: 'policy_scam' } } });
    const later = new Date(Date.now() + 400 * NOTICE_LEASE_MS);
    expect(await mine(later)).toEqual([]);
    await prisma.discoverListing.update({ where: { id: kept.listingId }, data: { reasonCode: 'policy_hate', heldReason: 'policy_hate' } });
    expect((await mine(later)).map((notice) => [notice.artifactId, notice.reason])).toEqual([[kept.artifactId, 'policy_hate']]);
  });

  it('offers a new one before one that was offered and could not be said', async () => {
    const stuck = await page(scam);
    expect((await mine()).map((notice) => notice.artifactId)).toEqual([stuck.artifactId]);
    const later = new Date(Date.now() + NOTICE_LEASE_MS + 1000);
    const fresh = await page(secret);
    // Both are waiting by now; the newer one, never offered, goes first
    const first = [];
    for (let notice = await claimDiscoverNotice(later); notice; notice = await claimDiscoverNotice(later)) {
      if (notice.address !== address) continue;
      first.push(notice.artifactId);
      await discoverNoticeDone(notice.key);
    }
    expect(first).toEqual([fresh.artifactId, stuck.artifactId]);
  });

  it('is for the bot server only', async () => {
    const call = (body: object, token?: string) =>
      POST(new NextRequest('https://orbit.example.test/api/bricks/discover/notices', { method: 'POST', headers: token ? { authorization: 'Bearer ' + token } : {}, body: JSON.stringify(body) }));
    expect((await call({ action: 'claim' })).status).toBe(401);
  });
});
