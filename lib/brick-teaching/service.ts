import { randomUUID } from 'node:crypto';
import type { BrickTeachingInvite as Invite, BrickTeachingRequest as Request, Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { addUniverseSkill, MAX_SKILLS } from '@/lib/brick-skills';
import {
  type Db, type Brick, allowsTeaching, alreadyKnows, atLimit, brick, canMeet, checkedQuestion, credit, lock, muted, shortlist,
} from './access';
import {
  type Action, type Turn, SLOT, SLOTS, cautions, digest, fromTurn, incoming, label, hardMarks, match, original, publicName, topicIn,
} from './rules';

export class Changed extends Error {}
const changed = (): never => { throw new Changed(); };
const language = (request: Request) => /\p{Script=Arabic}/u.test(request.question) ? 'ar' : 'en';
const until = (request: Request) => (request.startedAt ?? request.createdAt).getTime() + SLOT * SLOTS;
const offerCard = (r: Request) => ({ id: r.id, kind: 'offer', question: r.question });

/** The only entry is a service-authenticated direct turn. The deduplication key is independent of the topic. */
export async function offer(input: Turn, now = new Date()) {
  const parsed = fromTurn.safeParse(input);
  if (!parsed.success) return null;
  const { botId, userUuid, requestId, topic, language } = parsed.data;
  const owner = await prisma.bot.findFirst({
    where: { id: botId, owner: { uuid: userUuid, isGuest: false }, enabled: true, deletedAt: null, roomId: null },
    select: { id: true, ownerId: true },
  });
  if (!owner?.ownerId) return null;
  const ownerId = owner.ownerId;
  if (!topicIn(topic)) {
    // Universe's own released skills come from the normal list and are never sent to friends.
    if (!await prisma.brickSkill.findFirst({ where: { botId, name: topic, status: 'added' } })) {
      await addUniverseSkill(botId, topic, language);
    }
    return null;
  }
  const eventHash = digest(requestId);
  return prisma.$transaction(async db => {
    await lock(db, `teach-offer:${botId}:${eventHash}`);
    if (!await allowsTeaching(db, botId)) return null;
    const question = await checkedQuestion(db, ownerId, topic, language, input.forceFallback ? undefined : input.question);
    if (await alreadyKnows(db, botId, topic, question)) return null;
    if (await db.brickTeachingRequest.findUnique({ where: { learnerId_eventHash: { learnerId: botId, eventHash } } })) return null;
    const row = await db.brickTeachingRequest.create({
      data: { learnerId: botId, eventHash, topic, question, createdAt: now },
    });
    return { id: row.id, question: row.question };
  });
}

async function ask(db: Db, owner: Brick, action: Extract<Action, { action: 'ask' | 'without' }>, now: Date) {
  const row = await db.brickTeachingRequest.findFirst({ where: { id: action.id, learnerId: owner.id, state: 'offer', dismissed: false } });
  if (!row || !topicIn(row.topic)) return changed();
  if (action.action === 'without') {
    await db.brickTeachingRequest.update({ where: { id: row.id }, data: { dismissed: true, state: 'closed' } });
    return;
  }
  if (until(row) <= +now || row.question !== action.question || row.question !== await checkedQuestion(db, owner.ownerId, row.topic, language(row), row.question)) return changed();
  if (!await allowsTeaching(db, owner.id) || await alreadyKnows(db, owner.id, row.topic, row.question)) return changed();
  const choices = await shortlist(db, owner, row.topic, row.question, now, SLOTS);
  // Candidate two is just a reservation, never visible or charged before its slot. Even an empty shortlist waits the same time.
  await db.brickTeachingRequest.update({
    where: { id: row.id },
    data: {
      state: 'waiting', startedAt: now,
      invites: { create: choices.map((pick, i) => ({
        ...pick, startsAt: new Date(+now + i * SLOT), endsAt: new Date(+now + (i + 1) * SLOT),
      })) },
    },
  });
}

type Pending = Invite & { request: Request };
async function ready(db: Db, invite: Pending, owner: Brick, now: Date, sending = false) {
  const { request, teacherId, personId, skillId, answer, startsAt, endsAt } = invite;
  if (request.state !== 'waiting' || answer !== null || startsAt > now || endsAt <= now || !topicIn(request.topic)) return null;
  if (teacherId !== owner.id || owner.ownerId !== personId) return null;
  const learner = await brick(db, request.learnerId);
  if (!learner || !await canMeet(db, learner, owner, sending)) return null;
  if (await muted(db, personId) || await alreadyKnows(db, learner.id, request.topic, request.question)) return null;
  if (request.question !== await checkedQuestion(db, learner.ownerId, request.topic, language(request), request.question)) return null;
  const skill = await db.brickSkill.findFirst({ where: { id: skillId, botId: teacherId } });
  const steps = skill && original(skill);
  if (!skill || !steps || !match(request.topic, skill, request.question)) return null;
  return {
    topic: request.topic, learner, steps, shown: publicName(request.topic, skill.title),
    taughtAt: skill.createdAt.toISOString(), version: skill.updatedAt.toISOString(),
  };
}

async function invitation(db: Db, invite: Pending, owner: Brick, now: Date) {
  // Serialize the weekly allowance across every Brick belonging to this teacher.
  await lock(db, `teach-person:${owner.ownerId}`);
  const fresh = await db.brickTeachingInvite.findUnique({ where: { id: invite.id }, include: { request: true } });
  if (!fresh) return null;
  const details = await ready(db, fresh, owner, now);
  if (!details) return null;
  if (fresh.askedAt === null) {
    if (await atLimit(db, owner.ownerId, now)) return null;
    await db.brickTeachingInvite.update({ where: { id: fresh.id }, data: { askedAt: now } });
  }
  const { learner, topic, taughtAt } = details;
  return {
    kind: 'invitation', id: invite.id, person: learner.person, learner: learner.name,
    title: label(topic, language(fresh.request), fresh.request.question), taughtAt, question: fresh.request.question,
  };
}

type Answer = Extract<Action, { action: 'preview' | 'teach' | 'decline' | 'never' }>;
async function answer(db: Db, owner: Brick, action: Answer, now: Date) {
  await lock(db, `teach-person:${owner.ownerId}`);
  const invite = await db.brickTeachingInvite.findFirst({
    where: { id: action.id, teacherId: owner.id, personId: owner.ownerId, askedAt: { not: null } }, include: { request: true },
  });
  if (!invite) return changed();
  if (action.action === 'never' || action.action === 'decline') {
    if (action.action === 'never') {
      await db.brickTeachingMute.upsert({ where: { userId: owner.ownerId }, update: {}, create: { userId: owner.ownerId } });
    }
    await db.brickTeachingInvite.updateMany({
      where: { personId: owner.ownerId, ...(action.action === 'never' ? {} : { id: invite.id }), answer: null },
      data: { answer: 'declined', digest: null, review: null },
    });
    return;
  }
  const details = await ready(db, invite, owner, now, action.action === 'teach');
  if (!details) return changed();
  const { topic, learner, version, shown } = details;
  const steps = action.steps ?? details.steps;
  const marked = hardMarks(steps);
  const uncertain = cautions(steps);
  // Preview only prepares bytes. Teach independently checks the same bytes and requires acknowledgement.
  const checked = !marked.length && incoming(topic, steps, invite.request.question, action.action === 'preview' || !!action.acknowledged);
  const proof = digest(invite.id, invite.skillId, version, invite.request.question, steps);
  if (action.action === 'preview') {
    const review = checked ? randomUUID() : null;
    await db.brickTeachingInvite.update({ where: { id: invite.id }, data: { review, digest: review ? proof : null } });
    return { steps, review, cautions: uncertain, marked: !checked && !marked.length ? [steps] : marked, publicName: shown };
  }
  if (!checked || (uncertain.length && !action.acknowledged) || invite.review !== action.review || invite.digest !== proof) return changed();
  const { name, title, description, files } = checked;
  // Claim first, inside the same transaction as the copy. A second tap or late reply never starts another paid check.
  const draftId = randomUUID();
  const won = await db.brickTeachingRequest.updateMany({
    where: { id: invite.requestId, state: 'waiting' }, data: { state: 'checking', draftId },
  });
  if (!won.count) return changed();
  // Same source, parser, billed claim/check worker, and third-party limits as a file. There are no attachments.
  // lookAt would remove a draft the owner may be reviewing, so don't call its destructive replacement path.
  await db.brickSkill.create({ data: {
    id: draftId, botId: learner.id, name, title, description, source: 'file', status: 'checking',
    files: files as unknown as Prisma.InputJsonValue,
  } });
  await db.brickTeachingInvite.update({ where: { id: invite.id }, data: { answer: 'sent', review: null, digest: proof, publicName: shown } });
}

async function progress(db: Db, row: Request, learner: Brick, now: Date) {
  if (!topicIn(row.topic)) return null;
  const id = row.id;
  const waiting = () => ({ id, kind: +now < until(row) ? 'waiting' : 'nobody' });
  if (row.state === 'offer') {
    if (+now >= until(row) || !await allowsTeaching(db, learner.id) || await alreadyKnows(db, learner.id, row.topic, row.question)) return null;
    const question = await checkedQuestion(db, learner.ownerId, row.topic, language(row), row.question);
    if (question !== row.question) await db.brickTeachingRequest.update({ where: { id }, data: { question } });
    return offerCard({ ...row, question });
  }
  if (!row.draftId) return waiting();
  const sent = await db.brickTeachingInvite.findFirst({ where: { requestId: id, answer: 'sent' } });
  const teacher = sent?.teacherId && await brick(db, sent.teacherId);
  if (!sent || !teacher || teacher.ownerId !== sent.personId || !await canMeet(db, learner, teacher)) return row.state === 'learned' ? null : waiting();
  const draft = await db.brickSkill.findFirst({ where: { id: row.draftId, source: 'file', botId: learner.id, programs: 0 } });
  if (!draft || !['checked', 'added'].includes(draft.status)) return row.state === 'learned' ? null : waiting();
  const file = Array.isArray(draft.files) && draft.files.length === 1 ? draft.files[0] : null;
  const body = file && typeof file === 'object' && 'text' in file && typeof file.text === 'string' ? file.text : null;
  if (!body) return null;
  const steps = body.split('\n\n').slice(2).join('\n\n').trim();
  const checked = incoming(row.topic, steps, row.question, true);
  if (!checked || checked.files[0].text !== body) return null;
  if (row.state === 'checking') {
    // Unlike an explicit Add from Skills, this path must never replace a same-name skill.
    if (draft.status === 'checked') {
      if (await alreadyKnows(db, learner.id, row.topic, row.question)) return waiting();
      if (await db.brickSkill.count({ where: { botId: learner.id, status: 'added' } }) >= MAX_SKILLS) return waiting();
      const added = await db.brickSkill.updateMany({
        where: { id: draft.id, botId: learner.id, status: 'checked' },
        data: { status: 'added', on: true, createdAt: now },
      });
      if (!added.count) return waiting();
    }
    await db.$executeRaw`INSERT INTO brick_help(id, bot_id, giver_id, learner_id, kind, topic, title)
      VALUES (${id}, ${teacher.id}, ${learner.ownerId}, ${learner.id}, 'skill', ${row.topic}, ${sent.publicName}) ON CONFLICT DO NOTHING`;
    await db.brickTeachingRequest.update({ where: { id }, data: { state: 'learned' } });
  }
  // Withdrawal retires this request for thanks. Do not offer to thank twice.
  const [receipt] = await db.$queryRaw<{ thanked: boolean }[]>`
    SELECT thanked_at IS NOT NULL AS thanked FROM brick_help
    WHERE id = ${id} AND bot_id = ${teacher.id} AND giver_id = ${learner.ownerId} AND revoked_at IS NULL`;
  if (!receipt) return null;
  return {
    id, kind: 'learned', teacher: teacher.name, teacherId: teacher.id, person: teacher.person,
    title: label(row.topic, language(row)), ...(sent.publicName ? { publicName: sent.publicName } : {}), steps, helpId: id, thanked: receipt.thanked,
  };
}

async function inbox(db: Db, owner: Brick, now: Date) {
  const cards = [];
  const mine = await db.brickTeachingRequest.findMany({
    where: { learnerId: owner.id, dismissed: false }, orderBy: { createdAt: 'asc' },
  });
  for (const row of mine) {
    const card = await progress(db, row, owner, now);
    if (card) cards.push(card);
  }
  const invites = await db.brickTeachingInvite.findMany({
    where: { teacherId: owner.id, personId: owner.ownerId, dismissed: false, OR: [
      { answer: null, startsAt: { lte: now }, endsAt: { gt: now }, request: { state: 'waiting' } },
      { answer: 'sent', request: { state: 'learned' } },
    ] },
    orderBy: { startsAt: 'asc' }, include: { request: true },
  });
  for (const invite of invites) {
    if (invite.answer !== 'sent') {
      const card = await invitation(db, invite, owner, now);
      if (card) cards.push(card);
      continue;
    }
    const { topic, learnerId, id } = invite.request;
    const learner = await brick(db, learnerId);
    if (!learner || !topicIn(topic) || !await canMeet(db, learner, owner)) continue;
    const totals = await credit(db, owner, id);
    if (totals.credited) cards.push({
      id: invite.id, kind: 'credited', person: learner.person, learner: learner.name,
      title: label(topic, language(invite.request)), ...(invite.publicName ? { publicName: invite.publicName } : {}),
      brickThanks: totals.brick, personThanks: totals.person,
    });
  }
  return { cards };
}

/** The session identifies the person. Every mutation also binds the object to this specific live Brick. */
export async function act(userId: string, botId: string, action: Action, now = new Date()) {
  return prisma.$transaction(async db => {
    const owner = await brick(db, botId);
    if (!owner || owner.ownerId !== userId) return changed();
    await lock(db, `teach-inbox:${owner.id}`);
    if (action.action !== 'inbox') {
      await lock(db, `teach-action:${action.id}`);
      if (action.action === 'ask' || action.action === 'without') await ask(db, owner, action, now);
      else if (action.action === 'dismiss') {
        await db.brickTeachingInvite.updateMany({ where: { id: action.id, teacherId: botId, answer: 'sent' }, data: { dismissed: true } });
        await db.brickTeachingRequest.updateMany({ where: { id: action.id, learnerId: botId }, data: { dismissed: true } });
      } else {
        const preview = await answer(db, owner, action, now);
        if (preview) return preview;
      }
    }
    return inbox(db, owner, now);
  });
}
