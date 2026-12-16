import { execFileSync } from 'node:child_process';
import path from 'node:path';

// PGlite loads via dynamic import, so run it outside Jest.
it('checks both participants against current private DM access in PostgreSQL', () => {
  const output = execFileSync(process.execPath, ['--import', 'tsx', path.join(__dirname, '../helpers/run-brick-work-access.ts')], {
    encoding: 'utf8',
    env: { ...process.env, CREDIT_BOOKS_PG: '' },
  });
  expect(output).toContain('Work Card access checks passed');
});
