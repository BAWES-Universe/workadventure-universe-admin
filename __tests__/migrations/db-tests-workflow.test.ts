import { execFileSync } from 'node:child_process';
import { readFileSync } from 'fs';
import { join } from 'path';

// The database job applies every migration to a throwaway Postgres and runs the tests that need one. The suites that exercise the triggers and the lifecycle the migrations
// make (Discover's listings and retirement log, cold storage's hold and first-return guards, a check's records, history and the owner's actions on them, the Decisions engine's fences and races, the team Library's access rules, shelves and passes) must be in its command, or a change that breaks them passes CI.
describe('the database tests workflow', () => {
  const command = readFileSync(join(process.cwd(), '.github/workflows/db-tests.yml'), 'utf8')
    .split('\n')
    .find((line) => line.includes('npx jest --runInBand'));

  it('has a Jest command', () => {
    expect(command).toBeDefined();
  });

  it('runs the App facts harness on the real Postgres of the job, not on PGlite', () => {
    const workflow = readFileSync(join(process.cwd(), '.github/workflows/db-tests.yml'), 'utf8');
    expect(workflow).toMatch(/CREDIT_BOOKS_PG: postgresql:\/\/postgres:orbit-ci@localhost:5432\/postgres/);
    expect(workflow.indexOf('CREDIT_BOOKS_PG')).toBeGreaterThan(workflow.indexOf('npx jest --runInBand'));
  });

  it.each(['__tests__/api/brick-skills-db.test.ts', '__tests__/api/discover-listing-db.test.ts', '__tests__/api/computer-cold-db.test.ts', '__tests__/api/computer-cold-hold-guard-db.test.ts', '__tests__/migrations/artifact-facts.test.ts', '__tests__/api/brick-check-actions-db.test.ts', '__tests__/api/brick-check-context-db.test.ts', '__tests__/api/brick-check-records-db.test.ts', '__tests__/api/brick-items-db.test.ts', '__tests__/api/decisions-store-db.test.ts', '__tests__/api/library-db.test.ts', '__tests__/api/daily-publishing-db.test.ts', '__tests__/api/daily-publishing-access-db.test.ts', '__tests__/api/discover-browse-db.test.ts', '__tests__/api/discover-cases-db.test.ts', '__tests__/api/discover-measure-db.test.ts', '__tests__/api/discover-collections-db.test.ts', '__tests__/api/decisions-discover-db.test.ts', '__tests__/api/decisions-runner-db.test.ts', '__tests__/api/decisions-collections-db.test.ts'])('runs %s', (file) => {
    expect(command).toContain(file);
  });

  it('runs every other database test in a second step, and finds them itself', () => {
    const workflow = readFileSync(join(process.cwd(), '.github/workflows/db-tests.yml'), 'utf8');
    expect(workflow).toContain('files=$(node scripts/other-db-tests.mjs)');
    const found = execFileSync(process.execPath, ['scripts/other-db-tests.mjs'], { encoding: 'utf8' }).split('\n');
    // Gated on the real database, built from the migrations, and never one the first step already runs
    expect(found).toEqual(expect.arrayContaining(['__tests__/api/brick-db.test.ts', '__tests__/migrations/roles.test.ts', '__tests__/lib/bot-actions.test.ts']));
    expect(found).not.toContain('__tests__/api/library-db.test.ts');
  });
});
