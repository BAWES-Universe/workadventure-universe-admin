/**
 * Whether two values of a profile field say the same thing: used by the editor to send only what was changed, and by the save to tell
 * whether what a changed field was loaded as is still what is kept. Safe for the browser.
 */
export const PROFILE_FIELDS = ['name', 'bio', 'links', 'address'] as const;

const text = (value: unknown) => (typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '');

const pairs = (value: unknown) =>
  (Array.isArray(value) ? value : [])
    .map((link) => [text((link as { label?: unknown } | null)?.label), text((link as { url?: unknown } | null)?.url)])
    .filter(([label, url]) => label || url);

export function sameField(field: (typeof PROFILE_FIELDS)[number], a: unknown, b: unknown): boolean {
  return field === 'links' ? JSON.stringify(pairs(a)) === JSON.stringify(pairs(b)) : text(a) === text(b);
}
