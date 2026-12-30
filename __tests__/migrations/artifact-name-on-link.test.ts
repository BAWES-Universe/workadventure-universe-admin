/**
 * The per-page "Show my name" column was never released: one setting per person replaced it, and the column goes again.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

const sql = readFileSync(path.join(__dirname, '../../prisma/migrations/20261230190000_artifact_name_on_link_dropped/migration.sql'), 'utf8')
  .split('\n')
  .filter((line) => !line.startsWith('--'))
  .join('\n');

describe('name on link: dropping the column', () => {
  it('drops that column and nothing else', () => {
    expect(sql).toContain('ALTER TABLE "artifacts" DROP COLUMN "name_on_link";');
    expect(sql.match(/ALTER|DROP|DELETE|UPDATE|TRUNCATE/gi)).toEqual(['ALTER', 'DROP']);
  });

  it('does not leave its lock limit behind for the migration after it', () => {
    expect(sql).toMatch(/SET lock_timeout = '5s';[\s\S]*RESET lock_timeout;/);
  });
});
