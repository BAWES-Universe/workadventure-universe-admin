import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { forViewer } from '@/lib/brick-page/read';
import { change } from '@/lib/brick-page/write';
import { decide, offers, receipt } from '@/lib/brick-thanks/service';

// Existing meeting in a room that has gone. No room or chat server needed for this database test.
jest.mock('@/lib/brick-met', () => ({ isTakenOff: async () => false, standingMeeting: async () => ({ place: null }) }));
jest.mock('@/lib/brick-visit', () => ({ whereIsBrick: async () => null }));
jest.mock('@/lib/brick-page/work', () => ({ workFor: async () => [] }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
run('two people and two Bricks, using the migrated database', () => {
  const ownerUuid = randomUUID();
  const guestUuid = randomUUID();
  const chatId = randomUUID();
  const roomId = randomUUID();
  const artifactId = randomUUID();
  let owner = '';
  let visitor = '';
  let botId = '';
  let learnerId = '';

  beforeAll(async () => {
    owner = (await prisma.user.create({ data: { name: 'Sky', uuid: ownerUuid } })).id;
    visitor = (await prisma.user.create({ data: { name: 'River', uuid: guestUuid, matrixChatId: chatId } })).id;
    botId = (await prisma.bot.create({ data: { ownerId: owner, name: 'Moss' } })).id;
    learnerId = (await prisma.bot.create({ data: { ownerId: visitor, name: 'Scout' } })).id;
    await prisma.artifact.create({
      data: {
        id: artifactId, ownerId: visitor, makerBotId: botId, makerName: 'Moss', title: 'Private draft', kind: 'svg',
        chatKind: 'dm', chatRef: roomId, openScope: 'me',
        versions: { create: { number: 1, askedById: visitor, fileKey: randomUUID(), sizeBytes: 1 } },
      },
    });
  });
  afterAll(async () => {
    await prisma.artifact.deleteMany({ where: { id: artifactId } });
    await prisma.user.deleteMany({ where: { uuid: { in: [ownerUuid, guestUuid] } } });
    await prisma.$disconnect();
  });

  it('delivers once, rejects stale and wrong-person taps, hides, restores and withdraws on both views', async () => {
    const event = { artifactId, botId, roomId, chatId, version: 1 };
    expect(await prisma.$executeRaw(receipt(event))).toBe(1);
    expect(await prisma.$executeRaw(receipt(event))).toBe(0);
    const [row] = await offers(visitor, botId);
    expect(row).toEqual({ id: expect.any(String), kind: 'svg', artifactId, brick: 'Moss', owner: 'Sky', person: 'River', thanked: false });
    const tap = { id: row.id, action: 'thank', preview: { brick: row.brick, owner: row.owner, person: row.person } } as const;
    expect(await decide(owner, tap)).toBe(false);
    await prisma.bot.update({ where: { id: botId }, data: { name: 'Pip' } });
    expect(await decide(visitor, tap)).toBe(false);
    const current = { ...tap, preview: { ...tap.preview, brick: 'Pip' } };
    expect(await decide(visitor, current)).toBe(true);
    expect(await decide(visitor, current)).toBe(false);
    const page = () => forViewer(visitor).page(botId);
    const person = () => forViewer(visitor).person(ownerUuid);
    expect((await page())?.helped[0].person).toBe('River');
    expect((await person()).helped[0].brick).toBe('Pip');
    expect(JSON.stringify(await page())).not.toContain('Private draft');
    expect(await change(owner, { id: botId, lineId: row.id, hidden: true })).toBe(true);
    expect(await page()).toMatchObject({ thanks: 1, helped: [] });
    expect(await person()).toMatchObject({ thanks: 1, people: 1, helped: [] });
    expect(await change(owner, { id: botId, lineId: row.id, hidden: false })).toBe(true);
    expect((await person()).helped).toHaveLength(1);
    expect(await decide(visitor, { id: row.id, action: 'undo' })).toBe(true);
    expect(await decide(visitor, current)).toBe(false);
    expect(await page()).toBeNull();
    expect((await person()).thanks).toBe(0);
  });

  it('keeps the subject of an open-ended lesson private on both pages', async () => {
    const id = randomUUID();
    const add = (topic: string) => prisma.brickHelp.create({ data: { id, botId, giverId: visitor, learnerId, kind: 'skill', topic } });
    await expect(add('A private question')).rejects.toThrow();
    await add('custom');
    try {
      expect(await decide(visitor, { id, action: 'thank' })).toBe(true);
      expect((await forViewer(visitor).page(botId))?.skills).toEqual([{ id: 'taught:custom', topic: 'custom', taught: 1 }]);
      expect((await forViewer(visitor).person(ownerUuid)).helped).toMatchObject([{ id, topic: 'custom' }]);
    } finally {
      await prisma.brickHelp.delete({ where: { id } });
    }
  });

  it('an installed copy contributes to both skill lists, then a block and deletion remove the relationship', async () => {
    const id = randomUUID();
    await prisma.brickHelp.create({ data: { id, botId, giverId: visitor, learnerId, kind: 'skill', topic: 'price-menu' } });
    expect(await decide(visitor, { id, action: 'thank' })).toBe(true);
    expect((await forViewer(visitor).page(botId))?.skills[0].taught).toBe(1);
    expect((await forViewer(owner).page(learnerId))?.skills[0].from).toBeDefined();
    await change(owner, { id: botId, lineId: 'taught:price-menu', hidden: true });
    expect((await forViewer(visitor).page(botId))?.skills).toEqual([]);
    await prisma.playerBlock.create({ data: { blockerId: owner, blockedId: visitor } });
    expect(await forViewer(visitor).page(botId)).toBeNull();
    expect((await forViewer(owner).person(ownerUuid)).thanks).toBe(0);
    await prisma.bot.delete({ where: { id: learnerId } });
    expect(await prisma.brickHelp.findUnique({ where: { id } })).toBeNull();
  });
});
