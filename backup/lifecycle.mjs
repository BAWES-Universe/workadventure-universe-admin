// What has to be undone however the job ends, and the lock that keeps two runs apart.
import { readdirSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A dot cannot occur in a configured name, including where one name starts with another.
const prefix = () => `ubk-${encodeURIComponent(process.env.BACKUP_NAME ?? '')}.`;

/** Programs that are running now. */
export const children = new Set();
const cleanups = new Set();

/** `undo` runs if the job is told to stop. Returns the way to take it back. It must not wait for anything. */
export function onStop(undo) {
  cleanups.add(undo);
  return () => cleanups.delete(undo);
}

/** A folder for readable copies of data. It is removed when the work ends, fails or is stopped. */
export async function withTempDir(work, kind = 'work') {
  const dir = await mkdtemp(join(tmpdir(), `${prefix()}${kind}-`));
  const forget = onStop(() => rmSync(dir, { recursive: true, force: true }));
  try {
    return await work(dir);
  } finally {
    forget();
    await rm(dir, { recursive: true, force: true });
  }
}

export function stopOnSignal() {
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
    process.once(signal, () => {
      for (const child of children) child.kill('SIGKILL');
      for (const undo of [...cleanups].reverse()) {
        try {
          undo();
        } catch {
          // The rest still has to be undone
        }
      }
      process.exit(code);
    });
  }
}

/** What a run that was killed outright left behind. Only call while holding the run lock. */
export function clearLeftovers() {
  for (const entry of readdirSync(tmpdir())) {
    if (entry.startsWith(prefix())) rmSync(join(tmpdir(), entry), { recursive: true, force: true });
  }
}

/** One run or restore at a time. The lock is a socket with no file, so it is gone the moment its holder is. */
export async function takeRunLock(name) {
  for (;;) {
    const server = createServer();
    const held = await new Promise((resolve, reject) => {
      server.once('error', (error) => (error.code === 'EADDRINUSE' ? resolve(false) : reject(error)));
      server.listen(`\0universe-backup-${name}`, () => resolve(true));
    });
    if (held) {
      server.unref();
      return () => new Promise((done) => server.close(done));
    }
    await new Promise((done) => setTimeout(done, 2000));
  }
}
