import type { ArtifactKind } from '@/lib/artifacts';

/** The badge the game draws on a card, in the same words and colours, so a shared link looks like what people saw in the chat. */
export function artifactKindLabel(kind: ArtifactKind): { badge: string; color: string } {
  switch (kind) {
    case 'app':
      return { badge: 'APP', color: '#7c3aed' };
    case 'page':
      return { badge: 'PAGE', color: '#2563eb' };
    case 'markdown':
      return { badge: 'DOC', color: '#0f766e' };
    case 'svg':
      return { badge: 'SVG', color: '#be185d' };
  }
}

/** "Mini app", "Page"...: what the game's card says the artifact is, in the same words. */
export function artifactKindName(kind: ArtifactKind): string {
  switch (kind) {
    case 'app':
      return 'Mini app';
    case 'page':
      return 'Page';
    case 'markdown':
      return 'Document';
    case 'svg':
      return 'Drawing';
  }
}

// "Brick" as a word of its own, or starting one inside "BigBossBrick". Not the end of "Kubrick". No lookbehind:
// older Safari cannot read it.
const SAYS_BRICK = /(?:^|[^\p{L}])(?:bricks?|(?:ال)?بريك)(?!\p{L})/iu;
const JOINED_BRICK = /\p{Ll}Bricks?(?!\p{L})/u;

/** A Brick's name as a credit says it: "Midas Brick", so people know Midas is a Brick. A name that already says so is left as it is. */
export function brickCalled(name: string): string {
  const said = name.trim();
  return !said || SAYS_BRICK.test(said) || JOINED_BRICK.test(said) ? said : `${said} Brick`;
}

/** Who a page is by, as its link shows it: the person with their Brick, or the Brick alone when there is no name to show. */
export function artifactCredit(view: { makerName: string; byName: string | null }): string {
  const brick = brickCalled(view.makerName);
  return view.byName ? `${view.byName} with ${brick}` : brick;
}
