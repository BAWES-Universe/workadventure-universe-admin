/**
 * A person's name as a public page or card may show it, or null when there is none to show. An account that never picked a name can carry an
 * email address over from sign-in: that is never shown.
 */
export function shownName(value: string | null | undefined): string | null {
  const name = value?.trim();
  return name && !/\S@\S+\.\S/.test(name) ? name : null;
}
