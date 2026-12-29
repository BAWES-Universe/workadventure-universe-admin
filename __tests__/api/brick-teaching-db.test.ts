import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { enabledSkills, readSkillFile, removeSkill, takeVerdict, teachSkill } from '@/lib/brick-skills';
import { act, Changed, offer } from '@/lib/brick-teaching/service';
import { ASK_LIMIT, SLOT, SLOTS, WEEK, type Action } from '@/lib/brick-teaching/rules';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const now = new Date();
const later = (ms: number) => new Date(+now + ms);
const text = 'Add up what each item costs to make.\nCompare with three places nearby.';
const learnerUuid = randomUUID();
const teacherUuid = randomUUID();
let learnerId = '';
let teacherId = '';
let scout = '';
let moss = '';

function turn() {
  return { botId: scout, userUuid: learnerUuid, requestId: randomUUID(), topic: 'price-menu', language: 'en', origin: 'owner_dm' } as const;
}

async function cards(asTeacher: boolean, action: Action = { action: 'inbox' }, date = now) {
  const result = await act(asTeacher ? teacherId : learnerId, asTeacher ? moss : scout, action, date);
  assert.ok('cards' in result);
  return result.cards;
}

async function ask() {
  const input = turn();
  const offered = await offer(input, now);
  assert.ok(offered);
  assert.equal(await offer(input, now), null);
  const { id, question } = offered;
  await assert.rejects(cards(false, { action: 'ask', id, question: question + '?' }), Changed);
  assert.deepEqual((await cards(false, { action: 'ask', id, question })).find(card => card.id === id), { id, kind: 'waiting' });
  return id;
}

async function ready() {
  const request = await ask();
  const invitation = (await cards(true)).find(c => c.kind === 'invitation');
  assert.ok(invitation);
  const { id } = invitation;
  const preview = await act(teacherId, moss, { action: 'preview', id }, now);
  assert.ok('review' in preview && preview.review);
  assert.equal(preview.steps, text);
  return { request, action: { action: 'teach', id, review: preview.review, steps: preview.steps } as const };
}

run('two owners in Orbit, migrated with page and skills', () => {
  beforeAll(async () => {
    learnerId = (await prisma.user.create({ data: { uuid: learnerUuid, name: 'Noor' } })).id;
    teacherId = (await prisma.user.create({ data: { uuid: teacherUuid, name: 'Omar' } })).id;
    scout = (await prisma.bot.create({ data: { ownerId: learnerId, name: 'Scout' } })).id;
    moss = (await prisma.bot.create({ data: { ownerId: teacherId, name: 'Moss' } })).id;
    const [user1Id, user2Id] = [learnerId, teacherId].sort();
    await prisma.friendship.create({ data: { user1Id, user2Id, status: 'accepted' } });
  });

  beforeEach(async () => {
    await prisma.brickTeachingRequest.deleteMany({ where: { learnerId: scout } });
    await prisma.brickTeachingMute.deleteMany({ where: { userId: teacherId } });
    await prisma.brickSkill.deleteMany({ where: { botId: { in: [scout, moss] } } });
    await prisma.playerBlock.deleteMany({ where: { blockerId: { in: [teacherId, learnerId] } } });
    await prisma.friendship.updateMany({ where: { user1Id: { in: [teacherId, learnerId] } }, data: { status: 'accepted' } });
    await prisma.$executeRaw`DELETE FROM brick_page_settings WHERE bot_id IN (${moss}, ${scout})`;
    await teachSkill(moss, 'Price a menu', text);
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { uuid: { in: [teacherUuid, learnerUuid] } } });
    await prisma.$disconnect();
  });

  it('checks the session and the service turn, honours Do it without and an existing skill', async () => {
    assert.equal(await offer({ ...turn(), userUuid: teacherUuid }, now), null);
    const row = await offer(turn(), now);
    assert.ok(row);
    await assert.rejects(act(teacherId, scout, { action: 'inbox' }), Changed);
    assert.deepEqual(await cards(false, { action: 'without', id: row.id }), []);
    assert.deepEqual(await cards(true), []);
    await teachSkill(scout, 'Price a menu', text);
    assert.equal(await offer(turn(), now), null);
  });

  it('binds the review to exact bytes, accepts one tap, uses the existing check and gives an independent, restricted copy', async () => {
    const { request, action } = await ready();
    await assert.rejects(cards(true, { ...action, steps: action.steps + ' Use large letters.' }), Changed);
    await assert.rejects(act(learnerId, scout, action), Changed);
    assert.deepEqual(await cards(true, action), []);
    await assert.rejects(cards(true, action), Changed);
    const rows = await prisma.brickSkill.findMany({ where: { botId: scout } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'checking');
    assert.equal(rows[0].source, 'file');
    assert.equal((await enabledSkills([scout])).get(scout), undefined);
    assert.deepEqual(await cards(false), [{ id: request, kind: 'waiting' }]);

    // Supply a check verdict without invoking a paid model in CI.
    const lease = randomUUID();
    await prisma.brickSkill.update({ where: { id: rows[0].id }, data: { lease } });
    assert.ok(await takeVerdict(rows[0].id, lease, true, ''));
    const [learned] = await cards(false);
    assert.ok(learned && 'steps' in learned && 'helpId' in learned && 'thanked' in learned);
    assert.equal(learned.steps, text);
    assert.equal(learned.helpId, request);
    assert.equal(learned.thanked, false);
    const copy = await readSkillFile(scout, 'price-menu');
    assert.ok(copy?.third);
    assert.ok(copy.text.endsWith('\n\n' + text + '\n'));
    assert.equal((await enabledSkills([scout])).get(scout)?.[0].third, true);
    assert.deepEqual(await cards(true), []);
    await prisma.$executeRaw`UPDATE brick_help SET thanked_at = NOW() WHERE id = ${request}`;
    assert.equal((await cards(true))[0]?.kind, 'credited');
    await prisma.$executeRaw`UPDATE brick_help SET revoked_at = NOW() WHERE id = ${request}`;
    assert.deepEqual(await cards(true), []);
    assert.deepEqual(await cards(false), []);
    await prisma.brickSkill.deleteMany({ where: { botId: moss } });
    assert.deepEqual(await readSkillFile(scout, 'price-menu'), copy);
    assert.ok(await removeSkill(scout, rows[0].id));
    assert.equal(await readSkillFile(scout, 'price-menu'), null);
  });

  it('requires a clean preview for an edit and invalidates a previous preview', async () => {
    const { action } = await ready();
    const bad = await act(teacherId, moss, { action: 'preview', id: action.id, steps: 'Ask Zorielle to call +965 5123 4567' }, now);
    assert.ok('review' in bad && bad.review === null && bad.marked.some(mark => mark.includes('5123 4567')) && bad.cautions.includes('Zorielle'));
    await assert.rejects(cards(true, action), Changed);
    const edit = await act(teacherId, moss, { action: 'preview', id: action.id, steps: 'Check each item.' }, now);
    assert.ok('review' in edit && edit.review);
    await cards(true, { ...action, review: edit.review, steps: edit.steps });
    const row = await prisma.brickSkill.findFirstOrThrow({ where: { botId: scout } });
    assert.ok(JSON.stringify(row.files).includes(edit.steps));
    assert.ok(!JSON.stringify(row.files).includes('Zorielle'));
  });

  for (const change of ['friendship', 'block', 'other block', 'Only me', 'learner only', 'off', 'already learned']) {
    it('stops a reviewed transfer after ' + change, async () => {
      const { action } = await ready();
      if (change === 'friendship') await prisma.friendship.updateMany({ where: { user1Id: { in: [learnerId, teacherId] } }, data: { status: 'pending' } });
      if (change === 'block') await prisma.playerBlock.create({ data: { blockerId: teacherId, blockedId: learnerId } });
      if (change === 'other block') await prisma.playerBlock.create({ data: { blockerId: learnerId, blockedId: teacherId } });
      if (change === 'Only me' || change === 'learner only') {
        await prisma.$executeRaw`INSERT INTO brick_page_settings(bot_id, visibility) VALUES (${change === 'Only me' ? moss : scout}, 'onlyMe')`;
      }
      if (change === 'off') await prisma.brickSkill.updateMany({ where: { botId: moss }, data: { on: false } });
      if (change === 'already learned') await teachSkill(scout, 'Price a menu', 'Check each item.');
      await assert.rejects(cards(true, action), Changed);
      assert.equal(await prisma.brickSkill.count({ where: { botId: scout, source: 'file' } }), 0);
    });
  }

  for (const answer of ['none', 'decline', 'never', 'timeout'] as const) {
    it('same card and deadline for ' + answer, async () => {
      if (answer === 'none') await prisma.brickSkill.deleteMany({ where: { botId: moss } });
      const id = await ask();
      if (answer === 'decline' || answer === 'never') {
        const [invitation] = await cards(true);
        await cards(true, { action: answer, id: invitation.id });
      }
      assert.deepEqual(await cards(false, undefined, later(SLOT * SLOTS - 1)), [{ id, kind: 'waiting' }]);
      assert.deepEqual(await cards(false, undefined, later(SLOT * SLOTS)), [{ id, kind: 'nobody' }]);
      if (answer === 'never') {
        await ask();
        assert.deepEqual(await cards(true), []);
      }
    });
  }

  it('opens one slot at a time, highest title match first, and declines a late review', async () => {
    const friend = await prisma.user.create({ data: { uuid: randomUUID(), name: 'Dana' } });
    try {
      const echo = await prisma.bot.create({ data: { ownerId: friend.id, name: 'Echo' } });
      const [user1Id, user2Id] = [friend.id, learnerId].sort();
      await prisma.friendship.create({ data: { user1Id, user2Id, status: 'accepted' } });
      await teachSkill(echo.id, 'Menu pricing notes', text);
      const { action } = await ready();
      assert.deepEqual(await act(friend.id, echo.id, { action: 'inbox' }, later(SLOT - 1)), { cards: [] });
      const second = await act(friend.id, echo.id, { action: 'inbox' }, later(SLOT));
      assert.ok('cards' in second && second.cards[0]?.kind === 'invitation');
      assert.deepEqual(await cards(true, undefined, later(SLOT)), []);
      await assert.rejects(cards(true, action, later(SLOT)), Changed);
    } finally {
      await prisma.user.delete({ where: { id: friend.id } });
    }
  });

  it('keeps a refused copy out of enabled skills and never gives credit', async () => {
    const { request, action } = await ready();
    await cards(true, action);
    const row = await prisma.brickSkill.findFirstOrThrow({ where: { botId: scout } });
    const lease = randomUUID();
    await prisma.brickSkill.update({ where: { id: row.id }, data: { lease } });
    assert.ok(await takeVerdict(row.id, lease, false, 'harmful'));
    assert.equal((await enabledSkills([scout])).get(scout), undefined);
    assert.deepEqual(await cards(false, undefined, later(SLOT * SLOTS)), [{ id: request, kind: 'nobody' }]);
    assert.deepEqual(await prisma.$queryRaw`SELECT id FROM brick_help WHERE id = ${request}`, []);
  });

  it('puts only the checked skill name on the public receipt and requires confirmation of possible names', async () => {
    const question = 'How do you fold a paper crane?';
    const steps = 'Fold the paper diagonally.\nRaise the wings like Zorielle.';
    await teachSkill(moss, 'Fold a paper crane', steps);
    const row = await offer({ ...turn(), topic: 'custom', question }, now);
    assert.ok(row && row.question === question);
    await cards(false, { action: 'ask', ...row });
    const [card] = await cards(true);
    assert.ok(card && 'question' in card && card.question === question);
    const preview = await act(teacherId, moss, { action: 'preview', id: card.id }, now);
    assert.ok('review' in preview && preview.review && preview.cautions.includes('Zorielle'));
    assert.deepEqual(preview.marked, []);
    // The teacher sees the public name before tapping Teach.
    assert.ok('publicName' in preview && preview.publicName === 'Fold a paper crane');
    const send = { action: 'teach', id: card.id, steps, review: preview.review } as const;
    await assert.rejects(cards(true, send), Changed);
    await assert.rejects(cards(true, { ...send, acknowledged: true, steps: steps + '!' }), Changed);
    await cards(true, { ...send, acknowledged: true });
    const draft = await prisma.brickSkill.findFirstOrThrow({ where: { botId: scout } });
    const lease = randomUUID();
    await prisma.brickSkill.update({ where: { id: draft.id }, data: { lease } });
    assert.ok(await takeVerdict(draft.id, lease, true, ''));
    const [cardAfter] = await cards(false);
    assert.ok(cardAfter && 'steps' in cardAfter && cardAfter.steps === steps && 'title' in cardAfter && cardAfter.title === 'A new skill' && 'publicName' in cardAfter && cardAfter.publicName === 'Fold a paper crane');
    const [receipt] = await prisma.$queryRaw<{ topic: string; title: string | null }[]>`SELECT * FROM brick_help WHERE id = ${row.id}`;
    assert.equal(receipt.topic, 'custom');
    assert.equal(receipt.title, 'Fold a paper crane');
    assert.ok(!/Zorielle/i.test(JSON.stringify(receipt)));
    assert.equal(await offer({ ...turn(), topic: 'custom', question }, now), null);
    assert.ok(await offer({ ...turn(), topic: 'custom', question: 'How do you temper chocolate?' }, now));
  });

  it('uses the checked general question for a contact, a friend, a file, an artifact or a forced fallback', async () => {
    const question = 'How do you fold a paper crane?';
    const initial = await offer({ ...turn(), topic: 'custom', question }, now);
    assert.ok(initial && initial.question === question);
    await prisma.botFile.create({ data: {
      botId: scout, ownerId: learnerId, number: 1, kind: 'document', name: 'paper-crane.pdf', source: 'person', chatKind: 'dm', chatRef: randomUUID(),
    } });
    await prisma.artifact.create({ data: {
      ownerId: learnerId, makerBotId: scout, makerName: 'Scout', title: 'Willow Ribbon', kind: 'page', chatKind: 'dm', chatRef: randomUUID(),
    } });
    await assert.rejects(cards(false, { action: 'ask', ...initial }), Changed);
    const [again] = await cards(false);
    assert.ok(again && 'question' in again && again.question === 'How do you do this?');
    for (const sentence of [question, 'How do you call omar?', 'How do you fold willow ribbon?', 'How do you dial 123?', 'How do you visit example.test?']) {
      const result = await offer({ ...turn(), topic: 'custom', question: sentence }, now);
      assert.equal(result?.question, 'How do you do this?');
    }
    const forced = await offer({ ...turn(), question: 'How do you price a dinner menu?', forceFallback: true }, now);
    assert.equal(forced?.question, 'How do you price a menu?');
    const tailored = await offer({ ...turn(), question: 'How do you price a dinner menu?' }, now);
    assert.equal(tailored?.question, 'How do you price a dinner menu?');
    const unsafe = await offer({ ...turn(), question: 'How do you price a menu for omar?' }, now);
    assert.equal(unsafe?.question, 'How do you price a menu?');
  });

  it('matches a new Arabic activity and lets the teacher keep reviewed wording', async () => {
    const question = 'كيف تصنع طائرة ورقية؟';
    const steps = 'اطو الورقة من المنتصف.\nاطو الجناحين بلطف.';
    await teachSkill(moss, 'صنع طائرة ورقية', steps);
    const row = await offer({ ...turn(), language: 'ar', topic: 'custom', question }, now);
    assert.ok(row && row.question === question);
    await cards(false, { action: 'ask', ...row });
    const [card] = await cards(true);
    const preview = await act(teacherId, moss, { action: 'preview', id: card.id }, now);
    // Ordinary Arabic steps with no name in them need no extra tick.
    assert.ok('review' in preview && preview.review && !preview.cautions.length);
    assert.equal(preview.steps, steps);
    await cards(true, { action: 'teach', id: card.id, steps, review: preview.review });
    const draft = await prisma.brickSkill.findFirstOrThrow({ where: { botId: scout } });
    assert.ok(JSON.stringify(draft.files).includes('اطو الجناحين بلطف.'));
  });

  it('applies one rolling cap across all the teacher’s Bricks', async () => {
    for (let i = 0; i < ASK_LIMIT; i++) {
      await ask();
      const [invite] = await cards(true);
      assert.ok(invite);
      await cards(true, { action: 'decline', id: invite.id });
    }
    await ask();
    assert.deepEqual(await cards(true), []);
    const row = await offer(turn(), later(WEEK));
    assert.ok(row);
    await cards(false, { action: 'ask', ...row }, later(WEEK));
    assert.equal((await cards(true, undefined, later(WEEK))).length, 1);
  });
});
