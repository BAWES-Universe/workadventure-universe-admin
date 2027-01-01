// Exercise the real state transitions, row locks and migrations. No provider
// calls, chat connections or background workers. CREDIT_BOOKS_PG exercises
// actual concurrent connections in addition to the default PGlite run.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connect, startTestDatabase } from './credit-books-db';
import type { WorkCommand, WorkRoute } from '../../lib/brick-work-contract';
import { storedPlayerId } from '../../lib/player-id';

async function main() {
  const db = await startTestDatabase();
  try {
    const { prisma, close } = await connect(db);
    try {
      Object.assign(globalThis, { prisma });
      process.env.DATABASE_URL = db.url;
      const { workCardCommand: send, readWorkRecord, deleteWorkRecord, listOpenWork, stopWork, askMoreForWork } = await import('@/lib/brick-work-cards');
      const { workCommand } = await import('@/lib/brick-work-contract');
      const ownerId = randomUUID(), fromId = randomUUID(), toId = randomUUID(), guest = randomUUID();
      const userId = 'case-owner', email = `${ownerId}@example.test`, matrixUserId = '@maker:example.test', matrixChatId = matrixUserId, roomId = '!home:example.test';
      const origin = { fromId, userId, roomId };
      await prisma.user.createMany({ data: [
        { id: ownerId, uuid: userId, email, matrixChatId: matrixUserId },
        { id: guest, uuid: 'visitor', matrixChatId: '@visitor:example.test' },
      ] });
      await prisma.botsAiProvider.createMany({ data: [
        { providerId: 'demo-design', ownerId, enabled: true, name: 'Mine', type: 'demo' },
        { providerId: 'demo-build', enabled: true, name: 'Shared', type: 'demo' },
      ] });
      await prisma.bot.createMany({ data: [
        { id: fromId, ownerId, name: 'Mock', aiProviderRef: 'demo-design' },
        { id: toId, ownerId, name: 'Build', aiProviderRef: 'demo-design' },
      ] });
      const askRoute: WorkRoute = { provider: 'demo-design', account: ownerId, model: 'mock', source: 'own-key' };
      const route: WorkRoute = { provider: 'demo-build', account: 'universe-ai', model: 'build', source: 'universe-ai' };
      const ask = () => ({
        op: 'ask' as const, ...origin, toName: 'Build', eventId: '$' + randomUUID(), route: askRoute, ask: 'Review settings only.',
        files: [{ id: 'fig', name: 'mock.txt', text: 'settings' }],
      });
      const poll = async () => {
        const value = await send({ op: 'claim' });
        assert('run' in value);
        return value;
      };
      const mustFail = async (cmd: WorkCommand) => assert.deepEqual(await send(cmd), { ok: false }, cmd.op);
      const mustPass = async (cmd: WorkCommand) => assert.deepEqual(await send(cmd), { ok: true }, cmd.op);
      const take = async () => {
        const { run } = await poll();
        assert(run, 'claim due');
        assert.equal(run.toId, toId);
        assert.equal(run.matrixUserId, matrixUserId);
        assert.equal(run.ask, 'Review settings only.');
        assert.equal(run.files[0].text, 'settings');
        return { id: run.id, claim: run.claim, toId };
      };
      type Proof = Awaited<ReturnType<typeof take>>;
      const start = async () => {
        const value = await send(ask());
        assert('id' in value);
        const proof = await take();
        assert.equal(value.id, proof.id);
        return proof;
      };
      const model = (proof: Proof) => ({ op: 'check' as const, ...proof, action: 'model' as const, route });
      const end = (proof: Proof) => ({ op: 'finish' as const, ...proof, answer: 'Looks good.', route });
      const expire = (id: string) => prisma.brickWorkCard.update({ where: { id }, data: { leaseUntil: new Date(0) } });
      const receipt = async (reason: string | null) => {
        const { notice, run } = await poll();
        assert.equal(run, null);
        assert(notice);
        assert.equal(notice.reason, reason);
        assert.equal(notice.roomId, roomId);
        assert.equal(notice.fromId, fromId);
        assert.equal(notice.answer, reason === null ? 'Looks good.' : null);
        // What the bot server words the end line from and keeps it under: the helper's name, the request and the owner's own id.
        const card = await prisma.brickWorkCard.findUniqueOrThrow({ where: { id: notice.id }, select: { toName: true, ask: true } });
        assert.deepEqual({ toName: notice.toName, ask: notice.ask, userId: notice.userId }, { toName: card.toName, ask: card.ask, userId });
        assert(notice.toName && notice.ask);
        const { id, claim } = notice;
        assert.deepEqual(await send({ op: 'deliver', id, claim }), { ok: true, notice });
        await mustPass({ op: 'delivered', id, claim, eventId: '$sent' });
        await mustFail({ op: 'deliver', id, claim });
        assert.equal((await poll()).notice, null);
        const sent = await prisma.brickWorkCard.findUniqueOrThrow({ where: { id } });
        assert.equal(sent.claim, null, 'acknowledged outcome cannot be leased again');
        assert.equal(sent.deliveredEventId, '$sent');
      };

      const first = ask();
      assert(workCommand.safeParse(first).success);
      await mustFail({ ...first, userId: 'visitor' });
      await mustFail({ ...first, toName: 'Mock' });
      const [kept, duplicate] = await Promise.all([send(first), send(first)]);
      assert.deepEqual(kept, duplicate);
      assert('id' in kept && kept.id);
      assert.deepEqual(await send({ op: 'list', ...origin }), { ok: true, cards: [
        { id: kept.id, ask: first.ask, status: 'queued', toName: first.toName },
      ] });
      await mustFail({ op: 'list', ...origin, userId: 'visitor' });
      // The owner's screens list the same job, with no files, proofs, chat ids or routes, and nobody else's.
      const open = await listOpenWork(ownerId);
      assert.deepEqual(open.map(({ id, fromId, toId, toName, ask, status }) => ({ id, fromId, toId, toName, ask, status })),
        [{ id: kept.id, fromId, toId, toName: first.toName, ask: first.ask, status: 'queued' }]);
      assert.deepEqual(await listOpenWork(guest), []);
      assert.equal(await stopWork(guest, kept.id), null, 'another person cannot stop it');
      assert.equal(await readWorkRecord(guest, kept.id), null);
      assert.equal(await deleteWorkRecord(guest, kept.id), false);
      // Deleting an open job would drop it without telling the chat that asked. It is stopped first.
      assert.equal(await deleteWorkRecord(ownerId, kept.id), 'open');
      assert.deepEqual((await listOpenWork(ownerId)).map(row => [row.id, row.status]), [[kept.id, 'queued']]);
      const claims = (await Promise.all([poll(), poll()])).flatMap(item => item.run ? [item.run] : []);
      assert.equal(claims.length, 1);
      const lost = { id: kept.id, toId, claim: claims[0].claim };
      await expire(kept.id);
      const work = await take();
      assert.equal(work.id, kept.id);
      assert.notEqual(work.claim, lost.claim);
      await mustFail(model(lost));
      await mustFail(model({ ...work, toId: fromId }));
      await mustPass(model(work));
      await mustPass({ op: 'check', ...work, action: 'file', fileId: 'fig' });
      await mustPass(end(work));
      await mustFail({ ...end(work), answer: 'Overwrite' });
      await mustFail(model(work));
      const record = await readWorkRecord(ownerId, work.id);
      assert(record);
      assert.equal(record.toName, first.toName);
      assert.equal(record.answer, 'Looks good.');
      assert.equal(await stopWork(ownerId, work.id), 'answered', 'a finished job stays finished');
      assert.deepEqual(await listOpenWork(ownerId), []);
      assert.deepEqual(record.fromRoute, askRoute);
      assert.deepEqual(record.toRoute, route);
      assert(!('files' in record || 'claim' in record || 'matrixUserId' in record));
      const pending = (await poll()).notice!;
      assert.equal(pending.forgotten, undefined);
      assert.equal((await poll()).notice, null, 'cannot concurrently deliver');
      await expire(work.id);
      await mustFail({ op: 'deliver', id: work.id, claim: pending.claim });
      // A Forget since the job was asked is said with every offer of the outcome, whichever way it was recorded and with either Brick
      const forgottenNow = async () => {
        const offered = (await poll()).notice!;
        await expire(work.id);
        return offered.forgotten ?? false;
      };
      // Deleting a reported Forget leaves a note of it (a database trigger), so both go between cases
      const clearForgets = async () => {
        const botId = { in: [fromId, toId] };
        await prisma.botMemoryForget.deleteMany({ where: { botId } });
        await prisma.botMemoryForgetDone.deleteMany({ where: { botId } });
      };
      const earlier = new Date(Date.now() - 60_000);
      await prisma.botMemoryForget.create({ data: { botId: fromId, userUuid: userId, createdAt: earlier } });
      await prisma.botMemoryForget.create({ data: { botId: fromId, userUuid: 'someone-else' } });
      assert.equal(await forgottenNow(), false, 'an earlier Forget, or another person\'s, leaves the outcome to be kept');
      await prisma.botMemoryForget.create({ data: { botId: fromId, userUuid: userId } });
      assert.equal(await forgottenNow(), true);
      await clearForgets();
      assert.equal(await forgottenNow(), false);
      await prisma.botMemoryForgetDone.create({ data: { botId: toId, userUuid: null, doneAt: new Date(), number: 1 } });
      assert.equal(await forgottenNow(), true);
      await clearForgets();
      const item = await prisma.botMemoryItemForget.create({ data: { botId: fromId, userUuid: userId, itemKey: 'a'.repeat(64), kind: 'fact' } });
      assert.equal(await forgottenNow(), true);
      await prisma.botMemoryItemForget.delete({ where: { id: item.id } });
      assert.equal(await forgottenNow(), false);
      // Every id a Brick may keep this account under: their address, the id made from it, and that of a memory row of theirs
      const row = await prisma.botsMemory.create({ data: { botId: toId, userUuid: 'earlier-kept-row', userId: ownerId } });
      for (const theirs of [email, storedPlayerId(email), row.userUuid]) {
        assert.equal(await forgottenNow(), false, `nothing filed before ${theirs}`);
        await prisma.botMemoryForget.create({ data: { botId: toId, userUuid: theirs } });
        assert.equal(await forgottenNow(), true, theirs);
        await clearForgets();
      }
      await prisma.botsMemory.delete({ where: { id: row.id } });
      await receipt(null);
      assert.equal(await deleteWorkRecord(ownerId, work.id), true);
      assert.equal(await readWorkRecord(ownerId, work.id), null);
      await mustFail(first);
      assert.equal((await poll()).run, null, 'deleted record cannot be replayed');
      const tombstone = await prisma.brickWorkCard.findUniqueOrThrow({ where: { id: work.id } });
      assert(!JSON.stringify(tombstone).includes(first.ask));
      assert.deepEqual(tombstone.files, []);

      const loop = ask();
      await send(loop);
      await mustFail({ ...loop, ask: 'Change the menu too.' });
      await receipt('loop');
      await send(ask());
      const competing = { ...ask(), fromId: toId, toName: 'Mock', roomId: '!second:example.test' };
      await mustFail(competing);
      await mustFail(competing);
      await receipt('open_pair');

      const stopped = await start();
      await mustPass(model(stopped));
      const stop = { op: 'stop' as const, ...origin, id: stopped.id };
      await mustFail({ ...stop, roomId: '!other:example.test' });
      await mustFail({ ...stop, fromId: toId });
      await mustFail({ ...stop, userId: 'visitor' });
      assert.deepEqual(await send(stop), { ok: true, status: 'stopped' });
      await mustFail(end(stopped));
      await mustFail(model(stopped));
      // The stopped run can only say its calls are over: the job does not go back in the queue
      await mustPass({ op: 'retry', ...stopped });
      assert.equal((await prisma.brickWorkCard.findUniqueOrThrow({ where: { id: stopped.id } })).status, 'stopped');
      await receipt('stopped');

      // Stop from the owner's screen: same close as Stop in chat, and the outcome is still told in chat.
      const pressed = await start();
      await mustPass(model(pressed));
      assert.equal(await stopWork(ownerId, pressed.id), 'stopped');
      assert.equal(await stopWork(ownerId, pressed.id), 'stopped', 'a second press changes nothing');
      await mustFail(end(pressed));
      await mustFail(model(pressed));
      await receipt('stopped');

      // The owner clears the chat while the helper works: the run is called off and nothing is sent. Another chat, or another
      // Brick's, leaves it alone. The record stays.
      const running = await start();
      await mustPass(model(running));
      await mustPass({ op: 'cleared', fromId, roomId: '!other:example.test' });
      await mustPass({ op: 'cleared', fromId: toId, roomId });
      await mustPass(model(running));
      await mustPass({ op: 'cleared', fromId, roomId });
      await mustFail(model(running));
      await mustFail(end(running));
      assert.equal((await poll()).notice, null);
      const wiped = await prisma.brickWorkCard.findUniqueOrThrow({ where: { id: running.id } });
      assert.deepEqual([wiped.status, wiped.pairKey, wiped.claim], ['stopped', null, null]);
      assert(wiped.deliveredAt && !wiped.deliveredEventId);
      assert(await readWorkRecord(ownerId, running.id));
      // Nor is an answer that was waiting to be sent
      const answered = await start();
      await mustPass(model(answered));
      await mustPass(end(answered));
      await mustPass({ op: 'cleared', fromId, roomId });
      assert.equal((await poll()).notice, null);
      const unsent = await prisma.brickWorkCard.findUniqueOrThrow({ where: { id: answered.id } });
      assert.equal(unsent.status, 'answered');
      assert(unsent.deliveredAt && !unsent.deliveredEventId);

      const moved = await start();
      await mustPass(model(moved));
      await prisma.bot.update({ where: { id: toId }, data: { enabled: false } });
      await mustFail(end(moved));
      await receipt('access');
      await prisma.bot.update({ where: { id: toId }, data: { enabled: true } });

      for (const reason of ['second_hop', 'no_answer', 'provider_down'] as const) {
        const proof = await start();
        await mustPass(model(proof));
        await mustPass({ ...proof, op: 'end', reason });
        await mustFail(end(proof));
        await receipt(reason);
      }
      const wrongAccount = await start();
      await mustFail({ ...model(wrongAccount), route: { ...askRoute, account: guest } });
      await receipt('access');
      const file = await start();
      await mustPass(model(file));
      await mustFail({ op: 'check', ...file, action: 'file', fileId: 'unrelated' });
      await receipt('scope');
      const forged = await start();
      await mustPass(model(forged));
      await mustFail({ ...end(forged), route: askRoute });
      await receipt('scope');
      const dead = await start();
      await mustPass(model(dead));
      await expire(dead.id);
      await receipt('dead_run');
      await mustFail(end(dead));
      const transient = await start();
      await mustPass(model(transient));
      await mustPass({ ...transient, op: 'retry' });
      const retry = await take();
      assert.equal(retry.id, transient.id);
      await mustFail(end(transient));
      await mustPass({ ...model(retry), route: askRoute });
      await mustPass({ ...end(retry), route: askRoute });
      await receipt(null);

      // The notice is taken after the run, on its own. If that fails, the run just leased is still handed out, and only once.
      const fed = await send(ask());
      assert('id' in fed);
      const transaction = prisma.$transaction;
      Object.assign(prisma, { $transaction: (work: { name?: string }, ...rest: unknown[]) =>
        work.name === 'takeNotice' ? Promise.reject(new Error('timed out')) : Reflect.apply(transaction, prisma, [work, ...rest]) });
      let during;
      try { during = await poll(); } finally { Object.assign(prisma, { $transaction: transaction }); }
      assert.equal(during.run?.id, fed.id);
      assert.equal(during.notice, null);
      assert.equal((await poll()).run, null, 'handed out once');
      await mustPass({ op: 'end', id: during.run!.id, claim: during.run!.claim, toId, reason: 'no_answer' });
      await receipt('no_answer');

      // The durable OK is shown in the originating chat. Only the helper acts.
      process.env.ENCRYPTION_KEY = 'cd'.repeat(32);
      const { createRequest, decide, claim, finishAttempt } = await import('@/lib/bot-actions');
      const propose = async (proof: Proof) => {
        await mustPass(model(proof));
        return (await createRequest(fromId, {
          conversationKey: 'work:' + proof.id, proposalKey: 'work:' + proof.id,
          requesterKey: userId, work: { claim: proof.claim, toId, roomId },
          connectionRef: 'notes', toolName: 'create_note', heading: 'makesNew',
          arguments: { title: 'Settings note' }, policyRevision: 4, toolFingerprint: 'fp',
        })).action;
      };
      const waiting = await start();
      const cancelled = await propose(waiting);
      await mustFail(end(waiting));
      assert.equal((await send({ ...stop, id: waiting.id })).ok, true);
      const afterStop = await prisma.botActionRequest.findUniqueOrThrow({ where: { id: cancelled.id } });
      assert.equal(afterStop.status, 'closed', 'Stop must also retire the waiting OK');
      assert.equal((await claim(fromId, cancelled.id, {})).claimed, false);
      await receipt('stopped');
      const onScreen = await start();
      const onCard = await propose(onScreen);
      assert.deepEqual((await listOpenWork(ownerId)).map(row => row.status), ['waiting']);
      assert.equal(await stopWork(ownerId, onScreen.id), 'stopped');
      assert.equal((await prisma.botActionRequest.findUniqueOrThrow({ where: { id: onCard.id } })).status, 'closed');
      await receipt('stopped');
      const stale = await start();
      const ignored = await propose(stale);
      await prisma.botActionRequest.update({ where: { id: ignored.id }, data: { reviewExpiresAt: new Date(0) } });
      await receipt('failed');
      const fresh = await start();
      const proposed = await propose(fresh);
      await decide(fromId, proposed.id, { actorKey: userId, decision: 'approve', revision: 1 });
      const approved = await claim(fromId, proposed.id, {});
      assert(approved.claimed);
      await finishAttempt(fromId, proposed.id, { attemptId: approved.attemptId, outcome: 'succeeded' });
      const resumed = await take();
      assert.equal(resumed.id, fresh.id);
      await mustPass(model(resumed));
      await mustFail({ op: 'check', ...resumed, action: 'app' });
      await receipt('scope');

      // Two reports of one attempt: the one that waited for the job reads again, and is told it is no longer running
      if (db.kind === 'postgres') {
        const { Client } = await import('pg');
        const holder = new Client({ connectionString: db.url });
        await holder.connect();
        try {
          const twice = await start();
          const card = await propose(twice);
          await decide(fromId, card.id, { actorKey: userId, decision: 'approve', revision: 1 });
          const once = await claim(fromId, card.id, {});
          assert(once.claimed);
          await holder.query('BEGIN');
          await holder.query('SELECT id FROM brick_work_cards WHERE id = $1 FOR UPDATE', [twice.id]);
          const report = () => finishAttempt(fromId, card.id, { attemptId: once.attemptId, outcome: 'succeeded' })
            .then(view => view.status, (error: { code?: string }) => error.code);
          const both = [report(), report()];
          await new Promise(resolve => setTimeout(resolve, 1000));
          await holder.query('COMMIT');
          assert.deepEqual((await Promise.all(both)).sort(), ['done', 'not_running']);
          const gone_on = await take();
          await mustPass(model(gone_on));
          await mustPass(end(gone_on));
          await receipt(null);
        } finally {
          await holder.end();
        }
      }

      // An approved App step that used the last try still gets its go-on run, with tries of its own, and no second step
      const last = await start();
      await expire(last.id);
      await take();
      await expire(last.id);
      const third = await take();
      const asked = await propose(third);
      await decide(fromId, asked.id, { actorKey: userId, decision: 'approve', revision: 1 });
      const run = await claim(fromId, asked.id, {});
      assert(run.claimed);
      await finishAttempt(fromId, asked.id, { attemptId: run.attemptId, outcome: 'succeeded' });
      for (const [attempt, tries] of [[4, 1], [5, 2], [6, 3]]) {
        const next = (await poll()).run;
        assert(next, 'the job goes on after the App step');
        assert.deepEqual([next.id, next.attempt, next.tries, next.effects], [last.id, attempt, tries, ['done']]);
        await mustPass(model({ id: next.id, claim: next.claim, toId }));
        await mustPass({ op: 'retry', id: next.id, claim: next.claim, toId });
      }
      await receipt('provider_down');

      // A task on an authorized server fallback still uses the same window
      // and share as existing tasks. An owner key keeps its existing route.
      const { getServerLimitsOrThrow } = await import('@/lib/bot-limits');
      const { fairUsage } = await getServerLimitsOrThrow();
      await prisma.botsAiUsage.createMany({ data: Array.from({ length: fairUsage.signedIn }, () => ({
        botId: toId, providerId: route.provider, talkedPersonId: ownerId, channel: 'task',
      })) });
      await prisma.bot.update({ where: { id: toId }, data: { aiProviderRef: route.provider } });
      const pinned = await start();
      await mustFail({ ...model(pinned), route: { ...route, account: route.provider, source: 'provider' } });
      await receipt('usage');
      // The card says which limit stopped it: everything is used up here, so chat is held too
      const askOpen = (what: string) => prisma.meterRequest.findMany({ where: { personId: ownerId, what, answeredAt: null }, select: { askedByBrickId: true } });
      const whole = (await readWorkRecord(ownerId, pinned.id))!;
      assert.equal(whole.replies, 0);
      assert.equal(whole.ownKey, false);
      assert.deepEqual({ ...whole.usedUp, resumesAt: typeof whole.usedUp?.resumesAt }, { limit: 'replies', resumesAt: 'string', canAsk: true, asked: false });
      assert(!('admitted' in whole) && !('attempts' in whole), 'the running claim is never sent to a screen');
      assert.equal(await askMoreForWork(guest, pinned.id), null, 'another person cannot ask through it');
      assert.equal(await askMoreForWork(ownerId, pinned.id), true);
      assert.equal(await askMoreForWork(ownerId, pinned.id), true, 'a second tap is the same ask');
      assert.deepEqual(await askOpen('replies'), [{ askedByBrickId: fromId }]);
      assert.equal((await readWorkRecord(ownerId, pinned.id))!.usedUp?.asked, true);
      await prisma.bot.update({ where: { id: toId }, data: { aiProviderRef: askRoute.provider } });
      const held = await start();
      await mustFail(model(held));
      await receipt('usage');
      const own = await start();
      await mustPass({ ...model(own), route: askRoute });
      await mustPass({ ...end(own), route: askRoute });
      await receipt(null);
      const onKey = (await readWorkRecord(ownerId, own.id))!;
      assert.deepEqual([onKey.replies, onKey.ownKey, onKey.usedUp], [0, true, undefined]);
      await prisma.botsAiUsage.deleteMany({ where: { talkedPersonId: ownerId } });
      // Room again: nothing is used up and there is nothing to ask for
      assert.equal((await readWorkRecord(ownerId, pinned.id))!.usedUp, undefined);
      assert.equal(await askMoreForWork(ownerId, pinned.id), false);
      await prisma.meterRequest.deleteMany({ where: { personId: ownerId } });
      // The calls a job already made never hold its own next try back from the share, as for a goal or task
      const { getBrickLimits } = await import('@/lib/bot-limits');
      const share = Math.max(1, Math.floor((fairUsage.signedIn * (await getBrickLimits()).goalsShare) / 100));
      assert(share < fairUsage.signedIn, 'the share is smaller than the window');
      const again = await start();
      await prisma.botsAiUsage.createMany({ data: Array.from({ length: share }, () => ({
        botId: toId, providerId: route.provider, talkedPersonId: ownerId, channel: 'task', brickRunId: again.id,
      })) });
      await mustPass(model(again));
      await mustPass(end(again));
      await receipt(null);
      // What the card counts is this job's replies from the allowance: not a failed call, not one its own key paid for
      await prisma.botsAiUsage.createMany({ data: [
        { botId: toId, providerId: route.provider, talkedPersonId: ownerId, channel: 'task', brickRunId: again.id, error: true },
        { botId: toId, providerId: askRoute.provider, talkedPersonId: ownerId, channel: 'task', brickRunId: again.id, keyOwnerId: ownerId },
      ] });
      assert.equal((await readWorkRecord(ownerId, again.id))!.replies, share);
      await prisma.botsAiUsage.deleteMany({ where: { talkedPersonId: ownerId } });

      // A later round of a job is held to the person's usage as a whole: with one reply left the job starts, and once that
      // reply is reported the next round is refused. A check asked twice before the report holds the one same place.
      const { taskReportKey } = await import('@/lib/brick-work-usage');
      const filler = (count: number) => prisma.botsAiUsage.createMany({ data: Array.from({ length: count }, () => ({
        botId: toId, providerId: route.provider, talkedPersonId: ownerId, channel: 'dm',
      })) });
      const reportRound = (id: string, round: number) => prisma.botsAiUsage.create({ data: {
        botId: toId, providerId: route.provider, talkedPersonId: ownerId, channel: 'task', brickRunId: id,
        reportKey: `w1-${taskReportKey(toId, id, String(round))}`.slice(0, 36),
      } });
      // Places earlier cases of this file left held would count here
      await prisma.brickWorkCard.updateMany({ data: { heldUntil: null } });
      const rounds = await start();
      await filler(fairUsage.signedIn - 1);
      await mustPass(model(rounds));
      await mustPass(model(rounds));
      await reportRound(rounds.id, 1);
      await mustFail(model(rounds));
      await receipt('usage');
      await prisma.botsAiUsage.deleteMany({ where: { talkedPersonId: ownerId } });
      await prisma.brickWorkCard.updateMany({ data: { heldUntil: null } });
      // Between rounds the place is held again: the last reply cannot be taken by another job's start as well
      const { goalsRoom } = await import('@/lib/brick-items');
      const running2 = await start();
      await mustPass(model(running2));
      await reportRound(running2.id, 1);
      await filler(fairUsage.signedIn - 2);
      await mustPass(model(running2));
      const full = await goalsRoom(ownerId, new Date());
      assert(!full.ok && full.whole, 'the round now in flight holds the last reply');
      await mustPass(end(running2));
      await receipt(null);
      await prisma.botsAiUsage.deleteMany({ where: { talkedPersonId: ownerId } });
      await prisma.meterRequest.deleteMany({ where: { personId: ownerId } });

      // A job that is going on is ended only by usage already counted, never by a typed reply on its way. With the share full
      // and one reply left, the next round goes on, and a card asking for more names the share, not everything
      await prisma.brickWorkCard.updateMany({ data: { heldUntil: null } });
      const going = await start();
      await mustPass(model(going));
      await reportRound(going.id, 1);
      await prisma.botsAiUsage.createMany({ data: Array.from({ length: share }, () => ({
        botId: toId, providerId: route.provider, talkedPersonId: ownerId, channel: 'task',
      })) });
      await filler(fairUsage.signedIn - share - 2);
      const typed = await prisma.replyPlace.create({ data: {
        botId: toId, replyId: '$' + randomUUID(), personKey: 'person:' + ownerId, guest: false, source: 'universe-ai',
        askedAt: new Date(), renewedAt: new Date(),
      } });
      await mustPass(model(going));
      assert.equal((await readWorkRecord(ownerId, held.id))!.usedUp?.limit, 'tasks');
      await mustPass(end(going));
      await receipt(null);
      await prisma.replyPlace.delete({ where: { botId_replyId: { botId: typed.botId, replyId: typed.replyId } } });
      await prisma.botsAiUsage.deleteMany({ where: { talkedPersonId: ownerId } });

      // A job let in a moment before the window was begun counts in that window
      await prisma.brickWorkCard.updateMany({ data: { heldUntil: null } });
      const windowKey = 'ua:person:' + ownerId;
      const begun = new Date(Date.now() + 60_000);
      const usual = await prisma.replyWindow.findUniqueOrThrow({ where: { key: windowKey } });
      await prisma.replyWindow.upsert({ where: { key: windowKey }, create: { key: windowKey, startedAt: begun }, update: { startedAt: begun } });
      const early = await start();
      await mustPass(model(early));
      const { admitted } = await prisma.brickWorkCard.findUniqueOrThrow({ where: { id: early.id } });
      assert((admitted as Record<string, string>)['at:1'] >= begun.toISOString(), 'the try counts from the window it was let in under');
      await mustPass(end(early));
      await receipt(null);
      await prisma.replyWindow.update({ where: { key: windowKey }, data: { startedAt: usual.startedAt } });

      if (db.kind === 'postgres') {
        const { Client } = await import('pg');
        const holder = new Client({ connectionString: db.url });
        await holder.connect();
        const soon = () => new Promise(resolve => setTimeout(resolve, 500));
        try {
          // The wait for a place in the shared AI outlasts the run: no call is allowed once it has
          await prisma.botsAiUsage.deleteMany({ where: { talkedPersonId: ownerId } });
          const slow = await start();
          await holder.query('BEGIN');
          await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['brick-runs:' + ownerId]);
          await prisma.brickWorkCard.update({ where: { id: slow.id }, data: { leaseUntil: new Date(Date.now() + 800) } });
          const late_call = send(model(slow));
          await soon();
          await soon();
          await holder.query('COMMIT');
          assert.deepEqual(await late_call, { ok: false });
          await receipt('dead_run');

          // Nor is one to tell the outcome, when the lease ends while the Bricks are checked. It is offered again.
          const told = await start();
          await mustPass(model(told));
          await mustPass(end(told));
          const offered = (await poll()).notice!;
          assert.equal(offered.id, told.id);
          await holder.query('BEGIN');
          await holder.query('SELECT id FROM bots WHERE id = $1 FOR UPDATE', [fromId]);
          await prisma.brickWorkCard.update({ where: { id: told.id }, data: { leaseUntil: new Date(Date.now() + 800) } });
          const late_say = send({ op: 'deliver', id: told.id, claim: offered.claim });
          await soon();
          await soon();
          await holder.query('COMMIT');
          assert.deepEqual(await late_say, { ok: false });
          await receipt(null);

          // The owner's screen only reads: a Brick locked by someone else does not hold it up
          const shown = await send(ask());
          assert('id' in shown);
          await holder.query('BEGIN');
          await holder.query('SELECT id FROM bots WHERE id = $1 FOR UPDATE', [fromId]);
          const listed_now = await Promise.race([listOpenWork(ownerId), soon().then(() => 'held up' as const)]);
          await holder.query('COMMIT');
          assert(listed_now !== 'held up', 'the list waited for a Brick lock');
          assert.deepEqual(listed_now.map(row => row.id), [shown.id]);
          assert.equal(await stopWork(ownerId, shown.id!), 'stopped');
          await receipt('stopped');

          // The list takes every Brick it needs in id order, so it never holds a higher one while it waits for a lower
          const [low, high] = [randomUUID(), randomUUID()].sort();
          await prisma.bot.createMany({ data: [
            { id: high, ownerId, name: 'Order high', aiProviderRef: 'demo-design' },
            { id: low, ownerId, name: 'Order low', aiProviderRef: 'demo-design' },
          ] });
          for (const toName of ['Order high', 'Order low']) assert('id' in await send({ ...ask(), toName }));
          await holder.query('BEGIN');
          await holder.query('SELECT id FROM bots WHERE id = $1 FOR UPDATE', [low]);
          const listing = send({ op: 'list', ...origin });
          await soon();
          const free = await holder.query('SELECT id FROM bots WHERE id = $1 FOR UPDATE NOWAIT', [high]).then(() => true, () => false);
          await holder.query('COMMIT');
          const listed = await listing;
          assert(free, 'the higher Brick is not held while the lower one is awaited');
          assert('cards' in listed && listed.cards);
          assert.equal(listed.cards.length, 2);
          await prisma.bot.deleteMany({ where: { id: { in: [low, high] } } });
        } finally {
          await holder.end();
        }
      }

      // Stop takes back permission, not the place of a call that may still be running: it is kept until the worker hands
      // the run back, the call is reported or the lease ends
      const nearlyFull = () => prisma.botsAiUsage.createMany({ data: Array.from({ length: share - 1 }, () => ({
        botId: toId, providerId: route.provider, talkedPersonId: ownerId, channel: 'task',
      })) });
      // Earlier jobs of this run that were ended by Orbit still hold their places: start from none
      await prisma.brickWorkCard.updateMany({ data: { heldUntil: null } });
      await nearlyFull();
      const halted = await start();
      await mustPass(model(halted));
      await send({ ...stop, id: halted.id });
      await mustFail(model(halted));
      await receipt('stopped');
      const next = await start();
      await mustFail(model(next));
      // Only the stopped job's call, still on its way, fills the share: this one waits its turn, with no try used up
      const waitingCard = await prisma.brickWorkCard.findUniqueOrThrow({ where: { id: next.id } });
      assert.deepEqual([waitingCard.status, waitingCard.claim, waitingCard.attempts - waitingCard.resumedAfter, waitingCard.heldUntil], ['queued', null, 0, null]);
      // The worker's own closing word for a run that was turned down changes nothing
      await mustFail({ op: 'end', id: next.id, claim: next.claim, toId, reason: 'dead_run' });
      // A job that stopped for usage earlier offers no ask while there may be room in a minute
      assert.equal((await readWorkRecord(ownerId, held.id))!.usedUp, undefined);
      assert.equal(await askMoreForWork(ownerId, held.id), false);
      // Nothing was said of the wait, and the job is handed out again
      const back = await poll();
      assert.equal(back.notice, null);
      assert(back.run);
      assert.deepEqual([back.run.id, back.run.tries], [next.id, 1]);
      // Now the share is really spent
      const oneMore = await prisma.botsAiUsage.create({ data: { botId: toId, providerId: route.provider, talkedPersonId: ownerId, channel: 'task' } });
      await mustFail(model({ id: back.run.id, claim: back.run.claim, toId }));
      await receipt('usage');
      // Only the share for goals and tasks is used up: the ask is for that, so a chat reply does not close it
      assert.equal((await readWorkRecord(ownerId, next.id))!.usedUp?.limit, 'tasks');
      assert.equal(await askMoreForWork(ownerId, next.id), true);
      const { closeRepliesAsk } = await import('@/lib/reply-limits');
      await closeRepliesAsk(ownerId, new Date());
      assert.deepEqual(await askOpen('tasks'), [{ askedByBrickId: fromId }]);
      await prisma.botsAiUsage.delete({ where: { id: oneMore.id } });
      await prisma.brickWorkCard.update({ where: { id: halted.id }, data: { heldUntil: new Date(0) } });
      const after = await start();
      await mustPass(model(after));
      assert.deepEqual(await askOpen('tasks'), [], 'a job starting shows the share has room again');
      await mustPass(end(after));
      await receipt(null);
      // A stopped run hands its place back without waiting for the lease: only that run, and the outcome is still sent once
      const let_go = await start();
      await mustPass(model(let_go));
      await send({ ...stop, id: let_go.id });
      const kept_place = () => prisma.brickWorkCard.findUniqueOrThrow({ where: { id: let_go.id } });
      await mustFail({ op: 'end', ...let_go, claim: randomUUID(), reason: 'no_answer' });
      await mustFail({ op: 'end', ...let_go, toId: fromId, reason: 'no_answer' });
      await mustFail(model(let_go));
      await mustFail(end(let_go));
      assert((await kept_place()).heldUntil);
      const telling = (await poll()).notice!;
      await mustPass({ op: 'end', ...let_go, reason: 'no_answer' });
      const freed = await kept_place();
      assert.deepEqual([freed.status, freed.reason, freed.heldUntil, freed.claim], ['stopped', 'stopped', null, telling.claim]);
      await mustPass({ op: 'delivered', id: telling.id, claim: telling.claim, eventId: '$told' });
      const room = await start();
      await mustPass(model(room));
      await mustPass(end(room));
      await receipt(null);
      // A run the worker handed back keeps nothing
      const handed = await start();
      await mustPass(model(handed));
      await mustPass({ ...handed, op: 'end', reason: 'no_answer' });
      await receipt('no_answer');
      const free = await start();
      await mustPass(model(free));
      await mustPass({ ...free, op: 'end', reason: 'no_answer' });
      await receipt('no_answer');
      await prisma.botsAiUsage.deleteMany({ where: { talkedPersonId: ownerId } });

      // A lent key, or another person's key, can never start a job as the owner's own key, and a
      // server key can never be named by a provider that belongs to a person.
      const other = randomUUID(), lent = randomUUID();
      await prisma.user.create({ data: { id: other, uuid: 'other-owner', matrixChatId: '@other:example.test' } });
      await prisma.botsAiProvider.create({ data: { providerId: 'demo-lent', ownerId: other, enabled: true, name: 'Lent', type: 'demo' } });
      await prisma.bot.create({ data: { id: lent, ownerId, name: 'Lent', aiProviderRef: 'demo-lent' } });
      await mustFail({ ...ask(), fromId: lent, route: { provider: 'demo-lent', account: ownerId, model: 'mock', source: 'own-key' } });
      await mustFail({ ...ask(), route: { provider: 'demo-design', account: 'universe-ai', model: 'mock', source: 'universe-ai' } });
      assert.equal(await prisma.brickWorkCard.count({ where: { fromId: lent } }), 0);

      // The record belongs to the owner on the card. A Brick that changes hands is not readable by its new owner.
      const [aId, bId] = [randomUUID(), randomUUID()];
      await prisma.bot.createMany({ data: [
        { id: aId, ownerId, name: 'Pass A', aiProviderRef: 'demo-design' },
        { id: bId, ownerId, name: 'Pass B', aiProviderRef: 'demo-design' },
      ] });
      const passed = await send({ ...ask(), fromId: aId, toName: 'Pass B' });
      assert('id' in passed && passed.id);
      assert(await readWorkRecord(ownerId, passed.id));
      await prisma.bot.updateMany({ where: { id: { in: [aId, bId] } }, data: { ownerId: other } });
      assert.equal(await readWorkRecord(other, passed.id), null, 'the new owner of both Bricks reads nothing');
      assert.equal(await readWorkRecord(ownerId, passed.id), null);
      await prisma.bot.deleteMany({ where: { id: { in: [aId, bId, lent] } } });
      assert.equal(await prisma.brickWorkCard.count({ where: { id: passed.id } }), 0);

      // A worker holding an old claim cannot confirm or fetch another worker's outcome.
      const guarded = await start();
      await mustPass(model(guarded));
      await mustPass(end(guarded));
      const mine = (await poll()).notice!;
      assert.equal(mine.id, guarded.id);
      await mustFail({ op: 'deliver', id: mine.id, claim: randomUUID() });
      await mustFail({ op: 'delivered', id: mine.id, claim: randomUUID(), eventId: '$stolen' });
      assert.equal((await prisma.brickWorkCard.findUniqueOrThrow({ where: { id: mine.id } })).deliveredAt, null);
      await mustPass({ op: 'delivered', id: mine.id, claim: mine.claim, eventId: '$mine' });

      // A card whose Brick delete found it held by another transaction stays until the next poll removes it,
      // whichever side of the pair was deleted. The delete queues the card, so the poll never scans every card.
      for (const side of ['from', 'to'] as const) {
        const [oA, oB] = [randomUUID(), randomUUID()];
        await prisma.bot.createMany({ data: [
          { id: oA, ownerId, name: `Orphan A ${side}`, aiProviderRef: 'demo-design' },
          { id: oB, ownerId, name: `Orphan B ${side}`, aiProviderRef: 'demo-design' },
        ] });
        const orphan = await send({ ...ask(), fromId: oA, toName: `Orphan B ${side}` });
        assert('id' in orphan && orphan.id);
        const gone = side === 'from' ? oA : oB;
        if (db.kind === 'postgres') {
          const { Client } = await import('pg');
          const holder = new Client({ connectionString: db.url }), deleter = new Client({ connectionString: db.url });
          await holder.connect();
          await deleter.connect();
          try {
            await holder.query('BEGIN');
            await holder.query('SELECT id FROM brick_work_cards WHERE id = $1 FOR UPDATE', [orphan.id]);
            await deleter.query("SET statement_timeout = '3s'");
            // Held by a worker: the delete does not wait for the card (waiting is the deadlock).
            await deleter.query('DELETE FROM bots WHERE id = $1', [gone]);
            assert.equal((await holder.query('SELECT id FROM bots WHERE id = $1 FOR UPDATE', [gone])).rowCount, 0);
            await holder.query('COMMIT');
          } finally {
            await holder.end();
            await deleter.end();
          }
          assert.equal(await prisma.brickWorkCard.count({ where: { id: orphan.id } }), 1, 'a held card is skipped');
          assert.equal(await prisma.brickWorkCardLeftover.count({ where: { cardId: orphan.id } }), 1, 'and queued for the poll');
        } else {
          // One connection cannot hold a card from outside: leave the card behind the way a skip does.
          await prisma.$executeRawUnsafe('ALTER TABLE bots DISABLE TRIGGER brick_work_card_purge');
          await prisma.bot.delete({ where: { id: gone } });
          await prisma.$executeRawUnsafe('ALTER TABLE bots ENABLE TRIGGER brick_work_card_purge');
          await prisma.brickWorkCardLeftover.create({ data: { cardId: orphan.id } });
          assert.equal(await prisma.brickWorkCard.count({ where: { id: orphan.id } }), 1);
        }
        await poll();
        assert.equal(await prisma.brickWorkCard.count({ where: { id: orphan.id } }), 0, `the next poll removes the leftover card (${side})`);
        assert.equal(await prisma.brickWorkCardLeftover.count({ where: { cardId: orphan.id } }), 0, 'and empties the queue');
        await prisma.bot.deleteMany({ where: { id: { in: [oA, oB] } } });
      }
      // A card nobody queued is never looked for: the poll reads the queue, not every card.
      {
        const [pA, pB] = [randomUUID(), randomUUID()];
        await prisma.bot.createMany({ data: [
          { id: pA, ownerId, name: 'Quiet A', aiProviderRef: 'demo-design' },
          { id: pB, ownerId, name: 'Quiet B', aiProviderRef: 'demo-design' },
        ] });
        const quiet = await send({ ...ask(), fromId: pA, toName: 'Quiet B' });
        assert('id' in quiet && quiet.id);
        await prisma.$executeRawUnsafe('ALTER TABLE bots DISABLE TRIGGER brick_work_card_purge');
        await prisma.bot.delete({ where: { id: pA } });
        await prisma.$executeRawUnsafe('ALTER TABLE bots ENABLE TRIGGER brick_work_card_purge');
        await poll();
        assert.equal(await prisma.brickWorkCard.count({ where: { id: quiet.id } }), 1, 'only queued cards are swept');
        await prisma.brickWorkCard.delete({ where: { id: quiet.id } });
        await prisma.bot.delete({ where: { id: pB } });
      }

      // An outcome that can never be delivered is closed, not leased again on every poll.
      const delivering = await start();
      await mustPass(model(delivering));
      await mustPass(end(delivering));
      const notice = (await poll()).notice!;
      await prisma.user.update({ where: { id: ownerId }, data: { matrixChatId: '@changed:example.test' } });
      await mustFail({ op: 'deliver', id: notice.id, claim: notice.claim });
      const closed = await prisma.brickWorkCard.findUniqueOrThrow({ where: { id: notice.id } });
      assert(closed.deliveredAt && closed.claim === null, 'an undeliverable fetch closes the outcome');
      await prisma.user.update({ where: { id: ownerId }, data: { matrixChatId } });
      const late = await start();
      await mustPass(model(late));
      await mustPass(end(late));
      await prisma.user.update({ where: { id: ownerId }, data: { matrixChatId: '@changed-again:example.test' } });
      assert.equal((await poll()).notice, null);
      const dropped = await prisma.brickWorkCard.findUniqueOrThrow({ where: { id: late.id } });
      assert(dropped.deliveredAt && dropped.claim === null, 'an undeliverable lease closes the outcome');
      assert.equal((await poll()).notice, null);
      await prisma.bot.delete({ where: { id: toId } });
      assert.equal(await prisma.brickWorkCard.count(), 0, 'purge clears all work content');
      console.log('Work card lifecycle passed on ' + db.kind);
    } finally {
      await close();
    }
  } finally {
    await db.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
