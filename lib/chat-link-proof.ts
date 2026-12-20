import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The proof Game attaches when it saves a player's chat link (PUT /api/members/:identifier/chatId) after checking the Matrix id with the Matrix
 * server. The route is authenticated with WorkAdventure's one shared admin credential, which says nothing about whether Game made the check, so
 * Orbit stamps a link as verified (`users.matrix_chat_verified_at`) only for a request that carries a valid signature from a secret only Game
 * and Orbit hold (CHAT_LINK_PROOF_SECRET). The contract, byte for byte:
 *
 *   headers      X-Chat-Link-Issued-At: whole Unix seconds (UTC), decimal digits
 *                X-Chat-Link-Signature: 64 lowercase hex characters
 *   signature    HMAC-SHA256, key = the secret's UTF-8 bytes, over the UTF-8 string
 *                `chat-link-v1\n{identifier}\n{chatId}\n{issuedAt}` (single newlines, no trailing newline)
 *   identifier   the member identifier as Game puts it in the path, before URL-encoding (the decoded path segment)
 *   chatId       the exact `chatId` string of the JSON body
 *   fresh        |now - issuedAt| <= MAX_SKEW_SECONDS
 *
 * A secret that is missing or shorter than MIN_SECRET_LENGTH counts as unset: nothing is ever verified, and the route still saves the link.
 */
export const CHAT_LINK_ISSUED_AT_HEADER = 'x-chat-link-issued-at';
export const CHAT_LINK_SIGNATURE_HEADER = 'x-chat-link-signature';
export const MAX_SKEW_SECONDS = 120;
export const MIN_SECRET_LENGTH = 32;

export const chatLinkSigningString = (identifier: string, chatId: string, issuedAt: string): string => `chat-link-v1\n${identifier}\n${chatId}\n${issuedAt}`;

/** What Game computes. Exported so the contract has one reference implementation and the tests sign the same way. */
export function signChatLink(secret: string, identifier: string, chatId: string, issuedAt: string): string {
  return createHmac('sha256', Buffer.from(secret, 'utf8')).update(chatLinkSigningString(identifier, chatId, issuedAt), 'utf8').digest('hex');
}

/** True only for a well-formed, fresh signature made with the configured secret for exactly this identifier and chat id. Never throws. */
export function chatLinkProofIsValid(
  input: { identifier: string; chatId: string; issuedAt: string | null; signature: string | null },
  secret: string | undefined = process.env.CHAT_LINK_PROOF_SECRET,
  nowMs: number = Date.now()
): boolean {
  if (!secret || secret.length < MIN_SECRET_LENGTH) return false;
  const { issuedAt, signature } = input;
  if (!issuedAt || !signature || !/^\d{1,12}$/.test(issuedAt) || !/^[0-9a-f]{64}$/.test(signature)) return false;
  if (Math.abs(nowMs / 1000 - Number(issuedAt)) > MAX_SKEW_SECONDS) return false;
  const expected = Buffer.from(signChatLink(secret, input.identifier, input.chatId, issuedAt), 'hex');
  const given = Buffer.from(signature, 'hex');
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * Whether this Orbit can verify a chat link at all, as a machine code (never the value): null when the secret is set and long enough,
 * `proof_secret_missing` when it is unset, `proof_secret_too_short` when it is shorter than MIN_SECRET_LENGTH. Either way nothing is ever
 * stamped and every answer waits as `chat_link`. (A secret that differs from the game pusher's cannot be seen from here: the deploy check in the
 * migration notes, one signed PUT that returns `verified: true`, covers it.)
 */
export type ProofSetup = 'proof_secret_missing' | 'proof_secret_too_short' | null;
export function chatLinkProofSetup(secret: string | undefined = process.env.CHAT_LINK_PROOF_SECRET): ProofSetup {
  if (!secret) return 'proof_secret_missing';
  return secret.length < MIN_SECRET_LENGTH ? 'proof_secret_too_short' : null;
}
