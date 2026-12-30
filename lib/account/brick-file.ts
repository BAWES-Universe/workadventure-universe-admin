import { checkPublicHttpsUrl, safeBytes } from '@/lib/ai-key-fetch';
import { uploaderFile, type ChatPerson } from '@/lib/account/chat';

/** The most one file is read at: it is held in memory while it goes into the ZIP. */
const MAX_BYTES = 512 * 1024 ** 2;

/**
 * The bytes of a file a Brick keeps: by the uploader's bucket and id through the game, or from its lasting link. A link is
 * only ever fetched from a public https address, and a redirect (the uploader's own links send on to where the file is) is
 * checked the same way.
 */
export async function brickFileBytes(who: ChatPerson, row: { bucket: string | null; fileId: string | null; url: string | null }): Promise<Uint8Array> {
  if (row.bucket && row.fileId) return uploaderFile(who, { bucket: row.bucket, fileId: row.fileId });
  let address = row.url ?? '';
  for (let hop = 0; hop < 3; hop++) {
    const answer = await safeBytes(await checkPublicHttpsUrl(address), { maxBytes: MAX_BYTES, timeoutMs: 120_000, headers: { Accept: '*/*' } });
    if (!answer.ok) throw new Error(`A kept file could not be fetched: ${answer.reason}`);
    if (answer.status === 200) return answer.bytes;
    if (answer.status < 300 || answer.status >= 400 || !answer.location) throw new Error(`A kept file's address answered ${answer.status}`);
    address = new URL(answer.location, address).href;
  }
  throw new Error('A kept file’s address sends on too many times');
}
