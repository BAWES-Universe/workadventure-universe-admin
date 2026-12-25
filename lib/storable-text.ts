import { LONE_SURROGATE } from '@/lib/artifacts';

const NUL = /\u0000/g;
const storableText = (text: string): string => text.replace(NUL, '').replace(LONE_SURROGATE, '\uFFFD');

/** The same JSON with what Postgres refuses to keep taken out of its texts and names: a NUL, and half an emoji on its own. */
export function storable<T>(value: T): T {
  if (typeof value === 'string') return storableText(value) as T;
  if (Array.isArray(value)) return value.map((one) => storable(one)) as T;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name, one]) => [storableText(name), storable(one)])) as T;
}
