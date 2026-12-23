// Everything the job backs up and where to, read from the environment. Nothing here is optional-by-default:
// a source that is named is backed up, and a missing destination is an error rather than a quiet skip.

const SOURCE = /^BACKUP_(POSTGRES|REDIS|DIR|BUCKET)_([A-Z0-9_]+)$/;

export const DEFAULT_SETTINGS = { hourUtc: 23, keepDaily: 7, keepWeekly: 4, keepMonthly: 6 };

/** An app's DATABASE_URL may carry its own library's settings, which psql and pg_dump refuse. */
function forPsql(value) {
  const [base, query] = value.split(/\?(.*)/s);
  const kept = (query ?? '').split('&').filter((part) => part && !/^(schema|connection_limit|pool_timeout|pgbouncer)=/.test(part));
  return kept.length ? `${base}?${kept.join('&')}` : base;
}

export function readConfig(env = process.env) {
  const sources = [];
  for (const [key, value] of Object.entries(env)) {
    const match = SOURCE.exec(key);
    if (!match || !value) continue;
    const kind = match[1].toLowerCase();
    sources.push({ kind, name: match[2].toLowerCase().replaceAll('_', '-'), value: kind === 'postgres' ? forPsql(value) : value });
  }
  sources.sort((a, b) => `${a.kind}:${a.name}`.localeCompare(`${b.kind}:${b.name}`));

  const missing = ['BACKUP_NAME', 'RESTIC_REPOSITORY', 'RESTIC_PASSWORD'].filter((key) => !env[key]);
  if (sources.length === 0) missing.push('at least one BACKUP_POSTGRES_*, BACKUP_REDIS_*, BACKUP_DIR_* or BACKUP_BUCKET_*');
  if (sources.some((s) => s.kind === 'bucket') && !env.BACKUP_FILES_DEST) missing.push('BACKUP_FILES_DEST');
  if (missing.length) throw new Error(`Backup is not configured. Missing: ${missing.join(', ')}`);
  if (!/^[a-z0-9-]{1,40}$/.test(env.BACKUP_NAME)) throw new Error('BACKUP_NAME must be up to 40 small letters, digits and dashes');

  return {
    name: env.BACKUP_NAME,
    sources,
    filesDest: env.BACKUP_FILES_DEST,
    orbitUrl: env.ORBIT_URL?.replace(/\/$/, ''),
    reportToken: env.BACKUP_REPORT_TOKEN,
    cronUrl: env.SENTRY_CRONS_URL,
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
