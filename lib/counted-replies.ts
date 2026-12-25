/**
 * Which usage rows are a reply in the window of the person who pays: one that did not fail, and any call made for a visitor of
 * their website (item 73), failed or not. A stranger asks for those, so once the provider was called it counts.
 */
export const COUNTS_AS_REPLY = { OR: [{ error: false }, { channel: 'website' }] };
