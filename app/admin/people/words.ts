/** How the People page says a moment: in the reader's own time, the way the picture words it. */

const day = (date: Date) => date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const time = (date: Date) => date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

export const dayWords = (iso: string) => day(new Date(iso));

/** "Today, 1:20 PM", "Yesterday, 6:12 PM", "Monday, 11:30 AM", or the day for anything a week old or more. */
export function momentWords(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const midnight = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(date)) / 86_400_000);
  if (days >= 7) return `${day(date)}, ${time(date)}`;
  const name = days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : date.toLocaleDateString('en-US', { weekday: 'long' });
  return `${name}, ${time(date)}`;
}

export function askedWords(iso: string, now: Date = new Date()): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - new Date(iso).getTime()) / 60_000));
  if (minutes < 1) return 'Asked just now';
  const [count, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 1440 ? [Math.floor(minutes / 60), 'hour'] : [Math.floor(minutes / 1440), 'day'];
  return `Asked ${count} ${unit}${count === 1 ? '' : 's'} ago`;
}
