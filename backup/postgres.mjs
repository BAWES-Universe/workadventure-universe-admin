// A Postgres database: a consistent dump, a restore test of that dump, a list of every row's key, and the
// step that takes deleted rows out again after an older dump is restored.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream, existsSync } from 'node:fs';
import { chown, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { cause, Safe } from './errors.mjs';
import { run, timeLimitMs } from './exec.mjs';
import { SMALL } from './guard.mjs';
import { children, onStop, withTempDir } from './lifecycle.mjs';
import { linesOf, readList, writeList } from './lists.mjs';

/** The programs of one Postgres version: Alpine and Debian keep them apart, else whatever is on the PATH. */
export function pgBin(name, major) {
  for (const dir of [`/usr/libexec/postgresql${major}`, `/usr/lib/postgresql/${major}/bin`]) {
    if (existsSync(join(dir, name))) return join(dir, name);
  }
  return name;
}

const PARAMS = { host: 'PGHOST', port: 'PGPORT', user: 'PGUSER', password: 'PGPASSWORD', dbname: 'PGDATABASE', sslmode: 'PGSSLMODE', sslrootcert: 'PGSSLROOTCERT', sslcert: 'PGSSLCERT', sslkey: 'PGSSLKEY' };

/**
 * A database address as the variables Postgres programs read, so no password is ever on a command line. Settings an
 * app's own library adds to its address (schema, pool sizes) are left out.
 */
export function pgEnv(address) {
  const match = /^postgres(?:ql)?:\/\/(?:([^:@/?]*)(?::([^@/?]*))?@)?(\[[^\]]*\]|[^:/?]*)(?::(\d+))?(?:\/([^?]*))?(?:\?(.*))?$/.exec(address);
  if (!match) throw new Safe('the database address cannot be read (special characters in it must be percent-encoded)');
  const [, user, password, host, port, database, query] = match;
  const env = {};
  const set = (key, value) => value && (env[key] = value);
  set('PGUSER', user && decodeURIComponent(user));
  set('PGPASSWORD', password && decodeURIComponent(password));
  set('PGHOST', decodeURIComponent(host.replace(/^\[|\]$/g, '')));
  set('PGPORT', port);
  set('PGDATABASE', database && decodeURIComponent(database));
  const params = new URLSearchParams(query ?? '');
  for (const [param, key] of Object.entries(PARAMS)) set(key, params.get(param));
  return env;
}

// The same words for the same row whatever the server's clock or date settings, and no wait or statement without end
function sessionEnv(address, app = 'universe-backup') {
  const ms = timeLimitMs();
  return {
    ...pgEnv(address),
    PGAPPNAME: app,
    PGCLIENTENCODING: 'UTF8',
    PGCONNECT_TIMEOUT: '30',
    PGOPTIONS: `-c timezone=UTC -c datestyle=ISO -c extra_float_digits=3 -c lock_timeout=5000 -c statement_timeout=${ms} -c idle_in_transaction_session_timeout=${ms}`,
  };
}

const PSQL = ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1'];
export const ask = async (address, sql, app) => (await run('psql', [...PSQL, '-c', sql], { env: sessionEnv(address, app) })).split('\n').filter(Boolean);

export async function serverMajor(address) {
  const [version] = await ask(address, 'SHOW server_version_num');
  return Math.floor(Number(version) / 10000);
}

export const databaseBytes = async (address) => Number((await ask(address, 'SELECT pg_database_size(current_database())'))[0]);

const quote = (identifier) => `"${identifier.replaceAll('"', '""')}"`;
const literal = (text) => `'${text.replaceAll("'", "''")}'`;
export const tableName = (table) => `${quote(table.schema)}.${quote(table.name)}`;
/** A row's key as text. Columns are named with their table, so none can be taken for a column of the list. */
export const keyExpression = (table) => `json_build_array(${table.key.map((column) => `${tableName(table)}.${quote(column)}::text`).join(',')})::text`;

const TABLES_SQL = `
  SELECT json_build_object('schema', n.nspname, 'name', c.relname, 'key', coalesce((
    SELECT json_agg(a.attname ORDER BY k.i) FROM (
      SELECT indkey, indnkeyatts FROM pg_index idx
      WHERE indrelid = c.oid AND indisunique AND indisvalid AND indpred IS NULL AND indexprs IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM unnest(idx.indkey) WITH ORDINALITY col(num, i)
          LEFT JOIN pg_attribute attr ON attr.attrelid = c.oid AND attr.attnum = col.num
          WHERE col.i <= idx.indnkeyatts AND attr.attnotnull IS NOT TRUE)
      ORDER BY indisprimary DESC, indexrelid LIMIT 1) x
    JOIN LATERAL unnest(x.indkey) WITH ORDINALITY k(num, i) ON k.i <= x.indnkeyatts
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.num), '[]'::json),
    'parents', coalesce((SELECT json_agg(DISTINCT pn.nspname || '.' || p.relname) FROM pg_constraint f
      JOIN pg_class p ON p.oid = f.confrelid JOIN pg_namespace pn ON pn.oid = p.relnamespace
      WHERE f.conrelid = c.oid AND f.contype = 'f' AND f.confrelid <> c.oid), '[]'::json))
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  ORDER BY n.nspname, c.relname`;

/** One psql that stays open, so several questions are answered from the same moment of the database. */
function session(address, app) {
  const child = spawn('psql', PSQL, { env: { ...process.env, ...sessionEnv(address, app) }, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(child);
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-2000)));
  child.stdin.on('error', () => {});
  const closed = new Promise((done) => child.on('close', done));
  closed.then(() => children.delete(child));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let marker = 0;
  return {
    child,
    async query(sql, timeoutMs = timeLimitMs()) {
      const end = `--done-${++marker}--`;
      child.stdin.write(`${sql};\n\\echo ${end}\n`);
      const rows = [];
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      try {
        for (;;) {
          const { value, done } = await lines.next();
          if (done) {
            await closed;
            throw new Safe(late ? 'psql timed out' : `psql stopped: ${cause(stderr)}`);
          }
          if (value === end) return rows;
          rows.push(value);
        }
      } finally {
        clearTimeout(timer);
      }
    },
    close() {
      child.stdin.end('\\q\n');
    },
  };
}

/** A watch that has not answered within this is no watch. */
const WATCH_ANSWER_MS = 10_000;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Runs `work`, and gives way the moment anything else waits for a lock it holds: a migration, or the queries queued
 * behind one, must never be held up by a backup. If that can no longer be watched, the work is stopped at once.
 * `work` is given the name its connections must use.
 */
export async function givingWay(address, work) {
  const app = `universe-backup-${randomUUID().slice(0, 8)}`;
  const ours = `SELECT pid FROM pg_stat_activity WHERE application_name = '${app}'`;
  const terminate = `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = '${app}'`;
  const watcher = session(address, 'universe-backup-watch');
  let done = false;
  let stepped = false;
  let lost = false;
  try {
    await watcher.query('SELECT 1', WATCH_ANSWER_MS);
    const watch = (async () => {
      while (!done) {
        const [waiting] = await watcher.query(`SELECT count(*) FROM pg_stat_activity w WHERE pg_blocking_pids(w.pid) && ARRAY(${ours}) AND w.pid <> ALL (ARRAY(${ours}))`, WATCH_ANSWER_MS);
        if (Number(waiting) > 0) {
          stepped = true;
          await watcher.query(terminate, WATCH_ANSWER_MS);
          return;
        }
        await pause(500);
      }
    })().catch(async () => {
      if (done) return;
      lost = true;
      // Unwatched, it must not go on: its programs are stopped, any started meanwhile too, and its sessions ended
      while (!done) {
        for (const child of children) if (child !== watcher.child) child.kill('SIGKILL');
        await run('psql', [...PSQL, '-c', terminate], { env: sessionEnv(address), timeoutMs: WATCH_ANSWER_MS }).catch(() => {});
        await pause(500);
      }
    });
    const why = () => {
      if (lost) return new Safe('stopped: the watch for anything waiting on this job was lost');
      if (stepped) return new Safe('stepped aside: something else was waiting for a lock (a migration?)');
      return null;
    };
    try {
      const result = await work(app);
      done = true;
      await watch;
      if (lost) throw why();
      return result;
    } catch (error) {
      done = true;
      await watch;
      throw why() ?? error;
    }
  } finally {
    done = true;
    watcher.close();
  }
}

/** Dumps the database to `file` and counts every table's rows as they were in that very dump. */
export async function dump(address, file) {
  const major = await serverMajor(address);
  return givingWay(address, async (app) => {
    const db = session(address, app);
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const [snapshot] = await db.query('SELECT pg_export_snapshot()');
      const takenAt = new Date().toISOString();
      const tables = (await db.query(TABLES_SQL)).map((line) => JSON.parse(line));
      await run(pgBin('pg_dump', major), ['--format=custom', '--compress=0', `--snapshot=${snapshot}`, '--lock-wait-timeout=60000', `--file=${file}`], { env: sessionEnv(address, app) });
      const counts = {};
      for (const table of tables) {
        const [count] = await db.query(`SELECT count(*) FROM ${tableName(table)}`);
        counts[tableName(table)] = Number(count);
      }
      return { major, counts, takenAt, rows: Object.values(counts).reduce((sum, count) => sum + count, 0) };
    } finally {
      db.close();
    }
  });
}

/**
 * Writes every table's keys to `file`. Each table is read on its own, so no lock outlasts its table. Parents are read
 * before their children: a deletion that happens in between is then only ever seen on the child's side.
 */
export async function keyList(address, file, { name, takenAt }) {
  const tables = (await ask(address, TABLES_SQL)).map((line) => JSON.parse(line));
  const order = childrenFirst(tables).reverse();
  return withTempDir((dir) =>
    givingWay(address, (app) =>
      writeList(file, { kind: 'postgres', name, takenAt, tables }, async (add) => {
        const part = join(dir, 'part');
        for (const table of order) {
          if (table.key.length === 0) continue;
          await run('psql', [...PSQL, '-c', `COPY (SELECT ${keyExpression(table)} FROM ${tableName(table)}) TO STDOUT`], { env: sessionEnv(address, app), stdoutFile: part });
          const index = tables.indexOf(table);
          // COPY's own escaping is kept as it is: it goes back in through COPY
          for await (const line of linesOf(part)) await add(`${index}\t${line}`);
        }
      }),
    ),
  );
}

const shellWord = (word) => `'${word.replaceAll("'", `'\\''`)}'`;

/**
 * A throwaway Postgres of the given version, listening only on a socket in its own temporary folder. Code inside a
 * restored dump runs in it, so it is started with none of the job's settings or secrets.
 */
export async function scratchServer(major, work) {
  return withTempDir(async (dir) => {
    const data = join(dir, 'data');
    // Postgres refuses to run as root: in the container it runs as the postgres user
    const root = process.getuid?.() === 0;
    if (root) {
      const uid = Number((await run('id', ['-u', 'postgres'])).trim());
      const gid = Number((await run('id', ['-g', 'postgres'])).trim());
      await chown(dir, uid, gid);
    }
    const as = (command, args) => (root ? ['su', ['postgres', '-s', '/bin/sh', '-c', [command, ...args].map(shellWord).join(' ')]] : [command, args]);
    const clean = Object.fromEntries(['PATH', 'LANG', 'HOME', 'TMPDIR'].filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
    const server = (command, args) => run(...as(command, args), { env: clean, bare: true });
    const stop = [pgBin('pg_ctl', major), ['-D', data, '-m', 'immediate', '-w', 'stop']];
    await server(pgBin('initdb', major), ['-D', data, '-U', 'postgres', '--auth=trust', '--encoding=UTF8']);
    const forget = onStop(() => spawnSync(...as(...stop), { env: clean }));
    try {
      // Its output goes to a file, or the server would hold this program's pipes open
      await server(pgBin('pg_ctl', major), ['-D', data, '-l', join(dir, 'log'), '-w', '-o', `-c listen_addresses='' -c unix_socket_directories='${dir}' -p 5499`, 'start']);
      return await work((database, user = 'postgres') => `postgresql://${user}@/${database}?host=${encodeURIComponent(dir)}&port=5499`);
    } finally {
      forget();
      await server(...stop).catch(() => {});
    }
  }, 'pg');
}

export async function restoreDump(address, file, major, extra = []) {
  const env = sessionEnv(address);
  await run(pgBin('pg_restore', major), ['--exit-on-error', '--no-owner', '--no-privileges', ...extra, `--dbname=${env.PGDATABASE}`, file], { env });
}

// Lets the restoring role fill what the superuser made
const HAND_OVER = `DO $$ DECLARE s text; BEGIN
  FOR s IN SELECT nspname FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' LOOP
    EXECUTE format('ALTER SCHEMA %I OWNER TO restorer', s);
    EXECUTE format('GRANT ALL ON ALL TABLES IN SCHEMA %I TO restorer', s);
    EXECUTE format('GRANT ALL ON ALL SEQUENCES IN SCHEMA %I TO restorer', s);
  END LOOP;
  FOR s IN SELECT fdwname FROM pg_foreign_data_wrapper LOOP
    EXECUTE format('GRANT USAGE ON FOREIGN DATA WRAPPER %I TO restorer', s);
  END LOOP;
END $$`;

/**
 * A dump carries code (checks, index expressions, defaults), so it is restored by a role that is not a superuser. The
 * superuser makes only the schemas and extensions, from what this image ships. Event triggers, publications and
 * subscriptions are no part of the data and are left out.
 */
async function restoreAsOwner(file, major, urlOf) {
  await ask(urlOf('postgres'), 'CREATE ROLE restorer LOGIN BYPASSRLS');
  await ask(urlOf('postgres'), 'CREATE DATABASE restored OWNER restorer');
  const contents = (await run(pgBin('pg_restore', major), ['--list', file])).split('\n').filter((line) => /^\d+;/.test(line));
  const special = (line) => /^\d+; \d+ \d+ (SCHEMA|EXTENSION|EVENT TRIGGER) /.exec(line)?.[1];
  const plain = ['--no-comments', '--no-security-labels', '--no-publications', '--no-subscriptions'];
  await withTempDir(async (dir) => {
    const restore = async (user, name, lines) => {
      if (!lines.length) return;
      await writeFile(join(dir, name), `${lines.join('\n')}\n`);
      await restoreDump(urlOf('restored', user), file, major, [...plain, `--use-list=${join(dir, name)}`]);
    };
    await restore('postgres', 'first', contents.filter((line) => ['SCHEMA', 'EXTENSION'].includes(special(line))));
    await ask(urlOf('restored'), HAND_OVER);
    await restore('restorer', 'rest', contents.filter((line) => !special(line)));
  });
}

/** Restores a dump into a throwaway server and checks that every table came back with the rows it had. */
export async function restoreTest(file, { major, counts }) {
  return scratchServer(major, async (urlOf) => {
    await restoreAsOwner(file, major, urlOf).catch((error) => {
      throw new Safe(`Restore test failed: ${error.message}`);
    });
    const wrong = [];
    for (const [table, expected] of Object.entries(counts)) {
      // Not as the superuser: even counting can run code the dump brought
      const found = Number((await ask(urlOf('restored', 'restorer'), `SELECT count(*) FROM ${table}`))[0]);
      if (found !== expected) wrong.push(`${table}: ${found} of ${expected}`);
    }
    if (wrong.length) throw new Safe(`Restore test failed, rows differ: ${wrong.slice(0, 10).join('; ')}`);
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
// its computer and saved files. So a deleted Brick that an old dump brings back is handed to that purge again. It waits
// there as Orbit leaves one: off, with the switch it had kept aside. The database refuses anything else.
const HANDED_TO_THE_APP = {
  'public.bots': {
    needs: ['deleted_at', 'gone_at', 'room_id'],
    sql: (where, has) => {
      // A dump from before these columns has no switch to keep
      const off = has('enabled') && has('enabled_before_delete') ? ', "enabled_before_delete" = coalesce("enabled_before_delete", "enabled"), "enabled" = false' : '';
      return [
        `UPDATE "public"."bots" SET "deleted_at" = coalesce("deleted_at", now()), "gone_at" = now()${off} WHERE "room_id" IS NULL AND ${where}`,
        `DELETE FROM "public"."bots" WHERE "room_id" IS NOT NULL AND ${where}`,
      ];
    },
  },
};

// The keys that take a row along, or stop its removal, when the row it points to is removed
const HOLDING_KEYS = `
  SELECT json_build_object('child', cn.nspname || '.' || c.relname, 'parent', pn.nspname || '.' || p.relname, 'columns',
    (SELECT json_agg(json_build_array(ca.attname, pa.attname)) FROM unnest(k.conkey, k.confkey) AS u(child, parent)
      JOIN pg_attribute ca ON ca.attrelid = k.conrelid AND ca.attnum = u.child
      JOIN pg_attribute pa ON pa.attrelid = k.confrelid AND pa.attnum = u.parent))
  FROM pg_constraint k
  JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace cn ON cn.oid = c.relnamespace
  JOIN pg_class p ON p.oid = k.confrelid JOIN pg_namespace pn ON pn.oid = p.relnamespace
  WHERE k.contype = 'f' AND k.confdeltype NOT IN ('n', 'd') AND k.conrelid <> k.confrelid`;

/**
 * Removes from a restored database every row that is not in a newer list: it was deleted after the dump was taken.
 * All in one transaction. Nothing is removed, and `refused` is true, when a table of some size would be emptied or
 * more than `maxShare` percent of all rows would go: that looks like a list of an emptied database. `force` overrides.
 * `notCovered` names tables that have no unique key, or whose key is not there in the restored database.
 *
 * A row the list still has may point, in this older copy, to one that is gone since: a universe passed to a new owner
 * after the dump. Removing the old owner would take it along. So a row is kept back, and counted in `keptBack`, while
 * anything that stays depends on it. `lost` names tables where listed rows would go all the same: nothing is removed.
 */
export async function reapplyDeletions(address, listFile, name, { maxShare, force = false }) {
  return withTempDir(async (dir) => {
    const kept = new Map();
    const file = (index) => join(dir, `kept_${index}`);
    const head = await readList(listFile, { kind: 'postgres', name }, async (line) => {
      const tab = line.indexOf('\t');
      const index = Number(line.slice(0, tab));
      if (!kept.has(index)) kept.set(index, createWriteStream(file(index), { mode: 0o600 }));
      if (!kept.get(index).write(`${line.slice(tab + 1)}\n`)) await once(kept.get(index), 'drain');
    });
    for (const out of kept.values()) {
      out.end();
      await finished(out);
    }
    const tables = head.tables;
    // A list may predate the key rules, or the restored schema may have changed.
    const present = new Map((await ask(address, TABLES_SQL)).map((line) => {
      const table = JSON.parse(line);
      return [`${table.schema}.${table.name}`, JSON.stringify(table.key)];
    }));
    const load = [];
    const counts = [];
    const deletes = [];
    const notCovered = [];
    const keys = (await ask(address, HOLDING_KEYS)).map((line) => JSON.parse(line));
    const order = childrenFirst(tables);
    const covered = new Map(
      order.filter((table) => table.key.length && present.get(`${table.schema}.${table.name}`) === JSON.stringify(table.key)).map((table) => [`${table.schema}.${table.name}`, table]),
    );
    const listed = (table) => `EXISTS (SELECT 1 FROM kept_${tables.indexOf(table)} WHERE kept_key = ${keyExpression(table)})`;
    const stillThere = [];
    const left = [];
    const done = new Set();
    for (const table of order) {
      const full = `${table.schema}.${table.name}`;
      if (!covered.has(full)) {
        notCovered.push(full);
        continue;
      }
      const index = tables.indexOf(table);
      const temp = `kept_${index}`;
      if (!kept.has(index)) await writeFile(file(index), '', { mode: 0o600 });
      load.push(`CREATE TEMP TABLE ${temp} (kept_key text) ON COMMIT DROP;`, `\\copy ${temp} FROM '${file(index)}'`, `CREATE INDEX ON ${temp} (kept_key);`, `ANALYZE ${temp};`);
      const gone = `NOT EXISTS (SELECT 1 FROM ${temp} WHERE ${temp}.kept_key = ${keyExpression(table)})`;
      counts.push(`SELECT ${literal(full)} || '|' || (SELECT count(*) FROM ${tableName(table)}) || '|' || (SELECT count(*) FROM ${tableName(table)} WHERE ${gone});`);
      // A child already gone through holds with every row it has left; one still to come only with its listed rows
      const holding = keys
        .filter((key) => key.parent === full && covered.has(key.child))
        .map((key) => {
          const child = covered.get(key.child);
          const same = key.columns.map(([mine, theirs]) => `${tableName(child)}.${quote(mine)} = ${tableName(table)}.${quote(theirs)}`);
          const stays = done.has(key.child) && !HANDED_TO_THE_APP[key.child] ? [] : [listed(child)];
          return ` AND NOT EXISTS (SELECT 1 FROM ${tableName(child)} WHERE ${[...same, ...stays].join(' AND ')})`;
        });
      const going = `${gone}${holding.join('')}`;
      const handed = HANDED_TO_THE_APP[full];
      if (handed?.needs.every((column) => present.has(`${full}.${column}`))) deletes.push(...handed.sql(going, (column) => present.has(`${full}.${column}`)).map((sql) => `${sql};`));
      else {
        deletes.push(`DELETE FROM ${tableName(table)} WHERE ${going};`);
        left.push(`SELECT 'left|' || ${literal(full)} || '|' || count(*) FROM ${tableName(table)} WHERE ${gone};`);
      }
      stillThere.push(`SELECT 'listed|' || ${literal(full)} || '|' || count(*) FROM ${tableName(table)} WHERE ${listed(table)};`);
      done.add(full);
    }
    const script = async (statements, end) => {
      const path = join(dir, 'apply.sql');
      await writeFile(path, `${['BEGIN;', ...load, ...statements, end].join('\n')}\n`, { mode: 0o600 });
      return (await run('psql', [...PSQL, '-f', path], { env: sessionEnv(address) })).split('\n').filter(Boolean);
    };
    const found = (await script(counts, 'ROLLBACK;')).map((line) => {
      const [table, total, gone] = line.split('|');
      return { table, total: Number(total), gone: Number(gone) };
    });
    const removed = Object.fromEntries(found.filter((row) => row.gone > 0).map((row) => [row.table, row.gone]));
    const total = found.reduce((sum, row) => sum + row.total, 0);
    const gone = found.reduce((sum, row) => sum + row.gone, 0);
    const emptied = found.some((row) => row.total >= SMALL && row.gone === row.total);
    const refused = !force && (emptied || (total >= SMALL && (gone / total) * 100 > maxShare));
    if (refused) return { removed, refused, keptBack: {}, lost: [], notCovered: notCovered.sort() };

    // Tried and undone first: what it would keep back, and whether any listed row would be taken along
    const tried = (await script([...stillThere, ...deletes, ...stillThere, ...left], 'ROLLBACK;')).map((line) => line.split('|'));
    const listedCounts = tried.filter(([kind]) => kind === 'listed');
    const half = listedCounts.length / 2;
    const lost = listedCounts.slice(0, half).filter(([, , before], at) => listedCounts[half + at][2] !== before).map(([, table]) => table);
    const keptBack = Object.fromEntries(tried.filter(([kind, , count]) => kind === 'left' && Number(count) > 0).map(([, table, count]) => [table, Number(count)]));
    if (!lost.length) await script(deletes, 'COMMIT;');
    for (const [table, count] of Object.entries(keptBack)) {
      if (removed[table] > count) removed[table] -= count;
      else delete removed[table];
    }
    return { removed, refused, keptBack, lost, notCovered: notCovered.sort() };
  });
}
