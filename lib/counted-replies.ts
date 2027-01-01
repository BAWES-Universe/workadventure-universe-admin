import { createHash } from 'node:crypto';

/**
 * Which usage rows are a reply in the window of the person who pays: one that did not fail, and any call made for a visitor of
 * their website (item 73), failed or not. A stranger asks for those, so once the provider was called it counts.
 */
export const COUNTS_AS_REPLY = { OR: [{ error: false }, { channel: 'website' }] };

/** The one id a website reply's usage row is written under, made from the Brick and the bot server's own id for the call. */
export const websiteReportKey = (botId: string, ownId: string) => createHash('sha256').update(`${botId}:${ownId}`).digest('hex').slice(0, 36);
