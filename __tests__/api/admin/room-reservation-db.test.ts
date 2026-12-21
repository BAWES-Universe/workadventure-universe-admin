import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { reserveRoomAddress } from '@/lib/room-wam';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('room address reservations on PostgreSQL', () => {
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => prisma.$disconnect());

  it('rolls back the inserted room if the world was renamed after reading its address', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env, PUBLIC_MAP_STORAGE_URL: 'https://storage.example.test', MAP_STORAGE_API_TOKEN: 'test',
      PLAY_URL: 'https://play.example.test', DEFAULT_DOMAIN: 'play.example.test',
    });
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));
    const owner = await prisma.user.create({ data: { uuid: randomUUID(), name: 'Room test' } });
    try {
      const universe = await prisma.universe.create({ data: { name: 'Test', slug: randomUUID(), ownerId: owner.id } });
      const world = await prisma.world.create({ data: { name: 'Office', slug: 'office', universeId: universe.id } });
      await prisma.world.update({ where: { id: world.id }, data: { slug: 'renamed' } });

      const data = { name: 'Lounge', slug: 'lounge', worldId: world.id, mapUrl: 'https://maps.example.test/new.tmj' };
      let insertedId: string | undefined;
      await expect(reserveRoomAddress(prisma, universe.slug, world.slug, data.slug, async tx => {
        const room = await tx.room.create({ data });
        insertedId = room.id;
        return room;
      })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('world address changed') });

      expect(insertedId).toBeTruthy();
      expect(fetch).not.toHaveBeenCalled();
      expect(await prisma.room.findUnique({ where: { id: insertedId } })).toBeNull();

      // A retry with the current address can use the same unique (worldId, slug).
      const retry = await reserveRoomAddress(prisma, universe.slug, 'renamed', data.slug, tx => tx.room.create({ data }));
      expect(await prisma.room.findUnique({ where: { id: retry.id } })).toMatchObject(data);
    } finally {
      // The test owner's universe, world and any leftover rooms cascade on deletion.
      await prisma.user.delete({ where: { id: owner.id } });
    }
  });
});
