import { timeAgo } from '@/lib/time-ago';

/** "Last seen 3 hours ago"; beyond a week only the day is kept, so only the day is said. */
export function seenText(lastSeenAt: Date | string | null, now: Date = new Date()): string {
  if (!lastSeenAt) return 'Not seen yet';
  const seen = new Date(lastSeenAt);
  if (now.getTime() - seen.getTime() < 7 * 86_400_000) return `Last seen ${timeAgo(seen, now)}`;
  return `Last seen ${seen.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}`;
}
