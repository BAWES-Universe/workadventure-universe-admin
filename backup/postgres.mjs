// A Postgres database: a consistent dump, a restore test of that dump, a list of every row's key, and the
// step that takes deleted rows out again after an older dump is restored.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile, chown } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { run } from './exec.mjs';
import { redact } from './config.mjs';

/** The programs of one Postgres version: Alpine and Debian keep them apart, else whatever is on the PATH. */
export function pgBin(name, major) {
  for (const dir of [`/usr/libexec/postgresql${major}`, `/usr/lib/postgresql/${major}/bin`]) {
    if (existsSync(join(dir, name))) return join(dir, name);
  }
  return name;
}

export async function serverMajor(url) {
  const out = await run('psql', [url, '-X', '-A', '-t', '-c', 'SHOW server_version_num']);
  return Math.floor(Number(out.trim()) / 10000);
}

const quote = (identifier) => `"${identifier.replaceAll('"', '""')}"`;
export const tableName = (table) => `${quote(table.schema)}.${quote(table.name)}`;
/** A row's key as text: the same words for the same row, whatever the machine's clock or date settings. */
export const keyExpression = (table) => `json_build_array(${table.key.map((column) => `${quote(column)}::text`).join(',')})::text`;
export const PG_ENV = { PGOPTIONS: '-c timezone=UTC -c datestyle=ISO -c extra_float_digits=3', PGCLIENTENCODING: 'UTF8' };

const TABLES_SQL = `
  SELECT json_build_object('schema', n.nspname, 'name', c.relname, 'key', coalesce((
    SELECT json_agg(a.attname ORDER BY k.i) FROM (
      SELECT indkey FROM pg_index WHERE indrelid = c.oid AND indisunique AND indisvalid AND indpred IS NULL AND indexprs IS NULL
      ORDER BY indisprimary DESC, indexrelid LIMIT 1) x
    JOIN LATERAL unnest(x.indkey) WITH ORDINALITY k(num, i) ON true
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.num), '[]'::json),
    'parents', coalesce((SELECT json_agg(DISTINCT pn.nspname || '.' || p.relname) FROM pg_constraint f
      JOIN pg_class p ON p.oid = f.confrelid JOIN pg_namespace pn ON pn.oid = p.relnamespace
      WHERE f.conrelid = c.oid AND f.contype = 'f' AND f.confrelid <> c.oid), '[]'::json))
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  ORDER BY n.nspname, c.relname`;

/** One psql that stays open, so several questions are answered from the same moment of the database. */
async function session(url) {
  const child = spawn('psql', [url, '-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1'], { env: { ...process.env, ...PG_ENV }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-2000)));
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let marker = 0;
  return {
    async query(sql) {
      const end = `--done-${++marker}--`;
      child.stdin.write(`${sql};\n\\echo ${end}\n`);
      const rows = [];
      for (;;) {
        const { value, done } = await lines.next();
        if (done) throw new Error(redact(`psql stopped: ${stderr.trim()}`));
        if (value === end) return rows;
        rows.push(value);
      }
    },
    close() {
      child.stdin.end('\\q\n');
    },
  };
}

/** Runs `work` inside one read-only transaction whose view other programs can share. */
async function atOneMoment(url, work) {
  const db = await session(url);
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const [snapshot] = await db.query('SELECT pg_export_snapshot()');
    const tables = (await db.query(TABLES_SQL)).map((line) => JSON.parse(line));
    return await work({ db, snapshot, tables });
  } finally {
    db.close();
  }
}

/** Dumps the database to `file` and counts every table's rows as they were in that very dump. */
export async function dump(url, file) {
  const major = await serverMajor(url);
  return atOneMoment(url, async ({ db, snapshot, tables }) => {
    await run(pgBin('pg_dump', major), ['--format=custom', '--compress=0', `--snapshot=${snapshot}`, `--file=${file}`, url]);
    const counts = {};
    for (const table of tables) {
      const [count] = await db.query(`SELECT count(*) FROM ${tableName(table)}`);
      counts[tableName(table)] = Number(count);
    }
    return { major, counts };
  });
}

/** Writes every table's primary keys to `file`, one JSON line each, after a first line describing the tables. */
export async function keyManifest(url, file) {
  return atOneMoment(url, async ({ db, tables }) => {
    const lines = [JSON.stringify({ takenAt: new Date().toISOString(), tables })];
    for (const [index, table] of tables.entries()) {
      if (table.key.length === 0) continue;
      for (const key of await db.query(`SELECT ${keyExpression(table)} FROM ${tableName(table)}`)) lines.push(JSON.stringify([index, key]));
    }
    await writeFile(file, `${lines.join('\n')}\n`, { mode: 0o600 });
    return { rows: lines.length - 1 };
  });
}

/** A throwaway Postgres of the given version, listening only on a socket in its own temporary folder. */
export async function scratchServer(major, work) {
  const dir = await mkdtemp(join(tmpdir(), 'scratch-pg-'));
  const data = join(dir, 'data');
  // Postgres refuses to run as root: in the container it runs as the postgres user
  const root = process.getuid?.() === 0;
  if (root) {
    const uid = Number((await run('id', ['-u', 'postgres'])).trim());
    const gid = Number((await run('id', ['-g', 'postgres'])).trim());
    await chown(dir, uid, gid);
  }
  const asPostgres = (command, args) => (root ? run('su', ['postgres', '-s', '/bin/sh', '-c', [command, ...args].map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(' ')]) : run(command, args));
  const log = join(dir, 'log');
  await asPostgres(pgBin('initdb', major), ['-D', data, '-U', 'postgres', '--auth=trust', '--encoding=UTF8']);
  await asPostgres(pgBin('pg_ctl', major), ['-D', data, '-l', log, '-w', '-o', `-c listen_addresses='' -c unix_socket_directories='${dir}' -p 5499`, 'start']);
  try {
    return await work((database) => `postgresql://postgres@/${database}?host=${encodeURIComponent(dir)}&port=5499`);
  } finally {
    await asPostgres(pgBin('pg_ctl', major), ['-D', data, '-m', 'immediate', '-w', 'stop']).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}

/** Restores a dump into a throwaway server and checks that every table came back with the rows it had. */
export async function restoreTest(file, { major, counts }) {
  return scratchServer(major, async (urlOf) => {
    await run('psql', [urlOf('postgres'), '-X', '-q', '-c', 'CREATE DATABASE restored']);
    await run(pgBin('pg_restore', major), ['--exit-on-error', '--no-owner', '--no-privileges', `--dbname=${urlOf('restored')}`, file]);
    const wrong = [];
    for (const [table, expected] of Object.entries(counts)) {
      const found = Number((await run('psql', [urlOf('restored'), '-X', '-A', '-t', '-c', `SELECT count(*) FROM ${table}`])).trim());
      if (found !== expected) wrong.push(`${table}: ${found} of ${expected}`);
    }
    if (wrong.length) throw new Error(`Restore test failed, rows differ: ${wrong.slice(0, 10).join('; ')}`);
    return { tables: Object.keys(counts).length };
  });
}

/** Children before the tables they point to, so deleting in this order never trips over a row that goes later anyway. */
export function childrenFirst(tables) {
  const byName = new Map(tables.map((table) => [`${table.schema}.${table.name}`, table]));
  const seen = new Set();
  const order = [];
  const visit = (name) => {
    const table = byName.get(name);
    if (!table || seen.has(name)) return;
    seen.add(name);
    for (const parent of table.parents) visit(parent);
    order.push(table);
  };
  for (const name of byName.keys()) visit(name);
  return order.reverse();
}

// Orbit deletes a Brick through its own purge, which also blanks the Brick's name where records are kept and removes
// its computer and saved files. So a deleted Brick that an old dump brings back is handed to that purge again.
const HANDED_TO_THE_APP = {
  'public.bots': {
    needs: ['deleted_at', 'gone_at', 'room_id'],
    sql: (where) => `UPDATE "public"."bots" SET "deleted_at" = coalesce("deleted_at", now()), "gone_at" = now() WHERE "room_id" IS NULL AND ${where}`,
  },
};

/**
 * Removes from a restored database every row that is not in a newer key manifest: it was deleted after the dump was
 * taken. All in one transaction.
 * `notCovered` names tables that have no unique key, or whose key is not there in the restored database.
 */
export async function reapplyDeletions(url, manifestFile) {
  const [head, ...rest] = (await readFile(manifestFile, 'utf8')).trim().split('\n');
  const { tables } = JSON.parse(head);
  const keys = tables.map(() => []);
  for (const line of rest) {
    const [index, key] = JSON.parse(line);
    keys[index].push(key);
  }
  const dir = await mkdtemp(join(tmpdir(), 'deletions-'));
  try {
    const present = new Set((await run('psql', [url, '-X', '-A', '-t', '-c', `SELECT table_schema || '.' || table_name || '.' || column_name FROM information_schema.columns`], { env: PG_ENV })).split('\n'));
    const script = ['BEGIN;'];
    const reports = [];
    const notCovered = [];
    for (const table of childrenFirst(tables)) {
      const name = `${table.schema}.${table.name}`;
      if (table.key.length === 0 || !table.key.every((column) => present.has(`${name}.${column}`))) {
        notCovered.push(name);
        continue;
      }
      const index = tables.indexOf(table);
      const temp = `kept_${index}`;
      const file = join(dir, temp);
      // COPY's text format: only the backslash needs care, the keys are one-line JSON
      await writeFile(file, keys[index].map((key) => `${key.replaceAll('\\', '\\\\')}\n`).join(''));
      script.push(`CREATE TEMP TABLE ${temp} (k text) ON COMMIT DROP;`, `\\copy ${temp} FROM '${file}'`, `CREATE INDEX ON ${temp} (k);`, `ANALYZE ${temp};`);
      const gone = `NOT EXISTS (SELECT 1 FROM ${temp} WHERE k = ${keyExpression(table)})`;
      script.push(`SELECT '${name.replaceAll("'", "''")}|' || count(*) FROM ${tableName(table)} WHERE ${gone};`);
      const handed = HANDED_TO_THE_APP[name];
      if (handed?.needs.every((column) => present.has(`${name}.${column}`))) {
        script.push(`${handed.sql(gone)};`, `DELETE FROM ${tableName(table)} WHERE "room_id" IS NOT NULL AND ${gone};`);
      } else {
        script.push(`DELETE FROM ${tableName(table)} WHERE ${gone};`);
      }
      reports.push(name);
    }
    script.push('COMMIT;');
    const scriptFile = join(dir, 'apply.sql');
    await writeFile(scriptFile, `${script.join('\n')}\n`);
    const out = await run('psql', [url, '-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1', '-f', scriptFile], { env: PG_ENV });
    const counts = {};
    for (const line of out.split('\n')) {
      const [name, count] = line.split('|');
      if (reports.includes(name) && Number(count) > 0) counts[name] = Number(count);
    }
    return { removed: counts, notCovered: notCovered.sort() };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
