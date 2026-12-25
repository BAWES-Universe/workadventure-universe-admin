/**
 * The database's own rule that a card's picture goes with its page (migration 20261225220000), whatever writes: an Orbit
 * from before pictures removes or moves a page knowing nothing of them. Runs only with ROLES_DB_TEST=yes and a
 * DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/artifact-picture-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { pictureKeyFor } from '@/lib/artifact-picture';
import { retireFiles } from '@/lib/artifact-service';
import type { ArtifactFiles } from '@/lib/artifact-storage';
import { prisma } from '@/lib/db';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('a card’s picture goes with its page', () => {
  const tag = randomUUID().slice(0, 8);
  const ids: string[] = [];

  /** A page with one version at `file` in its own folder, written the plain way: nothing of the picture code is asked. */
  const made = async (file: string, kind = 'page') => {
    const id = randomUUID();
    ids.push(id);
    const fileKey = `artifacts/${id}/${file}`;
    await prisma.artifact.create({ data: { id, makerBotId: `bot-${tag}`, makerName: 'Brick', title: 'Menu', kind, versions: { create: { number: 1, fileKey, sizeBytes: 1 } } } });
    return { id, fileKey };
  };
  const listed = async (id: string) => (await prisma.artifactRetiredFile.findMany({ where: { key: { startsWith: `artifacts/${id}/` } } })).map((row) => row.key);

  afterAll(async () => {
    await prisma.artifact.deleteMany({ where: { id: { in: ids } } });
    await prisma.artifactRetiredFile.deleteMany({ where: { OR: ids.map((id) => ({ key: { startsWith: `artifacts/${id}/` } })) } });
    await prisma.$disconnect();
  });

  it.each(['v1-0123456789abcdef01234567/index.html', 'v1-0123456789abcdef01234567.html', 'v1-0123456789abcdef01234567/index.svg'])('lists the picture of %s when the page is deleted, under the name Orbit gives it', async (file) => {
    const { id, fileKey } = await made(file);
    await prisma.artifact.delete({ where: { id } });
    expect(await listed(id)).toEqual([pictureKeyFor(fileKey)]);
  });

  it('lists the old picture when the page’s file moves, and nothing for any other change', async () => {
    const { id, fileKey } = await made('v1-aaaa/index.html');
    await prisma.artifactVersion.updateMany({ where: { artifactId: id }, data: { summary: 'Longer hours' } });
    await prisma.artifactVersion.updateMany({ where: { artifactId: id }, data: { fileKey } });
    expect(await listed(id)).toEqual([]);

    await prisma.artifactVersion.updateMany({ where: { artifactId: id }, data: { fileKey: `artifacts/${id}/v1-bbbb/index.html` } });
    expect(await listed(id)).toEqual([pictureKeyFor(fileKey)]);
  });

  it('keeps the picture while another version of the page is at the same address', async () => {
    const { id, fileKey } = await made('v1-aaaa/index.html');
    await prisma.artifactVersion.create({ data: { artifactId: id, number: 2, fileKey, sizeBytes: 1 } });
    await prisma.artifactVersion.deleteMany({ where: { artifactId: id, number: 2 } });
    expect(await listed(id)).toEqual([]);

    await prisma.artifact.delete({ where: { id } });
    expect(await listed(id)).toEqual([pictureKeyFor(fileKey)]);
  });

  it('never stops a delete over a name too long for the list', async () => {
    const id = randomUUID();
    ids.push(id);
    // As long as a file’s address may be, nearly all of it before the second slash: its picture’s name would not fit
    const fileKey = `artifacts/${'a'.repeat(240)}/x.h`;
    await prisma.artifact.create({ data: { id, makerBotId: `bot-${tag}`, makerName: 'Brick', title: 'Menu', kind: 'page', versions: { create: { number: 1, fileKey, sizeBytes: 1 } } } });
    await prisma.artifact.delete({ where: { id } });
    expect(await prisma.artifactVersion.count({ where: { artifactId: id } })).toBe(0);
  });

  it('leaves a current page’s picture where it is when its keeping was never settled, and removes one whose page has gone', async () => {
    const { id, fileKey } = await made('v1-aaaa/index.html');
    const [current, old] = [pictureKeyFor(fileKey), pictureKeyFor(`artifacts/${id}/v0-gone/index.html`)];
    await prisma.libraryPendingFile.createMany({ data: [current, old].map((key) => ({ key, notBefore: new Date(Date.now() - 1000) })) });
    const removed: string[] = [];
    await retireFiles({ files: { remove: async (keys: string[]) => void removed.push(...keys) } as unknown as ArtifactFiles, now: new Date() });
    expect(removed).toContain(old);
    expect(removed).not.toContain(current);
    expect(await prisma.libraryPendingFile.count({ where: { key: { in: [current, old] } } })).toBe(0);
  });

  it('lists nothing for a document, which has no picture', async () => {
    const { id } = await made('v1-aaaa/index.md', 'markdown');
    await prisma.artifact.delete({ where: { id } });
    expect(await listed(id)).toEqual([]);
  });
});
