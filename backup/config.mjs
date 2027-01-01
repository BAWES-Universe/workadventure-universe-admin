// Everything the job backs up and where to, read from the environment. Nothing here is optional-by-default:
// a source that is named is backed up, and a missing destination or alert is an error rather than a quiet skip.

const SOURCE = /^BACKUP_(POSTGRES|REDIS|DIR|BUCKET)_([A-Z0-9_]+)$/;

/** What Orbit answers until an admin changes it. */
export const DEFAULT_SETTINGS = { hourUtc: 23, keepDaily: 7, keepWeekly: 4, keepMonthly: 6, dropPercent: 50, minimumDays: 7, wholeDays: 31, repackGigabytes: 20, commandMinutes: 180 };

export function readConfig(env = process.env) {
  const sources = [];
  for (const [key, value] of Object.entries(env)) {
    const match = SOURCE.exec(key);
    if (!match || !value) continue;
    sources.push({ kind: match[1].toLowerCase(), name: match[2].toLowerCase().replaceAll('_', '-'), value });
  }
  sources.sort((a, b) => `${a.kind}:${a.name}`.localeCompare(`${b.kind}:${b.name}`));

  const missing = ['BACKUP_NAME', 'RESTIC_REPOSITORY', 'RESTIC_PASSWORD', 'BACKUP_FILES_DEST', 'ORBIT_URL', 'BACKUP_REPORT_TOKEN', 'SENTRY_CRONS_URL'].filter((key) => !env[key]);
  if (sources.length === 0) missing.push('at least one BACKUP_POSTGRES_*, BACKUP_REDIS_*, BACKUP_DIR_* or BACKUP_BUCKET_*');
  if (missing.length) throw new Error(`Backup is not configured. Missing: ${missing.join(', ')}`);
  if (!/^[a-z0-9-]{1,40}$/.test(env.BACKUP_NAME)) throw new Error('BACKUP_NAME must be up to 40 small letters, digits and dashes');

  const orbit = URL.parse(env.ORBIT_URL);
  if (orbit?.protocol !== 'https:') throw new Error('ORBIT_URL must use HTTPS');

  return {
    name: env.BACKUP_NAME,
    sources,
    filesDest: env.BACKUP_FILES_DEST,
    orbitUrl: orbit.href.replace(/\/$/, ''),
    reportToken: env.BACKUP_REPORT_TOKEN,
    cronUrl: env.SENTRY_CRONS_URL,
    stateDir: env.BACKUP_STATE_DIR || '/state',
  };
}

/** Takes passwords and tokens out of anything that is about to be logged or sent. */
export function redact(text, env = process.env) {
  let out = String(text).replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, '$1***@');
  for (const [key, value] of Object.entries(env)) {
    if (value && value.length >= 6 && /(PASSWORD|SECRET|TOKEN|KEY|PASS)/.test(key)) out = out.replaceAll(value, '***');
  }
  return out;
}
