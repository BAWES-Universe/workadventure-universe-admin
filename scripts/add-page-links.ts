/**
 * Run once, after the release that brought lib/page-links.ts, so ordinary links in pages made before it open in a new tab.
 * It needs the database and artifact storage settings Orbit runs with. Safe to run twice.
 *
 *   npx tsx scripts/add-page-links.ts          counts the pages
 *   npx tsx scripts/add-page-links.ts --write  stores them again
 */
import { artifactFiles } from '../lib/artifact-storage';
import { prisma } from '../lib/db';
import { storePagesAgain } from '../lib/page-links-backfill';

const write = process.argv.includes('--write');

storePagesAgain(prisma, artifactFiles, write)
  .then(({ pages, failed }) => {
    console.log(write ? `Stored ${pages - failed} of ${pages} pages again.` : `${pages} pages would be stored again. Nothing was changed.`);
    process.exitCode = failed ? 1 : 0;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : 'unknown');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
