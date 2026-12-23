// Tells Orbit what happened, and tells Sentry's cron monitor, which also alerts when nothing is heard at all.
import { readFile, writeFile } from 'node:fs/promises';
import { DEFAULT_SETTINGS, redact } from './config.mjs';

async function send(url, options = {}, attempts = 3) {
  let last;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(url, { ...options, signal: AbortSignal.timeout(20_000) });
      if (response.ok) return response;
      last = new Error(`answered ${response.status}`);
    } catch (error) {
      last = error;
    }
    if (attempt < attempts) await new Promise((done) => setTimeout(done, attempt * 2000));
  }
  throw last;
}

/**
 * status: in_progress, ok or error. The schedule is sent along, so Sentry creates the monitor itself, follows the hour
 * set in Orbit, and alerts when a night passes with no word. A monitor that cannot be reached never stops a backup.
 */
export async function cron(config, status, settings) {
  if (!config.cronUrl) return;
  const { hourUtc } = settings ?? DEFAULT_SETTINGS;
  await send(config.cronUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status, monitor_config: { schedule: { type: 'crontab', value: `0 ${hourUtc} * * *` }, timezone: 'UTC', checkin_margin: 60, max_runtime: 180 } }),
  }).catch((error) => console.error(`[backup] Sentry monitor not told: ${redact(error.message)}`));
}

export async function report(config, body) {
  console.log(`[backup] ${redact(JSON.stringify(body))}`);
  if (!config.orbitUrl) return;
  await send(`${config.orbitUrl}/api/backups/report`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.reportToken}`, 'content-type': 'application/json' },
    body: redact(JSON.stringify(body)),
  }).catch((error) => console.error(`[backup] Orbit not told: ${redact(error.message)}`));
}

/**
 * The hour and how long copies are kept, as set in Orbit. When Orbit cannot be asked, the last answer is used;
 * with no answer ever, null, and nothing is pruned: a default must not delete what a setting meant to keep.
 */
export async function settings(config, stateFile) {
  if (!config.orbitUrl) return DEFAULT_SETTINGS;
  try {
    const response = await send(`${config.orbitUrl}/api/backups/config`, { headers: { authorization: `Bearer ${config.reportToken}` } });
    const answer = await response.json();
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (!Number.isInteger(answer[key])) throw new Error(`no ${key} in the answer`);
    }
    await writeFile(stateFile, JSON.stringify(answer)).catch(() => {});
    return answer;
  } catch (error) {
    console.error(`[backup] Settings not read from Orbit: ${redact(error.message)}`);
    return readFile(stateFile, 'utf8').then(JSON.parse).catch(() => null);
  }
}
