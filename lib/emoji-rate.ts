/**
 * How many emojis one person may try to add from Orbit's screen in a minute: the same as the game allows. Making a picture
 * into an emoji costs the server work, so tries are counted, not only the ones that are kept. Held in this process.
 */
export const ADDS_PER_MINUTE = 20;
const WINDOW_MS = 60_000;

const tries = new Map<string, number[]>();

export function takeAdd(userId: string, now: number = Date.now()): boolean {
  const recent = (tries.get(userId) ?? []).filter((at) => now - at < WINDOW_MS);
  const allowed = recent.length < ADDS_PER_MINUTE;
  if (allowed) recent.push(now);
  tries.set(userId, recent);
  // Everyone whose minute has passed is let go of now and then
  if (tries.size > 1000) {
    for (const [id, times] of tries) if (times.every((at) => now - at >= WINDOW_MS)) tries.delete(id);
  }
  return allowed;
}
