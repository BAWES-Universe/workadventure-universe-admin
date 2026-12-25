/**
 * A settings page left open (or one from before an update) must not put an old address, visibility or map back.
 * For those settings the page says what it loaded, and a change is taken only while that is still what is saved.
 */
export const STALE_PAGE = 'This page is out of date. Reload before saving.';

/** True when `changes` would alter a guarded setting that the sender did not load as it is now. */
export function isStaleSave<T extends object>(
  loaded: Partial<T> | undefined,
  current: T,
  changes: { [K in keyof T]?: T[K] },
): boolean {
  return (Object.keys(changes) as (keyof T)[]).some(
    key => changes[key] !== undefined && changes[key] !== current[key] && loaded?.[key] !== current[key],
  );
}
