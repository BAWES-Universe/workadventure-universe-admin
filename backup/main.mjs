// The service: a full backup every night, the deletion list every hour. `node main.mjs once` runs one full backup.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_SETTINGS, readConfig, redact } from './config.mjs';
import { cron, report, settings as readSettings } from './report.mjs';
import { exportDeletions, fullBackup } from './run.mjs';
import { dueNow } from './schedule.mjs';

const config = readConfig();
const stateDir = process.env.BACKUP_STATE_DIR || '/state';
await mkdir(stateDir, { recursive: true });
const stateFile = join(stateDir, 'state.json');
const settingsFile = join(stateDir, 'settings.json');

async function full(settings) {
  const startedAt = new Date().toISOString();
  await cron(config, 'in_progress', settings);
  let items;
  try {
    items = await fullBackup(config, settings);
  } catch (error) {
    items = [{ kind: 'run', name: config.name, ok: false, error: redact(error.message).slice(0, 500) }];
  }
  const ok = items.every((item) => item.ok);
  await report(config, { source: config.name, type: 'full', startedAt, finishedAt: new Date().toISOString(), ok, items });
  await cron(config, ok ? 'ok' : 'error', settings);
  return ok;
}

async function deletions(settings) {
  const startedAt = new Date().toISOString();
  let items;
  try {
    items = await exportDeletions(config);
  } catch (error) {
    items = [{ kind: 'run', name: config.name, ok: false, error: redact(error.message).slice(0, 500) }];
  }
  const ok = items.every((item) => item.ok);
  await report(config, { source: config.name, type: 'deletions', startedAt, finishedAt: new Date().toISOString(), ok, items });
  if (!ok) await cron(config, 'error', settings);
}

if (process.argv[2] === 'once') {
  process.exit((await full(await readSettings(config, settingsFile))) ? 0 : 1);
}

for (;;) {
  const state = await readFile(stateFile, 'utf8').then(JSON.parse).catch(() => ({}));
  const settings = await readSettings(config, settingsFile);
  const due = dueNow(state, (settings ?? DEFAULT_SETTINGS).hourUtc, new Date());
  if (due) {
    const now = new Date().toISOString();
    if (due === 'full') {
      // A run that fails is tried again the next hour
      if (await full(settings)) state.fullAt = now;
    } else {
      await deletions(settings);
    }
    state.hourAt = now;
    await writeFile(stateFile, JSON.stringify(state));
  }
  await new Promise((done) => setTimeout(done, 60_000));
}
