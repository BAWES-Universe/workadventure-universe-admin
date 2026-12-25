import { createHmac, timingSafeEqual } from 'node:crypto';
import { derivedKey } from '@/lib/encryption';

/**
 * Proof that a page was really opened by its link. An id alone must never say that a page exists (see the access matrix),
 * so only someone who was shown it, and kept this proof, is later told that it isn't published any more. Nothing about
 * who opened what is stored: the proof is made from the id and the server's key, and the game or the browser keeps it.
 */
const PURPOSE = 'artifact-seen';

/** Undefined when the server has no key to make one with: the page still opens, and nobody is told anything new. */
export function seenProof(artifactId: string): string | undefined {
  try {
    return createHmac('sha256', derivedKey(PURPOSE)).update(artifactId).digest('base64url');
  } catch {
    return undefined;
  }
}

export function provesSeen(artifactId: string, proof: unknown): boolean {
  if (typeof proof !== 'string') return false;
  const expected = seenProof(artifactId);
  if (!expected) return false;
  const given = Buffer.from(proof);
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}
