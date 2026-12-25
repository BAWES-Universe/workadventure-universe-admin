/**
 * The name on a shared link: the column arrives unset. Every page that exists, the links already public among them, shows
 * no name until its owner is offered the choice, so the migration may neither give the column a default nor fill it in.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

const sql = readFileSync(path.join(__dirname, '../../prisma/migrations/20261223100000_artifact_name_on_link/migration.sql'), 'utf8')
  .split('\n')
  .filter((line) => !line.startsWith('--'))
  .join('\n');

describe('name on link: the migration', () => {
  it('adds a column that is unset for every row there is', () => {
    expect(sql).toContain('ALTER TABLE "artifacts" ADD COLUMN "name_on_link" BOOLEAN;');
    expect(sql).not.toMatch(/DEFAULT|NOT NULL|UPDATE/i);
  });

  it('does not leave its lock limit behind for the migration after it', () => {
    expect(sql).toMatch(/SET lock_timeout = '5s';[\s\S]*RESET lock_timeout;/);
  });
});
