/**
 * A settings page left open (or one from before an update) must not put an old address, visibility or map back.
 * For those settings the page says what it loaded, and a change is taken only while that is still what is saved.
 */
export type StaleKind = 'room' | 'world' | 'universe';

export const staleTitle = (kind: StaleKind) => `Someone else changed this ${kind}`;

export const STALE_ADVICE = 'What you typed is still here. Copy it first, then reload.';

/** A page from before an update says nothing about what it loaded, and nobody else may have changed anything. */
export const staleMessage = (kind: StaleKind, loaded: unknown) =>
  `${loaded ? staleTitle(kind) : 'This page is out of date'}. ${STALE_ADVICE}`;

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
