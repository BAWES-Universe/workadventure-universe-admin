/** Exercise the real Work Card access SQL against a throwaway migrated database. */
import assert from 'node:assert/strict';
import { Client } from 'pg';
import type { Prisma, PrismaClient } from '@prisma/client';
import { connect, startTestDatabase } from './credit-books-db';

async function checks(db: PrismaClient) {
  const { privatePeers, privateStarter, workOwner } = await import('@/lib/brick-work-access');
  const owner = 'maker';
  const uuid = 'uuid-maker';
  const chat = '@maker:example.test';
  const other = 'visitor';
  const roomId = 'plaza';
  const from = 'mock';
  const to = 'build';
  const expected = { fromId: from, toId: to, toName: 'Build' };
  const resolve = (id: string) => db.$transaction(tx => workOwner(tx, id));
  const pair = (fromId = from, target: { name: string } | { id: string } = { id: to }, ownerId = owner) =>
    db.$transaction(tx => privatePeers(tx, ownerId, fromId, target));
  const canNotify = () => db.$transaction(tx => privateStarter(tx, owner, from));
  const update = (id: string, data: Prisma.BotUpdateInput) => db.bot.update({ where: { id }, data });

  await db.user.create({ data: { id: owner, uuid, matrixChatId: chat, email: 'owner@example.test' } });
  await db.user.create({ data: { id: other, uuid: 'uuid-visitor', matrixChatId: '@visitor:example.test' } });
  await db.universe.create({ data: { id: 'place', slug: 'place', name: 'Place', ownerId: owner } });
  await db.world.create({ data: { id: 'world', slug: 'world', name: 'World', universeId: 'place' } });
  await db.room.create({ data: { id: roomId, slug: roomId, name: 'Plaza', worldId: 'world' } });
  await db.bot.createMany({ data: [
    { id: from, ownerId: owner, name: 'Mock' },
    { id: to, ownerId: owner, name: 'Build' },
    { id: 'other', ownerId: other, name: 'Build' },
    { id: 'host', roomId, createdById: owner, name: 'Host', privateBot: true },
  ] });
  await db.defaultBrick.create({ data: { userId: owner, botId: from } });

  assert.deepEqual(await resolve(uuid), { id: owner, uuid, matrixUserId: chat });
  assert.equal(await resolve('owner@example.test'), null);
  assert.equal(await resolve(owner), null);
  assert.deepEqual(await pair(from, { name: 'Build' }), expected);
  assert.deepEqual(await pair(), expected);
  assert.equal(await pair(from, { name: 'Bui%' }), null);
  assert.equal(await pair(from, { id: from }), null, 'self handoff');
  assert.equal(await pair('guest-brick'), null);
  assert.equal(await pair('host'), null);
  assert.equal(await pair(from, { id: 'host' }), null);
  assert.equal(await pair('other'), null);
  assert.equal(await pair(from, { id: 'other' }), null);
  assert.equal(await pair(from, { id: to }, other), null, 'a visitor cannot ask through an owner pair');
  await db.bot.create({ data: { id: 'duplicate', ownerId: owner, name: 'Build', enabled: false } });
  assert.equal(await pair(from, { name: 'Build' }), null, 'ambiguous even when one is disabled');
  assert.deepEqual(await pair(), expected, 'the id of an existing card is still unambiguous');
  await update('duplicate', { deletedAt: new Date(), goneAt: new Date(), enabledBeforeDelete: false });
  assert.deepEqual(await pair(from, { name: 'Build' }), expected, 'a deleted duplicate cannot take a job');
  await db.bot.delete({ where: { id: 'duplicate' } });

  for (const data of [{ isGuest: true }, { matrixChatId: null }, { matrixChatId: 'unroutable' }]) {
    await db.user.update({ where: { id: owner }, data });
    assert.equal(await resolve(uuid), null);
    assert.equal(await pair(), null);
    assert.equal(await canNotify(), false);
    await db.user.update({ where: { id: owner }, data: { isGuest: false, matrixChatId: chat } });
  }
  await db.user.update({ where: { id: other }, data: { isGuest: true, matrixChatId: chat } });
  assert.equal(await resolve(uuid), null, 'even another guest sharing a Matrix id disqualifies it');
  assert.equal(await pair(), null);
  await db.user.update({ where: { id: other }, data: { isGuest: false, matrixChatId: '@visitor:example.test' } });

  // Changes on either side invalidate an already resolved pair. Only the
  // starter's own privacy determines whether it can send an end reason.
  const old = new Date('2000-01-01T00:00:00Z');
  for (const botId of [from, to]) {
    await update(botId, { enabled: false });
    assert.equal(await pair(), null, 'disabled');
    assert.equal(await canNotify(), botId === to);
    await update(botId, { deletedAt: old, goneAt: old, enabledBeforeDelete: true });
    assert.equal(await pair(), null, 'deleted');
    await update(botId, { enabled: true, deletedAt: null, goneAt: null, enabledBeforeDelete: null });

    await db.brickHome.create({ data: { botId, placedById: owner, roomId } });
    assert.equal(await pair(), null, 'standing in a room');
    assert.equal(await canNotify(), botId === to);
    await db.brickHome.delete({ where: { botId } });

    await db.brickVisit.create({ data: { userId: owner, botId, roomId } });
    assert.equal(await pair(), null, 'visiting a room');
    await db.brickVisit.update({ where: { botId }, data: { seenAt: old } });
    assert.deepEqual(await pair(), expected, 'expired visit');
    await db.brickVisit.delete({ where: { botId } });

    const where = { botId_userId: { botId, userId: other } };
    await db.brickMember.create({ data: { botId, userId: other, part: 'uses', state: 'invited' } });
    assert.deepEqual(await pair(), expected, 'someone only asked to join cannot reach it yet');
    await db.brickMember.update({ where, data: { state: 'joined' } });
    assert.equal(await pair(), null, 'shared with a teammate');
    assert.equal(await canNotify(), botId === to);
    await db.brickMember.delete({ where });

    await db.brickTeam.create({ data: { botId, universeId: 'place' } });
    assert.equal(await pair(), null, 'shared with everyone in a universe');
    await db.brickTeam.delete({ where: { botId_universeId: { botId, universeId: 'place' } } });
    assert.deepEqual(await pair(), expected);

    await db.brickMet.create({ data: { botId, userId: other, lastMetAt: new Date(), metAt: old } });
    assert.equal(await pair(), null, 'recent meeting');
    await db.brickMet.update({ where, data: { lastMetAt: old } });
    assert.deepEqual(await pair(), expected, 'expired meeting');
    await db.brickMet.update({ where, data: { dmAt: old } });
    assert.equal(await pair(), null, 'a written DM survives the visit and the room');
    await db.brickMet.update({ where, data: { revokedAt: new Date() } });
    assert.deepEqual(await pair(), expected, 'revoked DM');
    await db.brickMet.delete({ where });
  }
}

// The existing credit-books-db harness can also create an isolated Postgres
// database. Only a separate session can prove the transaction holds each row.
async function locks(db: PrismaClient, url: string) {
  const { privatePeers } = await import('@/lib/brick-work-access');
  const old = new Date('2000-01-01T00:00:00Z');
  await db.brickVisit.create({ data: { botId: 'build', userId: 'maker', seenAt: old } });
  await db.brickMet.create({ data: { botId: 'mock', userId: 'visitor', dmAt: old, revokedAt: old } });
  await db.brickMember.create({ data: { botId: 'mock', userId: 'visitor', part: 'uses', state: 'left' } });
  const other = new Client({ connectionString: url });
  const reads = [
    "SELECT id FROM users WHERE id = 'maker' FOR NO KEY UPDATE NOWAIT",
    "SELECT id FROM bots WHERE id = 'build' FOR KEY SHARE NOWAIT",
    "SELECT id FROM bots WHERE id = 'mock' FOR KEY SHARE NOWAIT",
    "SELECT bot_id FROM brick_visits WHERE bot_id = 'build' FOR NO KEY UPDATE NOWAIT",
    "SELECT bot_id FROM brick_met WHERE bot_id = 'mock' FOR NO KEY UPDATE NOWAIT",
    "SELECT bot_id FROM brick_members WHERE bot_id = 'mock' FOR NO KEY UPDATE NOWAIT",
  ];
  await other.connect();
  try {
    await db.$transaction(async tx => {
      assert.ok(await privatePeers(tx, 'maker', 'mock', { id: 'build' }));
      for (const sql of reads) await assert.rejects(other.query(sql), { code: '55P03' }, sql);
    });
    for (const sql of reads) assert.equal((await other.query(sql)).rowCount, 1);
  } finally {
    await other.end();
  }
}

async function run() {
  const database = await startTestDatabase();
  try {
    const { prisma, close } = await connect(database);
    try {
      process.env.DATABASE_URL = database.url;
      Object.assign(globalThis, { prisma });
      await checks(prisma);
      if (database.kind === 'postgres') await locks(prisma, database.url);
      console.log('Work Card access checks passed');
    } finally {
      await close();
    }
  } finally {
    await database.stop();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
