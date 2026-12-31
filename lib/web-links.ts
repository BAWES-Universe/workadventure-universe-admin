export type ProfileLink = { label: string; url: string };

/** A profile's links as others may be given them: web addresses only, so an old javascript: or data: one never runs for whoever opens it. */
export function webLinks(value: unknown): ProfileLink[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((link: Partial<ProfileLink> | null) =>
    typeof link?.label === 'string' && typeof link.url === 'string' && /^https?:\/\//i.test(link.url) ? [{ label: link.label, url: link.url }] : []);
}
