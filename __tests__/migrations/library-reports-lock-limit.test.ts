import { readFileSync } from 'fs';
import { join } from 'path';

/** Each of these takes a lock on a table that is in use, so the whole file runs inside the 5 s limit. */
const NEW_TABLES = [
  { number: 252, name: '20261222160000_library_reports', table: 'library_reports' },
  { number: 253, name: '20261223120000_library_platform_reports', table: 'library_platform_reports' },
];
const REMOVALS = '20261225120000_library_platform_removals';
const RECORD = '20261225150000_library_removal_record';
const REPAIR = '20261225170000_library_removed_stays_withdrawn_repair';

function read(name: string) {
  const sql = readFileSync(join(process.cwd(), 'prisma/migrations', name, 'migration.sql'), 'utf8');
  return { sql, statements: sql.replace(/^\s*--.*$/gm, '').split(';').map((statement) => statement.trim()).filter(Boolean) };
}

describe.each([...NEW_TABLES.map((one) => one.name), REMOVALS, RECORD, REPAIR])('%s', (name) => {
  const { sql, statements } = read(name);
  it('sets the 5 s lock limit first, clears it last and never changes it between', () => {
    expect(statements[0]).toBe("SET lock_timeout = '5s'");
    expect(statements[statements.length - 1]).toBe('RESET lock_timeout');
    expect(statements.slice(1, -1).filter((statement) => /lock_timeout|^(SET|RESET)\b/i.test(statement))).toEqual([]);
  });

  it('tells the deployer how to roll it back', () => {
    expect(sql).toContain(`prisma migrate resolve --rolled-back ${name}`);
  });
});

describe.each(NEW_TABLES)('the $table migration ($number)', ({ name, table }) => {
  const { statements } = read(name);
  it('adds one new table and alters nothing that already exists', () => {
    const creates = statements.filter((statement) => /^CREATE TABLE/i.test(statement));
    expect(creates).toHaveLength(1);
    expect(creates[0].startsWith(`CREATE TABLE "${table}" (`)).toBe(true);
    expect(statements.filter((statement) => /^ALTER TABLE/i.test(statement) && !statement.startsWith(`ALTER TABLE "${table}" ADD CONSTRAINT`))).toEqual([]);
  });
});

it('the removals migration (254) only adds nullable columns to library_items', () => {
  const [, change, ...rest] = read(REMOVALS).statements;
  expect(rest).toEqual(['RESET lock_timeout']);
  expect(change.startsWith('ALTER TABLE "library_items" ADD COLUMN')).toBe(true);
  expect(change).not.toMatch(/NOT NULL|DEFAULT|DROP/i);
});

it('the removal record migration (255) adds its table and one rule on library_items that reads no rows', () => {
  const { statements } = read(RECORD);
  expect(statements.filter((statement) => /^CREATE TABLE/i.test(statement))).toHaveLength(1);
  expect(statements.filter((statement) => /^ALTER TABLE/i.test(statement))).toEqual([
    'ALTER TABLE "library_items" ADD CONSTRAINT "library_items_removed_stays_withdrawn" CHECK ("platform_removed_at" IS NULL OR "withdrawn_at" IS NOT NULL) NOT VALID',
  ]);
});

it('the repair (256) writes only to copies marked removed and not withdrawn', () => {
  const [, repair, ...rest] = read(REPAIR).statements;
  expect(rest).toEqual(['RESET lock_timeout']);
  expect(repair.startsWith('UPDATE "library_items"')).toBe(true);
  expect(repair.endsWith('WHERE "platform_removed_at" IS NOT NULL AND "withdrawn_at" IS NULL')).toBe(true);
});
