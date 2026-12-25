/**
 * Room addresses that belong to "Walk through it first" (lib/try-map.ts). No room may take one: the game would then say
 * nothing is saved in a shared room that does save.
 */
export const isWalkThroughAddress = (slug: string) => /^_(try|check)-/.test(slug);

export const WALK_THROUGH_ADDRESS = 'Room addresses cannot start with "_try-" or "_check-".';
