// The service: a full backup every night, the deletion lists every hour, and what failed again after a growing wait.
// `node main.mjs once` runs one full backup.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_SETTINGS, readConfig } from './config.mjs';
import { describe } from './errors.mjs';
import { setTimeLimit } from './exec.mjs';
import { separateSpace } from './guard.mjs';
import { clearLeftovers, stopOnSignal, takeRunLock } from './lifecycle.mjs';
import { cron, report, settings as readSettings } from './report.mjs';
import { exportDeletions, fullBackup, itemKey } from './run.mjs';
import { dueNow, retryAfter } from './schedule.mjs';

const config = readConfig();
stopOnSignal();
await mkdir(config.stateDir, { recursive: true });
const stateFile = join(config.stateDir, 'state.json');
const settingsFile = join(config.stateDir, 'settings.json');

/** Alone: a second run or a restore waits its turn. */
async function alone(settings, work) {
  const release = await takeRunLock(config.name);
  try {
    clearLeftovers();
    setTimeLimit((settings ?? DEFAULT_SETTINGS).commandMinutes);
    return await work();
  } finally {
    await release();
  }
}

const failedRun = (error) => ({ kind: 'run', name: config.name, ok: false, error: describe(error).slice(0, 500) });

async function backup(settings, { only, previous = [] } = {}) {
  return alone(settings, async () => {
    const startedAt = new Date().toISOString();
    await cron(config, 'in_progress', settings);
    let items;
    try {
      await separateSpace();
      items = await fullBackup(config, settings, { defaults: DEFAULT_SETTINGS, only, previous });
    } catch (error) {
      items = [...previous.filter((item) => itemKey(item)), failedRun(error)];
    }
    const ok = items.every((item) => item.ok);
    await report(config, { source: config.name, type: 'full', startedAt, finishedAt: new Date().toISOString(), ok, items });
    await cron(config, ok ? 'ok' : 'error', settings);
    return { ok, items };
  });
}

async function deletions(settings) {
  return alone(settings, async () => {
    const startedAt = new Date().toISOString();
    let items;
    try {
      await separateSpace();
      items = await exportDeletions(config, settings ?? DEFAULT_SETTINGS);
    } catch (error) {
      items = [failedRun(error)];
    }
    const ok = items.every((item) => item.ok);
    await report(config, { source: config.name, type: 'deletions', startedAt, finishedAt: new Date().toISOString(), ok, items });
    if (!ok) await cron(config, 'error', settings);
  });
}

if (process.argv[2] === 'once') {
  process.exit((await backup(await readSettings(config, settingsFile))).ok ? 0 : 1);
}

for (;;) {
  try {
    const state = await readFile(stateFile, 'utf8').then(JSON.parse).catch(() => ({}));
    const settings = await readSettings(config, settingsFile);
    const due = dueNow(state, (settings ?? DEFAULT_SETTINGS).hourUtc, new Date());
    if (due) {
      const startedAt = new Date().toISOString();
      if (due === 'deletions') {
        await deletions(settings);
      } else {
        const retry = due === 'retry' ? state.retry : null;
        const { items } = await backup(settings, retry?.keys ? { only: new Set(retry.keys), previous: state.items } : {});
        if (!retry) state.ranAt = startedAt;
        state.items = items;
        state.retry = retryAfter(items, itemKey, retry?.attempt ?? 0, new Date());
      }
      // A retry covers only what failed, so it does not stand in for this hour's lists
      if (due !== 'retry') state.hourAt = startedAt;
      await writeFile(stateFile, JSON.stringify(state));
    }
  } catch (error) {
    console.error(`[backup] ${describe(error)}`);
    await cron(config, 'error', null);
  }
  await new Promise((done) => setTimeout(done, 60_000));
}
