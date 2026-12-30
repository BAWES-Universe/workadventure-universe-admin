// Child fixture for decisions-runner-db. Only created in the migrated throwaway Postgres suite.
// Each child loads its own Prisma pool, queue scanner, engine and fake adapter registry.
import { prisma } from '@/lib/db';
import { artifactFiles } from '@/lib/artifact-storage';
import { clearAdapters } from '@/lib/decisions/adapters';
import { FakeRoutes } from '@/lib/decisions/fake-provider';
import { createDecisionPass } from '@/lib/decisions/runner';

if (!process.send || process.env.ROLES_DB_TEST !== 'yes') throw new Error('requires_disposable_db_test');
const routes = new FakeRoutes();
clearAdapters();
routes.register();
artifactFiles.read = async () => Buffer.from('<p>Comet</p>');
process.once('message', async (subjectRef) => {
  try {
    await createDecisionPass()();
    process.send?.(routes.seen.filter(({ input }) => input.subjectRef === subjectRef).length);
  } finally {
    await prisma.$disconnect();
    process.disconnect();
  }
});
process.send('ready');
