import { execFileSync } from 'node:child_process';
import path from 'node:path';

it('guards the full work card lifecycle on a migrated database', () => {
  const output = execFileSync(process.execPath, ['--import', 'tsx', path.join(__dirname, '../helpers/run-brick-work-cards.ts')], { encoding: 'utf8' });
  expect(output).toContain('Work card lifecycle passed');
});
