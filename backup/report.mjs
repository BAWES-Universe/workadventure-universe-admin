// Tells Orbit what happened, and tells Sentry's cron monitor, which also alerts when nothing is heard at all.
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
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
  const { hourUtc } = settings ?? DEFAULT_SETTINGS;
  await send(config.cronUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status, monitor_config: { schedule: { type: 'crontab', value: `0 ${hourUtc} * * *` }, timezone: 'UTC', checkin_margin: 60, max_runtime: 180 } }),
  }).catch((error) => console.error(`[backup] Sentry monitor not told: ${redact(error.message)}`));
}

function redactFields(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactFields);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, redactFields(field)]));
  }
  return value;
}

export async function report(config, body) {
  const json = JSON.stringify(redactFields(body));
  console.log(`[backup] ${json}`);
  await send(`${config.orbitUrl}/api/backups/report`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.reportToken}`, 'content-type': 'application/json' },
    redirect: 'error',
    body: json,
  }).catch((error) => console.error(`[backup] Orbit not told: ${redact(error.message)}`));
}

/**
 * The values set in Orbit. When Orbit cannot be asked, the last answer is used; with no answer ever, null, and nothing
 * is removed: a default must not delete what a setting meant to keep.
 */
export async function settings(config, stateFile) {
  try {
    const response = await send(`${config.orbitUrl}/api/backups/config`, { redirect: 'error', headers: { authorization: `Bearer ${config.reportToken}` } });
    const answer = await response.json();
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (!Number.isInteger(answer[key])) throw new Error(`no ${key} in the answer`);
    }
    const temp = `${stateFile}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(answer), { flag: 'wx', mode: 0o600 });
      await rename(temp, stateFile);
    } catch (error) {
      // Caching is best effort. A previous complete cache stays in place.
      if (error.code !== 'EEXIST') await rm(temp, { force: true }).catch(() => {});
    }
    return answer;
  } catch (error) {
    console.error(`[backup] Settings not read from Orbit: ${redact(error.message)}`);
    return readFile(stateFile, 'utf8').then(JSON.parse).catch(() => null);
  }
}
