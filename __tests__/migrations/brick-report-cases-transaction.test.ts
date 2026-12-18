import { readFileSync } from 'node:fs';
import path from 'node:path';

const sql = readFileSync(path.join(__dirname, '../../prisma/migrations/20261218120000_brick_report_cases/migration.sql'), 'utf8');

describe('the Brick report cases migration', () => {
  it('is one transaction inside its 5 s lock limit, so a timeout on a later statement leaves nothing half done', () => {
    const at = (text: string) => sql.indexOf(text);
    expect(at("SET lock_timeout = '5s';")).toBeGreaterThanOrEqual(0);
    expect(at('BEGIN;')).toBeGreaterThan(at("SET lock_timeout = '5s';"));
    expect(at('DROP INDEX')).toBeGreaterThan(at('BEGIN;'));
    expect(at('COMMIT;')).toBeGreaterThan(at('CREATE TABLE "brick_report_notices"'));
    expect(at('RESET lock_timeout;')).toBeGreaterThan(at('COMMIT;'));
    expect(sql.match(/\bBEGIN;/g)).toHaveLength(1);
    expect(sql.match(/\bCOMMIT;/g)).toHaveLength(1);
  });
});
