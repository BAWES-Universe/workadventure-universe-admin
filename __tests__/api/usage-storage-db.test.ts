/** ROLES_DB_TEST=yes, migrated throwaway PostgreSQL only. */
import { randomUUID } from 'node:crypto';
import { createBrick } from '@/lib/brick-create';
import { prisma } from '@/lib/db';
import { memberUsage } from '@/lib/meter-usage';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const now = new Date();
const earlier = new Date(now.getTime() - 1);
const owners: string[] = [];
async function owner() {
  const id = randomUUID();
  await prisma.user.create({ data: { id, uuid: id, email: `${id}@example.test` } });
  owners.push(id);
  return id;
}

run('Usage storage, read only and scoped to the signed-in person', () => {
  afterAll(async () => {
    await prisma.meterEvent.deleteMany({ where: { personId: { in: owners } } });
    await prisma.ownedResult.deleteMany({ where: { ownerId: { in: owners } } });
    await prisma.user.deleteMany({ where: { id: { in: owners } } });
  });

  it('reconciles the same latest level per Brick across payers, including unattributed and inconsistent readings', async () => {
    const [me, other] = await Promise.all([owner(), owner()]);
    const resting = await createBrick({ ownerId: me, name: 'Test A' });
    const packed = await createBrick({ ownerId: me, name: 'Test B' });
    const foreign = await createBrick({ ownerId: other, name: 'Private' });
    await prisma.brickComputer.createMany({ data: [
      { botId: resting.id, machine: 'resting' }, { botId: packed.id, machine: 'cold' },
    ] });
    const level = (personId: string, botId: string, payerKind: string, quantity: number, machineBytes: number, copyBytes: number, occurredAt = now) => ({
      eventId: randomUUID(), personId, personKey: `person:${personId}`, botId, payerKind, kind: 'stored_bytes',
      pool: 'computer', unit: 'byte', basis: 'estimated', quantity, occurredAt, detail: { machineBytes, copyBytes },
    });
    await prisma.meterEvent.createMany({ data: [
      level(me, resting.id, 'person', 5000, 4000, 1000, earlier),
      level(me, packed.id, 'person', 40, 0, 40),
      level(me, resting.id, 'universe', 110, 100, 10),
      level(me, foreign.id, 'unknown', 7, 0, 2),
      level(other, foreign.id, 'universe', 200, 100, 100),
    ] });
    const before = await prisma.meterEvent.findMany({ where: { personId: me }, orderBy: { id: 'asc' } });
    const usage = await memberUsage(me, now);
    expect(usage.storage).toEqual({ bytes: 157 });
    expect(usage).toMatchObject({ computerStorage: [
      { id: resting.id, name: resting.name, bytes: 110, payer: 'universe', state: 'resting', machineBytes: 100, copyBytes: 10 },
      { id: packed.id, bytes: 40, payer: 'person', state: 'cold', machineBytes: 0, copyBytes: 40 },
      { id: null, name: null, bytes: 7, payer: 'unknown', state: null, machineBytes: null, copyBytes: null },
    ] });
    expect(JSON.stringify(usage)).not.toContain(foreign.id);
    expect(await prisma.meterEvent.findMany({ where: { personId: me }, orderBy: { id: 'asc' } })).toEqual(before);
    await prisma.brickComputer.update({ where: { botId: resting.id }, data: { machine: 'cold' } });
    expect((await memberUsage(me, now))).toMatchObject({ storage: { bytes: 157 }, computerStorage:
      expect.arrayContaining([expect.objectContaining({ id: resting.id, machineBytes: null, copyBytes: null, state: null })]) });
  });

  it('separates live files, retained results and all page versions with media, even with no computer', async () => {
    const [me, other] = await Promise.all([owner(), owner()]);
    const a = await createBrick({ ownerId: me, name: 'Test A' });
    const b = await createBrick({ ownerId: me, name: 'Test B' });
    const file = { botId: a.id, ownerId: me, name: 'test', kind: 'document', source: 'person', chatKind: 'dm', chatRef: 'test', bucket: 'test', fileId: 'test' };
    await prisma.botFile.createMany({ data: [
      { ...file, number: 1, sizeBytes: 20 }, { ...file, number: 2, sizeBytes: null, source: 'bot' },
      { ...file, number: 3, sizeBytes: 400, expiresAt: earlier }, { ...file, number: 4, sizeBytes: 400, ownerId: other },
      { ...file, number: 5, sizeBytes: 400, fileId: null },
    ] });
    const result = { ownerId: me, sourceKind: 'computer_job', sourceId: randomUUID(), makerBotId: a.id, makerName: 'old',
      name: 'test', contentType: 'text/plain', sizeBytes: 10, sha256: 'x', storageKey: randomUUID() };
    await prisma.ownedResult.create({ data: result });
    const page = await prisma.artifact.create({ data: {
      ownerId: me, makerBotId: b.id, makerName: 'old', title: 'test', kind: 'page', latestVersion: 2, publishedVersion: 1,
      versions: { create: [
        { number: 1, fileKey: randomUUID(), sizeBytes: 35, media: [{ sizeBytes: 3 }, { sizeBytes: 2 }] },
        { number: 2, fileKey: randomUUID(), sizeBytes: 5 },
      ] },
    } });
    const inventory = [
      { id: b.id, bytes: 45, pageBytes: 45, chatBytes: 0, resultBytes: 0, unknown: false },
      { id: a.id, bytes: 30, pageBytes: 0, chatBytes: 20, resultBytes: 10, unknown: true },
    ];
    expect(await memberUsage(me, now)).toMatchObject({ storage: null, fileInventory: inventory });
    await prisma.artifact.update({ where: { id: page.id }, data: { publishedVersion: null } });
    expect(await memberUsage(me, now)).toMatchObject({ fileInventory: inventory });
    await prisma.ownedResult.delete({ where: { storageKey: result.storageKey } });
    expect(await memberUsage(me, now)).toMatchObject({ fileInventory: [inventory[0], { ...inventory[1], bytes: 20, resultBytes: 0 }] });
  });
});
