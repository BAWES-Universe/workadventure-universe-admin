// The database test files that the first "database tests" step does not name, one per line. CI runs them in a second step, so a new database test is run without
// anyone listing it (tests that no job ran went stale unnoticed).
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// What makes a test file a database one: the real-Postgres flag, or a helper that builds a database from the migrations (on PGlite or a real server)
const USES_A_DATABASE = /ROLES_DB_TEST|CREDIT_BOOKS_PG|BOT_ACTIONS_REAL_DB|credit-books-db|run-[a-z0-9-]+\.(mjs|ts)|pglite/i;

const workflow = readFileSync(path.join(root, '.github/workflows/db-tests.yml'), 'utf8');
// Only the first step's command counts: a file named anywhere else (a comment) would be run by neither step
const command = workflow.split('\n').find((line) => line.includes('npx jest --runInBand')) ?? '';
const listed = new Set(command.match(/__tests__\/\S+\.test\.tsx?/g) ?? []);

const others = readdirSync(path.join(root, '__tests__'), { recursive: true })
  .map((name) => `__tests__/${name.split(path.sep).join('/')}`)
  .filter((file) => /\.test\.tsx?$/.test(file) && !listed.has(file) && USES_A_DATABASE.test(readFileSync(path.join(root, file), 'utf8')))
  .sort();

if (others.length === 0) throw new Error('No other database tests found: the search is broken');
process.stdout.write(`${others.join('\n')}\n`);
