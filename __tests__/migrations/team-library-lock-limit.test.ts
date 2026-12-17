import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * The team Library migration locks `users` and `universes` (its foreign keys) in one transaction. It changes no existing table: the shared list
 * of old files only receives a trigger's inserts (an older Orbit reads it as before).
 * Without a lock limit a long transaction on any of them makes the deploy wait with no end while every write to `users` queues behind it
 * (measured by the Opus read of #1099: 15 s with `UPDATE users` blocked). Migrations 233 to 242 set `lock_timeout = '5s'` around such statements,
 * and so must this one: set before the first statement, cleared after the last (after the last foreign key and the trigger), and never
 * changed in between. No database needed.
 */
const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261217070000_team_library/migration.sql'), 'utf8');

/** The statements of a migration, in order, with comments removed. Function bodies between `$$` stay inside the statement that holds them. */
function statementsOf(text: string): string[] {
  const withoutComments = text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*--.*$/gm, '');
  const out: string[] = [];
  let current = '';
  let inBody = false;
  for (let at = 0; at < withoutComments.length; at++) {
    if (withoutComments.startsWith('$$', at)) {
      inBody = !inBody;
      current += '$$';
      at += 1;
      continue;
    }
    current += withoutComments[at];
    if (withoutComments[at] === ';' && !inBody) {
      out.push(current.trim());
      current = '';
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** A statement that changes the limit, read from how it starts (a function body that mentions it changes nothing until it runs). */
const changesLimit = (statement: string): boolean => /^(SET|RESET)\b/i.test(statement) || (/^SELECT\b/i.test(statement) && /set_config/i.test(statement) && /lock_timeout/i.test(statement));

/** Statements that lock something, found by the first words of the statement. */
const takesLock = (statement: string): boolean => /^(CREATE|ALTER|DROP)\b/i.test(statement);

/** What the limit protects: every statement that locks something after the SET and before the RESET. Returns the ones outside it. */
function withoutLimit(text: string): string[] {
  const unprotected: string[] = [];
  let limited = false;
  for (const statement of statementsOf(text)) {
    if (/^SET\s+lock_timeout\s*=\s*'5s'\s*;$/i.test(statement)) limited = true;
    else if (changesLimit(statement)) limited = false;
    else if (takesLock(statement) && !limited) unprotected.push(statement);
  }
  return unprotected;
}

describe('the team Library migration (245) lock limit', () => {
  it('sets the 5 s limit before its first statement and clears it after its last', () => {
    const statements = statementsOf(sql);
    expect(statements[0]).toBe("SET lock_timeout = '5s';");
    expect(statements[statements.length - 1]).toBe('RESET lock_timeout;');
    // After the last foreign key, which locks the tables it points at, and after the trigger
    expect(sql.lastIndexOf('RESET lock_timeout;')).toBeGreaterThan(sql.lastIndexOf('ADD CONSTRAINT'));
    expect(sql.lastIndexOf('RESET lock_timeout;')).toBeGreaterThan(sql.indexOf('CREATE TRIGGER'));
  });

  it('never changes the limit in between', () => {
    const middle = statementsOf(sql).slice(1, -1);
    expect(middle.filter(changesLimit)).toEqual([]);
  });

  it('has every locking statement inside the limit (the foreign keys to users and universes, the Library’s own list of files, the trigger)', () => {
    expect(withoutLimit(sql)).toEqual([]);
    const locking = statementsOf(sql).filter(takesLock);
    expect(locking.some((statement) => statement.includes('REFERENCES "users"'))).toBe(true);
    expect(locking.some((statement) => statement.includes('REFERENCES "universes"'))).toBe(true);
    expect(locking.some((statement) => statement.startsWith('CREATE TABLE "library_pending_files"'))).toBe(true);
    expect(locking.some((statement) => statement.startsWith('CREATE TRIGGER'))).toBe(true);
  });

  it('alters no table that already exists (the shared list of old files gets no column: an older Orbit must read it as before)', () => {
    const alters = statementsOf(sql).filter((statement) => /^ALTER TABLE/i.test(statement) && !/^ALTER TABLE "library_[a-z_]+" ADD CONSTRAINT/.test(statement));
    expect(alters).toEqual([]);
    expect(sql).not.toMatch(/ALTER TABLE "artifact_retired_files"/);
  });

  it('tells the deployer how to roll it back', () => {
    expect(sql).toContain('prisma migrate resolve --rolled-back 20261217070000_team_library');
  });

  it('the check itself sees a missing limit, a limit cleared early, one changed, or one on the same line as a statement', () => {
    const alter = 'ALTER TABLE "artifact_retired_files" ADD COLUMN "x" TEXT;';
    expect(withoutLimit(alter)).toEqual([alter]);
    expect(withoutLimit(`SET lock_timeout = '5s'; ${alter}`)).toEqual([]);
    expect(withoutLimit(`SET lock_timeout = '5s'; RESET lock_timeout; ${alter}`)).toEqual([alter]);
    expect(withoutLimit(`SET lock_timeout = '5s'; SET lock_timeout = '0'; ${alter}`)).toEqual([alter]);
    expect(withoutLimit(`SET lock_timeout = '5s'; RESET ALL; ${alter}`)).toEqual([alter]);
    expect(withoutLimit(`SET lock_timeout = '5s';\n-- RESET lock_timeout;\n${alter}`)).toEqual([]);
    expect(withoutLimit(`SET lock_timeout = '5s';\nCREATE FUNCTION "f"() RETURNS trigger AS $$ BEGIN RESET lock_timeout; RETURN NULL; END; $$ LANGUAGE plpgsql;\n${alter}`)).toEqual([]);
    // A limit removed from the real file is found
    expect(withoutLimit(sql.replace("SET lock_timeout = '5s';", ''))).not.toEqual([]);
    expect(withoutLimit(`SET lock_timeout = '5s'; SELECT set_config('lock_timeout', '0', false); ${alter}`)).toEqual([alter]);
    // The limit never cleared is found by the position check above
    expect(statementsOf(sql.replace('RESET lock_timeout;', '')).pop()).not.toBe('RESET lock_timeout;');
  });
});
