/**
 * The rooms a Brick may show (lib/brick-places.ts) against a real database: which universes are looked in, by words and
 * by address, and which rooms come with a picture. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated
 * throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest -i __tests__/api/bot-places-db.test.ts
 */
import { randomUUID } from 'node:crypto';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { findPlaces } from '@/lib/brick-places';
import { startVisit } from '@/lib/brick-visit';
import { placeBrick } from '@/lib/brick-home';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const BASE = 'http://play.workadventure.localhost';
const PREVIEW = `https://cdn.example.test/${tag}.png`;
const MAP = `https://maps.example.test/${tag}.tmj`;

let sara = '';
let host = '';
let brickId = '';
let templateId = '';
const universes: string[] = [];

/** A universe of the host's with one public room, made from the template, and one private room. */
async function universe(key: string) {
  const made = await prisma.universe.create({ data: { slug: `${key}-${tag}`, name: `${key} ${tag}`, ownerId: host, allowVisitingBricks: true } });
  universes.push(made.id);
  const world = await prisma.world.create({ data: { universeId: made.id, slug: 'hq', name: 'HQ' } });
  await prisma.room.create({ data: { worldId: world.id, slug: 'lounge', name: 'Lounge', templateMapId: templateId, mapUrl: MAP } });
  await prisma.room.create({ data: { worldId: world.id, slug: 'vault', name: 'Vault', isPublic: false } });
  return { id: made.id, roomUrl: `${BASE}/@/${made.slug}/hq/lounge` };
}

run('rooms a Brick may show, in a real database', () => {
  let first = { id: '', roomUrl: '' };
  let other = { id: '', roomUrl: '' };
  const saraUuid = `sara-places-${tag}`;
  const names = async (ask: { query?: string; roomUrl?: string }) => (await findPlaces(brickId, saraUuid, { ...ask, signedIn: true }))!.map((place) => `${place.universe}/${place.room}`);

  beforeAll(async () => {
    sara = (await prisma.user.create({ data: { uuid: saraUuid, email: `${saraUuid}@example.test`, name: 'sara' } })).id;
    host = (await prisma.user.create({ data: { uuid: `host-places-${tag}`, email: `host-places-${tag}@example.test`, name: 'host' } })).id;
    const category = await prisma.roomTemplateCategory.create({ data: { slug: `cat-${tag}`, name: 'Cat' } });
    const template = await prisma.roomTemplate.create({ data: { categoryId: category.id, slug: `tpl-${tag}`, name: 'Office' } });
    templateId = (await prisma.roomTemplateMap.create({ data: { templateId: template.id, slug: `map-${tag}`, name: 'Small', mapUrl: MAP, previewImageUrl: PREVIEW } })).id;
    first = await universe('first');
    other = await universe('other');
    brickId = (await createBrick({ ownerId: sara, name: 'Melody' })).id;
  });

  afterAll(async () => {
    await prisma.universe.deleteMany({ where: { id: { in: universes } } });
    await prisma.roomTemplateCategory.deleteMany({ where: { slug: `cat-${tag}` } });
    await prisma.user.deleteMany({ where: { id: { in: [sara, host] } } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.brickVisit.deleteMany({ where: { botId: brickId } });
    await prisma.brickHome.deleteMany({ where: { botId: brickId } });
    await prisma.room.updateMany({ where: { world: { universeId: { in: universes } }, slug: 'lounge' }, data: { mapUrl: MAP } });
  });

  it('looks where the Brick walks, by words and by address, and nowhere else', async () => {
    expect(await names({ query: 'lounge' })).toEqual([]);
    expect(await names({ roomUrl: first.roomUrl })).toEqual([]);
    await startVisit(brickId, sara, first.roomUrl);
    expect(await names({ query: 'LOUNGE first' })).toEqual([`first ${tag}/Lounge`]);
    expect(await names({ roomUrl: first.roomUrl, query: 'no such words' })).toEqual([`first ${tag}/Lounge`]);
    expect(await names({ roomUrl: other.roomUrl })).toEqual([]);
  });

  it('forgets a visit that has run out', async () => {
    await startVisit(brickId, sara, first.roomUrl);
    await prisma.brickVisit.updateMany({ where: { botId: brickId }, data: { seenAt: new Date(0) } });
    expect(await names({ query: 'lounge' })).toEqual([]);
  });

  it('forgets a home whose placer may no longer manage bots there', async () => {
    const world = await prisma.world.findFirstOrThrow({ where: { universeId: first.id } });
    await prisma.universe.update({ where: { id: first.id }, data: { ownerId: sara } });
    await placeBrick({ brickId, ownerId: sara, roomUrl: first.roomUrl });
    expect(await prisma.brickHome.count({ where: { botId: brickId } })).toBe(1);
    await prisma.universe.update({ where: { id: first.id }, data: { ownerId: host } });
    await prisma.worldMember.deleteMany({ where: { worldId: world.id, userId: sara } });
    expect(await names({ query: 'lounge' })).toEqual([]);
  });

  it('finds the room the person may enter behind more rooms they may not than one read takes', async () => {
    await startVisit(brickId, sara, first.roomUrl);
    const world = await prisma.world.findFirstOrThrow({ where: { universeId: first.id } });
    const many = (prefix: string, isPublic: boolean) =>
      prisma.room.createMany({
        data: Array.from({ length: 500 }, (_, i) => {
          const number = String(i).padStart(3, '0');
          return { worldId: world.id, slug: `${prefix}-${number}`, name: `${prefix} ${number}`, isPublic };
        }),
      });
    try {
      await many('Aaa', false);
      expect(await names({ query: 'first' })).toEqual([`first ${tag}/Lounge`]);
      // And behind more open rooms than that, the one asked for by its own name still comes first
      await many('Abc hall', true);
      await prisma.room.create({ data: { worldId: world.id, slug: 'hall', name: 'Hall' } });
      expect((await names({ query: 'hall' }))[0]).toBe(`first ${tag}/Hall`);
    } finally {
      await prisma.room.deleteMany({ where: { worldId: world.id, slug: { notIn: ['lounge', 'vault'] } } });
    }
  });

  it('leaves out a universe the person is banned from', async () => {
    await startVisit(brickId, sara, first.roomUrl);
    const ban = await prisma.ban.create({ data: { userId: sara, universeId: first.id } });
    try {
      expect(await names({ query: 'lounge' })).toEqual([]);
      expect(await names({ roomUrl: first.roomUrl })).toEqual([]);
    } finally {
      await prisma.ban.delete({ where: { id: ban.id } });
    }
  });

  it('shows a room open to chosen roles only to someone its door lets in', async () => {
    await startVisit(brickId, sara, first.roomUrl);
    const world = await prisma.world.findFirstOrThrow({ where: { universeId: first.id } });
    const usher = await prisma.role.create({ data: { universeId: first.id, key: 'usher', name: 'Usher', position: 11 } });
    await prisma.room.create({ data: { worldId: world.id, slug: 'studio', name: 'Studio', isPublic: false, enterRoleIds: [usher.id] } });
    const member = await prisma.worldMember.create({ data: { worldId: world.id, userId: sara, tags: ['editor', 'member'] } });
    try {
      // A member, even an editor, without the role is told neither by words nor by address
      expect(await names({ query: 'studio' })).toEqual([]);
      expect(await names({ roomUrl: first.roomUrl.replace('/lounge', '/studio') })).toEqual([]);
      await prisma.worldMember.update({ where: { id: member.id }, data: { tags: ['member', 'usher'] } });
      expect(await names({ query: 'studio' })).toEqual([`first ${tag}/Studio`]);
    } finally {
      await prisma.worldMember.delete({ where: { id: member.id } });
      await prisma.room.deleteMany({ where: { worldId: world.id, slug: 'studio' } });
      await prisma.role.delete({ where: { id: usher.id } });
    }
  });

  it("gives a template's picture only while the room still uses that template's map", async () => {
    await startVisit(brickId, sara, first.roomUrl);
    const picture = async () => (await findPlaces(brickId, saraUuid, { query: 'lounge', signedIn: true }))![0].pictureUrl;
    expect(await picture()).toBe(PREVIEW);
    await prisma.room.updateMany({ where: { world: { universeId: first.id }, slug: 'lounge' }, data: { mapUrl: 'https://own.example.test/map.tmj' } });
    expect(await picture()).toBeUndefined();
  });
});
