/** Run only while traffic and background workers are stopped. See docs/SAVED-COPY-RELEASE.md. */
import { restoreLegacySavedCopies } from '@/lib/agent37/saved-copies';
import { prisma } from '@/lib/db';

restoreLegacySavedCopies()
  .then((count) => console.log(`Restored and verified ${count} saved copies for older readers.`))
  .catch(() => {
    console.error('Saved-copy rollback did not finish. Keep traffic stopped, check storage and retry.');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
