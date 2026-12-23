const hour = (value) => value.slice(0, 13);

/** What is due: 'full', 'deletions' or null. Never more than one thing in the same clock hour. */
export function dueNow(state, hourUtc, now) {
  const iso = now.toISOString();
  if (state.hourAt && hour(state.hourAt) === hour(iso)) return null;
  // The most recent moment the nightly run was meant to start
  const meant = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUtc));
  if (meant > now) meant.setUTCDate(meant.getUTCDate() - 1);
  // The first start runs at once, so a wrong setting shows today rather than tonight
  if (!state.fullAt || new Date(state.fullAt) < meant) return 'full';
  return 'deletions';
}
