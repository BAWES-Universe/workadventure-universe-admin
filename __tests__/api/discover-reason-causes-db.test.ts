/**
 * The migration that asks again about versions refused before the cause was recorded (20261231102000): only the check's own doubt moves.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { prisma } from '@/lib/db';
import { NEEDS_CHANGES_REASONS } from '@/lib/discover-reasons';

const enabled = process.env.ROLES_DB_TEST === 'yes';
(enabled ? describe : describe.skip)('asking again about versions refused with no stored cause', () => {
  const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261231102000_discover_reason_causes/migration.sql'), 'utf8');
  const update = sql.slice(sql.indexOf('UPDATE "discover_listings"'));

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function listing(state: string, reasonCode: string, answers: string[] = []) {
    const user = await prisma.user.create({ data: { uuid: crypto.randomUUID(), email: `${crypto.randomUUID()}@example.invalid` } });
    const artifact = await prisma.artifact.create({ data: { ownerId: user.id, makerBotId: 'bot', makerName: 'Sara', kind: 'page', title: 'Coral' } });
    const item = await prisma.discoverItem.create({ data: { artifactId: artifact.id, onDiscover: true } });
    const row = await prisma.discoverListing.create({ data: {
      itemId: item.id, versionNumber: 1, epoch: 2, state, reasonCode, shownTitle: 'Coral', heldReason: state === 'needs_changes' ? reasonCode : null,
    } });
    for (const [index, reason] of answers.entries()) {
      await prisma.decisionReceipt.create({ data: {
        jobId: crypto.randomUUID(), slot: index ? 'picture-check' : 'discover-check', subjectRef: 'l:' + row.id, fingerprint: '2.abc', claim: 1, applied: true,
        verdict: { kind: 'not_listed', reasonCode: reason },
      } });
    }
    return { id: row.id, itemId: item.id };
  }
  const read = (id: string) => prisma.discoverListing.findUniqueOrThrow({ where: { id }, select: { state: true, reasonCode: true, heldReason: true } });
  const asked = { state: 'cant_verify', reasonCode: 'check_unavailable', heldReason: null };

  it('moves a doubt told as a broken rule, and a "cannot check" with no cause, to the retried state', async () => {
    const doubt = await listing('needs_changes', 'policy', ['doubt']);
    const uncovered = await listing('cant_verify', 'coverage_missing');
    const finding = await listing('needs_changes', 'policy', ['policy_flag']);
    const both = await listing('needs_changes', 'policy', ['doubt', 'policy_flag']);
    const held = await listing('needs_changes', 'policy', ['doubt']);
    await prisma.discoverEvent.create({ data: { itemId: held.itemId, listingId: held.id, kind: 'hold' } });
    const tooLarge = await listing('cant_verify', 'too_large');

    await prisma.$executeRawUnsafe(update);

    expect(await read(doubt.id)).toEqual(asked);
    expect(await read(uncovered.id)).toEqual(asked);
    for (const kept of [finding, both, held]) expect(await read(kept.id)).toEqual({ state: 'needs_changes', reasonCode: 'policy', heldReason: 'policy' });
    expect(await read(tooLarge.id)).toEqual({ state: 'cant_verify', reasonCode: 'too_large', heldReason: null });
  });

  it('can store every reason a version may be refused or held for, wherever one is kept', async () => {
    for (const reason of NEEDS_CHANGES_REASONS) {
      const refused = await listing('needs_changes', reason);
      expect(await read(refused.id)).toEqual({ state: 'needs_changes', reasonCode: reason, heldReason: reason });
      await prisma.discoverItem.update({ where: { id: refused.itemId }, data: { universeHold: reason } });
      await prisma.discoverHold.create({ data: { kind: 'content', key: crypto.randomUUID(), sourceId: refused.itemId, reason } });
    }
  });
});
