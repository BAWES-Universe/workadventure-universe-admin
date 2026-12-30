import { chatLinkProofIsValid, chatLinkProofSetup, chatLinkSigningString, MAX_SKEW_SECONDS, MIN_SECRET_LENGTH, signChatLink } from '@/lib/chat-link-proof';

/** The signing contract for a chat link (see lib/chat-link-proof.ts). Game signs the same way; nothing here needs a database. */
const SECRET = 'a-shared-secret-of-at-least-32-chars!!';
const NOW = 1_766_199_600_000;
const issuedAt = String(NOW / 1000);
const base = { identifier: 'member-uuid-1', chatId: '@alice:matrix.example.test' };
const signed = (over: Partial<{ identifier: string; chatId: string; issuedAt: string }> = {}) => {
  const fields = { ...base, issuedAt, ...over };
  return { identifier: fields.identifier, chatId: fields.chatId, issuedAt: fields.issuedAt, signature: signChatLink(SECRET, fields.identifier, fields.chatId, fields.issuedAt) };
};
const valid = (input: Parameters<typeof chatLinkProofIsValid>[0], secret: string | undefined = SECRET, now = NOW) => chatLinkProofIsValid(input, secret, now);

describe('the chat-link proof', () => {
  const previousSecret = process.env.CHAT_LINK_PROOF_SECRET;
  // Each test starts with no secret in the environment (whatever the developer has set) and leaves the environment as it found it.
  beforeEach(() => {
    delete process.env.CHAT_LINK_PROOF_SECRET;
  });
  afterEach(() => {
    if (previousSecret === undefined) delete process.env.CHAT_LINK_PROOF_SECRET;
    else process.env.CHAT_LINK_PROOF_SECRET = previousSecret;
  });

  it('has the documented string to sign and a known answer', () => {
    expect(chatLinkSigningString('m', '@a:b', '1')).toBe('chat-link-v1\nm\n@a:b\n1');
    // A fixed vector the game's own test can check against: HMAC-SHA256, hex
    // Computed outside this code (Python hmac/hashlib); the game's own test must produce the same hex
    expect(signChatLink(SECRET, 'member-uuid-1', '@alice:matrix.example.test', '1766199600')).toBe('6e7074ef0ed821542099f06b6d9935fcc776b666306ac348a665fe0e8fb01a17');
  });

  it('accepts a fresh signature for this identifier and chat id', () => {
    expect(valid(signed())).toBe(true);
    expect(valid(signed({ issuedAt: String(NOW / 1000 - MAX_SKEW_SECONDS) }))).toBe(true);
    expect(valid(signed({ issuedAt: String(NOW / 1000 + MAX_SKEW_SECONDS) }))).toBe(true);
  });

  it.each([
    ['another secret', (s: ReturnType<typeof signed>) => ({ ...s, signature: signChatLink('another-secret-of-at-least-32-chars!', s.identifier, s.chatId, s.issuedAt) })],
    ['another member', (s: ReturnType<typeof signed>) => ({ ...s, identifier: 'member-uuid-2' })],
    ['another chat id', (s: ReturnType<typeof signed>) => ({ ...s, chatId: '@bob:matrix.example.test' })],
    ['another time (the signature was made for a different issuedAt)', (s: ReturnType<typeof signed>) => ({ ...s, issuedAt: String(NOW / 1000 + 1) })],
    ['a missing signature', (s: ReturnType<typeof signed>) => ({ ...s, signature: null })],
    ['a missing time', (s: ReturnType<typeof signed>) => ({ ...s, issuedAt: null })],
    ['an upper-case signature', (s: ReturnType<typeof signed>) => ({ ...s, signature: s.signature.toUpperCase() })],
    ['a short signature', (s: ReturnType<typeof signed>) => ({ ...s, signature: s.signature.slice(0, 62) })],
    ['a non-hex signature', (s: ReturnType<typeof signed>) => ({ ...s, signature: 'z'.repeat(64) })],
    ['a time that is not whole seconds', (s: ReturnType<typeof signed>) => ({ ...s, issuedAt: `${NOW / 1000}.5` })],
    ['a signature that expired', () => signed({ issuedAt: String(NOW / 1000 - MAX_SKEW_SECONDS - 1) })],
    ['a signature from the future', () => signed({ issuedAt: String(NOW / 1000 + MAX_SKEW_SECONDS + 1) })],
  ])('refuses %s', (_name, change) => {
    expect(valid(change(signed()))).toBe(false);
  });

  it('never verifies when the secret is unset or too short', () => {
    delete process.env.CHAT_LINK_PROOF_SECRET;
    expect(chatLinkProofIsValid(signed(), undefined, NOW)).toBe(false);
    expect(valid(signed(), '')).toBe(false);
    const short = 'x'.repeat(MIN_SECRET_LENGTH - 1);
    expect(valid({ ...signed(), signature: signChatLink(short, base.identifier, base.chatId, issuedAt) }, short)).toBe(false);
    const exact = 'x'.repeat(MIN_SECRET_LENGTH);
    expect(valid({ ...signed(), signature: signChatLink(exact, base.identifier, base.chatId, issuedAt) }, exact)).toBe(true);
  });

  it('does not let a field slide into the next (a newline in the identifier cannot forge another chat id)', () => {
    const forged = signChatLink(SECRET, 'member-uuid-1\n@alice:matrix.example.test', '1766199600', '1766199600');
    expect(valid({ identifier: 'member-uuid-1', chatId: '@alice:matrix.example.test', issuedAt, signature: forged })).toBe(false);
  });

  it('names why nothing can be verified, as a code and never the value (and reads the environment when given no secret)', () => {
    expect(chatLinkProofSetup()).toBe('proof_secret_missing');
    expect(chatLinkProofSetup(undefined)).toBe('proof_secret_missing');
    expect(chatLinkProofSetup('')).toBe('proof_secret_missing');
    expect(chatLinkProofSetup('x'.repeat(MIN_SECRET_LENGTH - 1))).toBe('proof_secret_too_short');
    expect(chatLinkProofSetup('x'.repeat(MIN_SECRET_LENGTH))).toBeNull();
    process.env.CHAT_LINK_PROOF_SECRET = SECRET;
    expect(chatLinkProofSetup()).toBeNull();
  });
});
