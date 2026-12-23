const hour = (value) => value.slice(0, 13);
const LONGEST_WAIT_HOURS = 12;

/** What is due: 'full' once a night, 'retry' of what failed, 'deletions' once an hour, or null. */
export function dueNow(state, hourUtc, now) {
  // The most recent moment the nightly run was meant to start
  const meant = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUtc));
  if (meant > now) meant.setUTCDate(meant.getUTCDate() - 1);
  // The first start runs at once, so a wrong setting shows today rather than tonight
  if (!state.ranAt || new Date(state.ranAt) < meant) return 'full';
  if (state.retry && new Date(state.retry.at) <= now) return 'retry';
  if (state.hourAt && hour(state.hourAt) === hour(now.toISOString())) return null;
  return 'deletions';
}

/** After a run: what to try again and when, each wait twice the last. Held copies are not tried again. */
export function retryAfter(items, keyOf, attempt, now) {
  const failed = items.filter((item) => !item.ok && !item.held);
  if (failed.length === 0) return null;
  const wait = Math.min(2 ** attempt, LONGEST_WAIT_HOURS);
  // A failure of the run itself has no one source: everything is done again
  const keys = failed.some((item) => item.kind === 'run') ? null : [...new Set(failed.map(keyOf).filter(Boolean))];
  return { attempt: attempt + 1, at: new Date(now.getTime() + wait * 3_600_000).toISOString(), keys };
}
