/**
 * Pages made in a shared Brick's team chat, against a real database: the game vouches nobody into that chat, so Orbit counts whoever
 * is on the Brick's team now. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { listChatArtifacts, requireMayOpen } from '@/lib/artifact-service';
import { createBrick } from '@/lib/brick-create';
import { answerInvite, invite, removePerson } from '@/lib/brick-members';
import { keepTeamRoom } from '@/lib/brick-team-room';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);

run('a page made in a team chat, in a real database', () => {
  const ref = `!team-${tag}:chat.test`;
  const chat = { kind: 'dm' as const, ref };
  const ids: Record<string, string> = {};
  const made: string[] = [];
  let universeId = '';
  let botId = '';
  const uuid = (name: string) => `${name}-art-${tag}`;
  const viewer = (name: string) => ({ person: { signedIn: true, identifier: uuid(name) }, inChat: false, chat });
  const page = async (ownerId: string, openScope = 'chat') => {
    const id = randomUUID();
    made.push(id);
    await prisma.artifact.create({ data: { id, ownerId, makerBotId: botId, makerName: 'Social', title: 'Plan', kind: 'page', openScope, chatKind: 'dm', chatRef: ref, latestVersion: 1 } });
    return id;
  };

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);
    for (const name of ['sara', 'omar', 'lina']) ids[name] = (await prisma.user.create({ data: { uuid: uuid(name), email: `${uuid(name)}@example.test`, name } })).id;
    universeId = (await prisma.universe.create({ data: { slug: `art-${tag}`, name: 'Studio', ownerId: ids.sara, members: { create: [{ userId: ids.omar }, { userId: ids.lina }] } } })).id;
    botId = (await createBrick({ ownerId: ids.sara, name: 'Social' })).id;
    await invite(botId, ids.sara, { people: [{ uuid: uuid('omar'), part: 'uses' }] });
    await answerInvite(botId, ids.omar, true);
    await keepTeamRoom(botId, ref);
  });

  afterAll(async () => {
    await prisma.artifact.deleteMany({ where: { id: { in: made } } });
    await prisma.universe.deleteMany({ where: { id: universeId } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    await prisma.$disconnect();
  });

  it('opens for a teammate, not for someone outside the team, and stops at once when they are taken off', async () => {
    const shared = await page(ids.sara);
    const own = await page(ids.sara, 'me');
    await expect(requireMayOpen(shared, viewer('omar'))).resolves.toBeDefined();
    await expect(requireMayOpen(shared, { person: viewer('omar').person, inChat: false })).resolves.toBeDefined();
    await expect(requireMayOpen(shared, viewer('lina'))).rejects.toMatchObject({ code: 'not_found' });
    await expect(requireMayOpen(own, viewer('omar'))).rejects.toMatchObject({ code: 'kept_private' });
    expect((await listChatArtifacts(viewer('omar'))).artifacts.map((one) => one.id)).toEqual([shared]);
    expect((await listChatArtifacts(viewer('lina'))).artifacts).toEqual([]);
    await removePerson(botId, ids.sara, uuid('omar'));
    await expect(requireMayOpen(shared, viewer('omar'))).rejects.toMatchObject({ code: 'not_found' });
    expect((await listChatArtifacts(viewer('omar'))).artifacts).toEqual([]);
  });
});
