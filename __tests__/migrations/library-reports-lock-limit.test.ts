import { readFileSync } from 'fs';
import { join } from 'path';

/** The reports table's foreign keys lock `users` while they are added, so the whole file runs inside the 5 s limit. */
const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261222160000_library_reports/migration.sql'), 'utf8');
const statements = sql.replace(/^\s*--.*$/gm, '').split(';').map((statement) => statement.trim()).filter(Boolean);

describe('the Library reports migration (252)', () => {
  it('sets the 5 s lock limit first, clears it last and never changes it between', () => {
    expect(statements[0]).toBe("SET lock_timeout = '5s'");
    expect(statements[statements.length - 1]).toBe('RESET lock_timeout');
    expect(statements.slice(1, -1).filter((statement) => /lock_timeout|^(SET|RESET)\b/i.test(statement))).toEqual([]);
  });

  it('adds two new tables and alters nothing that already exists', () => {
    expect(statements.filter((statement) => /^CREATE TABLE/i.test(statement))).toHaveLength(2);
    expect(statements.filter((statement) => /^ALTER TABLE/i.test(statement) && !/^ALTER TABLE "library(_platform)?_reports" ADD CONSTRAINT/.test(statement))).toEqual([]);
  });

  it('tells the deployer how to roll it back', () => {
    expect(sql).toContain('prisma migrate resolve --rolled-back 20261222160000_library_reports');
  });
});
