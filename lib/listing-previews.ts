import { configuredOrigin } from './origin-policy';
import { keys, shelfPicture } from './artifact-picture';
import { artifactFiles } from './artifact-storage';

export type PublicMedia = { pictures?: { card: string | null; clip: string | null }; line?: string | null };
export type ListingMedia = { mediaKeys?: unknown; pick?: string; blankTitle?: boolean; introduction?: string | null };
/** Consume the fields selected IN the guarded listing query. No second read of a potentially newer version. */
export function listedMedia<T extends ListingMedia & { kind: string; subjectId: string; version: number }>(item: T) {
  const { mediaKeys, pick, blankTitle, introduction, ...visible } = item;
  const template = item.kind === 'brick_template';
  const map = keys(mediaKeys);
  const still = shelfPicture({ pictures: map, choice: pick, blank: blankTitle }, 'card');
  const origin = configuredOrigin();
  const media: PublicMedia = {};
  if (introduction) media.line = introduction;
  try {
    if (template && origin)
      media.pictures = { card: `${origin}/templates/${encodeURIComponent(item.subjectId)}/cover.jpg?v=${item.version}&size=card`, clip: null };
    else if (still) media.pictures = { card: artifactFiles.urlFor(still), clip: map.clip ? artifactFiles.urlFor(map.clip) : null };
  } catch {
    /* A missing bucket must never hide an entry. */
  }
  return { ...visible, ...media };
}
