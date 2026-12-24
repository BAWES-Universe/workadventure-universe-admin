import type { PrismaClient } from '@prisma/client';
import type { ArtifactFiles } from '@/lib/artifact-storage';

/**
 * Pages stored before lib/page-links.ts have no script for their links. Reading a page and storing it again adds it:
 * what was written is unchanged, and a page that has it already gets it once. `write` false only counts.
 */
export async function storePagesAgain(db: Pick<PrismaClient, 'artifactVersion'>, files: Pick<ArtifactFiles, 'get' | 'put'>, write: boolean): Promise<{ pages: number; failed: number }> {
  let pages = 0;
  let failed = 0;
  let after: string | undefined;
  for (;;) {
    const rows = await db.artifactVersion.findMany({
      where: { artifact: { kind: { in: ['app', 'page'] } }, ...(after ? { id: { gt: after } } : {}) },
      select: { id: true, fileKey: true },
      orderBy: { id: 'asc' },
      take: 200,
    });
    if (rows.length === 0) return { pages, failed };
    for (const { fileKey } of rows) {
      pages++;
      if (!write) continue;
      try {
        await files.put(fileKey, await files.get(fileKey), 'text/html; charset=utf-8');
      } catch (error) {
        failed++;
        console.error('A page could not be stored again:', error instanceof Error ? error.message : 'unknown');
      }
    }
    after = rows[rows.length - 1].id;
  }
}
