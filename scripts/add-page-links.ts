/**
 * Run once, after the release that brought lib/page-links.ts, so ordinary links in pages made before it open in a new tab.
 * It needs the database and artifact storage settings Orbit runs with. Safe to run again. Keep the output of --write: it
 * names every version it stored. It only adds the script, after the doctype, `<html>` and `<head>` tags a file opens with
 * (or at its start): to undo one, take exactly that block out again, or put back the copy the bucket held before.
 *
 * Files are served as never changing, so a browser or cache that already holds a page keeps the old copy.
 *
 *   npx tsx scripts/add-page-links.ts          counts the pages that lack the script
 *   npx tsx scripts/add-page-links.ts --write  stores them again
 */
import { prisma } from '../lib/db';
import { bucketPages, storePagesAgain } from '../lib/page-links-backfill';

async function main() {
  const write = process.argv.includes('--write');
  const pages = bucketPages();
  if (write && !(await pages.refusesStale())) {
    throw new Error('This bucket does not refuse a write over a changed or removed file, so no page was written.');
  }
  const { lacking, stored, already, gone, failed } = await storePagesAgain(prisma, pages, write, (line) => console.log(line));
  console.log(write ? `Stored ${stored} of ${lacking} pages that lacked the script.` : `${lacking} pages lack the script. Nothing was changed.`);
  console.log(`Had it already: ${already}. Gone or changed: ${gone}. Failed: ${failed}.`);
  process.exitCode = failed ? 1 : 0;
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : 'unknown');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
