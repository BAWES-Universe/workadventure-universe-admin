// The actual service route, report_key constraint, meter and goalsRoom SQL. Only the calls
// to a model are stand-ins. PGlite runs outside Jest because it needs dynamic imports.
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { connect, startTestDatabase } from './credit-books-db';

async function main() {
  const db = await startTestDatabase();
  try {
    const { prisma, close } = await connect(db);
    try {
      Object.assign(globalThis, { prisma });
      process.env.DATABASE_URL = db.url;
      process.env.BOT_SERVICE_TOKEN = 'made-up-test-service';
      const { POST } = await import('@/app/api/bots/ai-usage/route');
      const { goalsRoom } = await import('@/lib/brick-items');
      const { runCallEventId } = await import('@/lib/meter');
      const ownerId = 'owner';
      const toId = 'helper';
      const own = { provider: 'mine', account: ownerId, source: 'own-key', model: 'demo' };
      const fallback = { provider: 'shared', account: 'universe', source: 'universe-ai', model: 'demo' };
      const now = new Date('2026-12-10T10:00:00Z');
      const later = new Date('2026-12-10T10:01:00Z');
      await prisma.user.createMany({ data: [{ id: ownerId, uuid: 'owner-uuid' }, { id: 'other', uuid: 'other-uuid' }] });
      await prisma.bot.create({ data: { id: toId, ownerId, name: 'Build', aiProviderRef: own.provider } });
      await prisma.botsAiProvider.createMany({ data: [
        { providerId: own.provider, ownerId, name: 'Mine', type: 'demo' },
        { providerId: 'other-key', ownerId, name: 'Other', type: 'demo' },
        { providerId: fallback.provider, name: 'Shared', type: 'demo' },
      ] });
      await prisma.replyWindow.create({ data: { key: 'ua:person:owner', startedAt: now } });
      const room = async (places: number, time = now) => (await goalsRoom(ownerId, time, prisma, { signedIn: places * 2, goalsShare: 50, windowHours: 1 })).ok;
      const initial = {
        fromId: 'starter', toId, ownerId, toName: 'Build', ask: 'Describe the design', roomId: '!demo:test', matrixUserId: '@owner:test',
        status: 'claimed', attempts: 1, claim: 'one', leaseUntil: later, heldUntil: later, toRoute: own, admitted: { 1: own },
      };
      const { id } = await prisma.brickWorkCard.create({ data: { ...initial, jobKey: 'one', pairKey: 'pair' } });
      await prisma.brickWorkCard.create({ data: {
        ...initial, jobKey: 'elsewhere', pairKey: 'other-pair', fromId: 'third', toId: 'fourth',
        ownerId: 'other', toRoute: fallback, admitted: { 1: fallback },
      } });
      assert.equal(await room(1), true, 'another owner cannot reserve this share');
      const report = async (extra: object = {}, token = process.env.BOT_SERVICE_TOKEN) => (await POST(new NextRequest('http://localhost/api/bots/ai-usage', {
        method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({
          channel: 'task', botId: toId, runId: 'work:' + id, eventId: '1.1', providerId: own.provider, timestamp: now,
          reportKey: 'untrusted', userId: 'other-uuid', keyOwnerId: 'other', tokensUsed: 11, ...extra,
        }),
      }))).status;

      assert.equal(await report({}, 'invalid'), 401);
      for (const bad of [
        { botId: 'starter' }, { runId: 'work:missing' }, { eventId: '2.1' }, { eventId: '1.01' }, { eventId: '1.0' }, { eventId: '1.1.1' },
        { providerId: 'other-key' }, { eventId: '1.9007199254740992' }, { channel: 'dm' }, { greeting: true }, { imageRead: true }, { apiCalls: 2 },
      ]) assert.equal(await report(bad), 400, JSON.stringify(bad));
      await prisma.brickWorkCard.update({ where: { id }, data: { admitted: { 1: { ...own, account: 'other' } } } });
      assert.equal(await report(), 400, 'cannot bill a key on an unrelated account');
      await prisma.brickWorkCard.update({ where: { id }, data: { admitted: { 1: own } } });
      await prisma.botsAiProvider.update({ where: { providerId: own.provider }, data: { ownerId: 'other' } });
      assert.equal(await report(), 400, 'an unrelated key cannot be used to report this card');
      await prisma.botsAiProvider.update({ where: { providerId: own.provider }, data: { ownerId } });
      assert.equal(await prisma.botsAiUsage.count(), 0);
      assert.equal(await room(1), true, 'own key does not reserve the goals share');
      assert.deepEqual(await Promise.all([report(), report()]), [200, 200]);
      const [row] = await prisma.botsAiUsage.findMany();
      assert.equal(await prisma.botsAiUsage.count(), 1, 'one usage row after replay');
      assert.equal(await prisma.meterEvent.count(), 1, 'one meter event after replay');
      assert.equal(row.brickRunId, id);
      assert.equal(row.talkedPersonId, ownerId);
      assert.equal(row.keyOwnerId, ownerId);
      assert.notEqual(row.reportKey, 'untrusted');
      const event = await prisma.meterEvent.findUniqueOrThrow({ where: { eventId: runCallEventId(toId, id, '1.1') } });
      assert.equal(event.route, 'own-key');
      assert.equal(event.personId, ownerId);
      assert.equal(event.payerPersonId, ownerId);
      assert.equal(event.sourceRef, 'bots_ai_usage:' + row.id);
      assert.equal((event.detail as { runId: string }).runId, id);
      await prisma.meterEvent.update({ where: { id: event.id }, data: { quantity: BigInt(2) } });
      assert.equal(await report(), 503, 'a conflicting meter entry is not a receipt');
      // Loss of the separate meter copy: redelivery restores it from the original figures.
      await prisma.meterEvent.delete({ where: { id: event.id } });
      assert.equal(await report({ tokensUsed: 99 }), 200);
      const repaired = await prisma.meterEvent.findUniqueOrThrow({ where: { eventId: event.eventId } });
      assert.equal(repaired.sourceRef, event.sourceRef);
      assert.equal((repaired.detail as { tokensUsed: number }).tokensUsed, 11);
      assert.equal(await room(1), true, 'own key does not consume the goals share');

      // The configured key did not change, but this attempt was admitted on the usual fallback.
      await prisma.brickWorkCard.update({ where: { id }, data: { attempts: 2, claim: 'two', toRoute: fallback, admitted: { 1: own, 2: fallback } } });
      await prisma.botsAiProvider.update({ where: { providerId: fallback.provider }, data: { ownerId } });
      assert.equal(await report({ eventId: '2.1', providerId: fallback.provider }), 400, 'the fallback may not use a personal key');
      await prisma.botsAiProvider.update({ where: { providerId: fallback.provider }, data: { ownerId: null } });
      assert.equal(await room(1), false, 'the actual fallback holds a place');
      assert.equal(await room(1, later), true, 'an expired lease holds nothing');
      assert.equal(await report({ eventId: '1.2' }), 200, 'late earlier usage keeps its own key');
      const second = { eventId: '2.1', providerId: fallback.provider, error: true };
      assert.equal(await report(second), 200);
      assert.equal(await report(second), 200);
      assert.equal(await room(1), false, 'failed attempt keeps the reservation');
      assert.equal(await room(2), true, 'failed calls do not count twice');
      assert.equal(await report({ ...second, eventId: '2.2', error: false }), 200);
      assert.equal(await room(1), false, 'counted task uses the existing share');
      assert.equal(await room(2), true, 'recorded call replaces its own reservation');
      const billed = await prisma.meterEvent.findUniqueOrThrow({ where: { eventId: runCallEventId(toId, id, '2.2') } });
      assert.equal(billed.route, 'universe-ai');
      assert.equal(billed.payerKind, 'universe');
      assert.equal(billed.personId, ownerId);
      assert.equal(await prisma.botsAiUsage.count(), 4, 'distinct rounds and attempts, no duplicates');
      assert.equal(await prisma.meterEvent.count(), 4);

      await prisma.brickWorkCard.update({ where: { id }, data: { attempts: 3, claim: 'three', admitted: { 1: own, 2: fallback, 3: fallback } } });
      assert.equal(await room(2), false, 'old attempt cannot release a new reservation');
      await prisma.brickWorkCard.update({ where: { id }, data: { status: 'stopped', pairKey: null } });
      assert.equal(await room(2), false, 'Stop does not free the place of a call that may still be running');
      await prisma.brickWorkCard.update({ where: { id }, data: { heldUntil: null } });
      assert.equal(await room(2), true, 'a run handed back holds no place while its outcome waits to be sent');
      const stopped = { providerId: fallback.provider, eventId: '3.1' };
      assert.equal(await report(stopped), 200);
      assert.equal(await report(stopped), 200);
      assert.equal((await prisma.brickWorkCard.findUniqueOrThrow({ where: { id } })).status, 'stopped');
      assert.equal(await room(2), false, 'a real call before Stop is retained once');
      const next = await prisma.brickWorkCard.create({ data: { ...initial, jobKey: 'next', pairKey: 'pair' } });
      assert.equal(await report({ runId: 'work:' + next.id }), 200);
      assert.equal(await prisma.botsAiUsage.count(), 6, 'same pair and words, different work');
      assert.equal(await prisma.meterEvent.count(), 6);
      console.log('Work usage passed');
    } finally {
      await close();
    }
  } finally {
    await db.stop();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
