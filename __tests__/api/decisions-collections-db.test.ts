import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { acceptCheckResult, listChecking, reconcileDiscover, setOnDiscover } from '@/lib/discover';
import { decisionEngine as engine, discoverGate } from '@/lib/decisions';
import { acceptCollection, pendingCollections, recheckCollections } from '@/lib/decisions/collections';
import { failSubject } from '@/lib/decisions/receipt';
import { createDiscoverGate } from '@/lib/decisions/subject-gate';
import type { Verdict } from '@/lib/decisions/types';

it('bounds every locking statement and stores decisions without the submitted work', () => {
  const sql = readFileSync('prisma/migrations/20261217130000_discover_decision_receipts/migration.sql', 'utf8').trim();
  expect(sql).toMatch(/^BEGIN;\s+SET LOCAL lock_timeout = '5s';/);
  expect(sql).toMatch(/COMMIT;$/);
  expect(sql.match(/lock_timeout/g)).toHaveLength(1);
  expect(sql).toContain('UNIQUE INDEX "decision_receipts_subject_ref_fingerprint_slot_key"');
  expect(Prisma.dmmf.datamodel.models.find(m => m.name === 'DecisionReceipt')?.fields.map(f => f.name))
    .toEqual(['jobId', 'slot', 'subjectRef', 'fingerprint', 'claim', 'verdict', 'applied']);
});

const database = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const withGallery = Prisma.dmmf.datamodel.models.some(m => m.name === 'DiscoverCollection');
const owner = randomUUID();
const slot = 'discover-check';
const route = randomUUID();
const items: string[] = [];
const sources: string[] = [];
const jobs: string[] = [];
const eligible: Verdict = { kind: 'eligible', reasonCode: 'clean', severity: null, shelf: null, retry: false };

async function page(title: string) {
  const { id } = await prisma.artifact.create({ data: {
    ownerId: owner, makerBotId: randomUUID(), makerName: 'Scout', title: 'Next draft', kind: 'page',
    openScope: 'link', publishedVersion: 1, publishedTitle: title, latestVersion: 2,
    versions: { create: [1, 2].map(number => ({ number, fileKey: randomUUID(), sizeBytes: 10 })) },
  } });
  sources.push(id);
  await setOnDiscover({ kind: 'artifact', id }, { on: true }, owner);
  const listing = await prisma.discoverListing.findFirstOrThrow({ where: { item: { artifactId: id } } });
  items.push(listing.itemId);
  return { id, listing };
}

async function gallery() {
  const id = randomUUID();
  const first = await page('Coral');
  const last = await page('Sand');
  await prisma.$executeRaw`INSERT INTO discover_collections (id, owner_id, title, intro, state)
    VALUES (${id}, ${owner}, 'Shore', 'Friday walk', 'checking')`;
  for (const [position, p] of [first, last].entries()) {
    const { id: listingId, epoch } = p.listing;
    expect(await acceptCheckResult({ listingId, epoch, outcome: { kind: 'pass' } })).toMatchObject({ accepted: true });
    await prisma.$executeRaw`INSERT INTO discover_collection_entries
      (collection_id, kind, subject_id, position, version, listing_id, epoch)
      VALUES (${id}, 'artifact', ${p.id}, ${position}, 1, ${listingId}, ${epoch})`;
  }
  const ref = 'c:' + id;
  const read = async () => (await prisma.$queryRaw<{state: string; revision: number}[]>`
    SELECT state, revision FROM discover_collections WHERE id = ${id}`)[0];
  const loaded = await discoverGate.load(ref, 'live');
  if (!loaded.ok) throw new Error('missing_fixture');
  const { fingerprint, text } = loaded.subject;
  const jobId = randomUUID();
  jobs.push(jobId);
  const message = { jobId, claim: 1, slot, subjectRef: ref, fingerprint, revisionId: route, verdict: eligible } as const;
  await prisma.decisionJob.create({ data: {
    id: jobId, dedupeKey: jobId, slot, mode: 'live', subjectRef: ref, fingerprint,
    status: 'running', revisionId: route, claim: 1, verdict: { ...eligible },
  } });
  return { id, first, ref, read, text, message };
}

database('Discover decision consumer with independently deployed collections', () => {
  beforeAll(async () => {
    await prisma.user.create({ data: { id: owner, name: 'Sara', email: owner + '@example.test', uuid: owner } });
    if (withGallery) {
      await prisma.decisionSlot.deleteMany({ where: { slot } });
      await prisma.decisionSlot.create({ data: { slot, liveRevisionId: route } });
    }
  });
  afterAll(async () => {
    if (withGallery) await prisma.decisionSlot.deleteMany({ where: { slot, liveRevisionId: route } });
    await prisma.decisionReceipt.deleteMany({ where: { jobId: { in: jobs } } });
    await prisma.decisionJob.deleteMany({ where: { id: { in: jobs } } });
    await prisma.user.deleteMany({ where: { id: owner } });
    await prisma.discoverGate.deleteMany({ where: { subjectId: { in: sources } } });
    await prisma.discoverEvent.deleteMany({ where: { itemId: { in: items } } });
    await prisma.$disconnect();
  });

  it('walks past already queued work with a strict keyset, including equal timestamps', async () => {
    const a = await page('Start');
    const b = await page('End');
    const ids = [a.listing.id, b.listing.id].sort();
    const stamp = new Date();
    await prisma.discoverListing.updateMany({ where: { id: { in: ids } }, data: { checkQueuedAt: stamp } });
    const next = await listChecking(1, stamp, { listingId: ids[0], queuedAt: stamp });
    expect(next.map(i => i.listingId)).toEqual([ids[1]]);
    const later = await listChecking(1, stamp, { listingId: ids[1], queuedAt: stamp });
    expect(later).toEqual([]);
  });

  it('never treats a missing collection or an alternate subject type as a public question', async () => {
    for (const ref of ['c:' + randomUUID(), 'library:' + randomUUID()]) {
      expect((await discoverGate.load(ref, 'live')).ok).toBe(false);
      expect((await discoverGate.recheck(ref, 'shadow')).eligible).toBe(false);
    }
    expect(await acceptCollection(prisma, randomUUID(), 1, 'public', false)).toBe(false);
    if (!withGallery) {
      expect(await pendingCollections(10)).toEqual([]);
      expect(await recheckCollections(10)).toBeUndefined();
    }
  });

  // O2 owns both the model and its implementation. Run the same suite on its composed head,
  // and automatically on CI once it lands, without copying its private/public access rules here.
  if (withGallery) {
    it('checks the complete ordered revision using O2, writes once, and can supersede the applied answer', async () => {
      const { id, text, read, message } = await gallery();
      expect(JSON.parse(text)).toEqual({
        title: 'Shore', intro: 'Friday walk', entries: [{ kind: 'artifact', title: 'Coral' }, { kind: 'artifact', title: 'Sand' }],
      });
      expect(await pendingCollections(100)).toContain(id);
      expect(await acceptCollection(prisma, id, 1, 'public', true)).toBe(false);
      expect(await pendingCollections(100, id)).not.toContain(id);
      expect(await pendingCollections(100, undefined, 'public')).not.toContain(id);
      await discoverGate.commit(message);
      await discoverGate.commit(message);
      expect(await read()).toEqual({ state: 'public', revision: 1 });
      expect(await pendingCollections(100, undefined, 'public')).toContain(id);
      expect(await pendingCollections(100)).not.toContain(id);
      expect(await acceptCollection(prisma, id, 1, 'needs_changes', false)).toBe(false);
      expect(await prisma.$transaction(tx => failSubject(tx, message.subjectRef, message.fingerprint))).toBe(false);
      const verdict: Verdict = { ...eligible, kind: 'not_listed', reasonCode: 'policy', severity: 'flag' };
      await prisma.decisionJob.update({ where: { id: message.jobId }, data: { verdict: { ...verdict }, claim: 2 } });
      await discoverGate.commit({ ...message, claim: 2, verdict });
      expect((await read()).state).toBe('needs_changes');
      await discoverGate.commit(message);
      expect((await read()).state).toBe('needs_changes');
    });

    it.each(['private', 'edit', 'd13'])('refuses %s between the object read and the handover', async (change) => {
      const { ref, first, id, message, read } = await gallery();
      const gate = createDiscoverGate(async (answer, store) => {
        if (change === 'd13') {
          await prisma.$transaction(async tx => {
            await tx.artifact.update({ where: { id: first.id }, data: { publishedVersion: 2 } });
            await reconcileDiscover(tx, { kind: 'artifact', id: first.id });
          });
        } else {
          await prisma.$executeRaw`UPDATE discover_collections SET state = ${change === 'private' ? 'private' : 'checking'},
            title = 'Changed', revision = revision + 1 WHERE id = ${id}`;
        }
        return engine.verifyHandOver(answer, store);
      });
      await expect(gate.commit(message)).rejects.toThrow('stale_subject');
      expect((await read()).state).not.toBe('public');
      expect((await discoverGate.recheck(ref, 'live')).fingerprint).not.toBe(message.fingerprint);
      expect(await prisma.decisionReceipt.count({ where: { jobId: message.jobId } })).toBe(0);
    });

    it('only requeues an unanswered collection, under a different revision and after its delay', async () => {
      const { id, ref, message, read } = await gallery();
      await prisma.$executeRaw`UPDATE discover_collections SET revision = 3 WHERE id = ${id}`;
      expect(await prisma.$transaction(tx => failSubject(tx, ref, message.fingerprint))).toBe(false);
      const now = await discoverGate.recheck(ref, 'live');
      // A different selection under the same revision number also cannot mark this answer unavailable.
      expect(await prisma.$transaction(tx => failSubject(tx, ref, '3.' + '0'.repeat(64)))).toBe(false);
      expect(await read()).toEqual({ state: 'checking', revision: 3 });
      expect(await prisma.$transaction(tx => failSubject(tx, ref, now.fingerprint))).toBe(true);
      await recheckCollections(100);
      expect(await read()).toEqual({ state: 'cant_verify', revision: 3 });
      await prisma.$executeRaw`UPDATE discover_collections SET updated_at = timezone('UTC', now()) - interval '1 day' WHERE id = ${id}`;
      await recheckCollections(100);
      expect(await read()).toEqual({ state: 'checking', revision: 4 });
      expect(await acceptCollection(prisma, id, 3, 'public', false)).toBe(false);
    });

    it('reaches a due collection behind ones that are still waiting, a page at a time', async () => {
      const waiting = await gallery();
      const due = await gallery();
      await prisma.$executeRaw`UPDATE discover_collections SET state = 'cant_verify', revision = 40, updated_at = timezone('UTC', now()) - interval '1 hour' WHERE id = ${waiting.id}`;
      await prisma.$executeRaw`UPDATE discover_collections SET state = 'cant_verify', revision = 1, updated_at = timezone('UTC', now()) - interval '1 minute' WHERE id = ${due.id}`;
      let next = await recheckCollections(1);
      for (let page = 0; next && page < 50; page += 1) next = await recheckCollections(1, undefined, next);
      expect(next).toBeUndefined();
      expect(await due.read()).toEqual({ state: 'checking', revision: 2 });
      expect(await waiting.read()).toEqual({ state: 'cant_verify', revision: 40 });
    });
  }
});
