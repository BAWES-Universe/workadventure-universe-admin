import { readFileSync } from 'node:fs';
import { join } from 'node:path';

it('runs in one transaction, each locking statement inside the five-second migration window', () => {
  const file = join(process.cwd(), 'prisma/migrations/20261218150000_computer_home_replacement/migration.sql');
  const statements = readFileSync(file, 'utf8').split(';').map((s) => s.trim()).filter(Boolean);
  expect(statements.shift()).toBe("SET lock_timeout = '5s'");
  expect(statements.shift()).toBe('BEGIN');
  expect(statements.pop()).toBe('RESET lock_timeout');
  expect(statements.pop()).toBe('COMMIT');
  expect(statements.length).toBeGreaterThan(0);
  for (const sql of statements) expect(sql).toMatch(/^(CREATE (TABLE|INDEX)|ALTER TABLE) /);
});
