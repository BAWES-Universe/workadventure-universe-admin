import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { artifactBucket } from '@/lib/artifact-storage';
import { derivedKey } from '@/lib/encryption';

/**
 * Where the files with everything about a person are kept, and the list of erased accounts. Orbit's own storage, which also
 * serves public artifacts, so a person's file is ENCRYPTED there and only Orbit's signed-in route opens it.
 */
export interface AccountStore {
  put(key: string, body: AsyncIterable<Uint8Array>): Promise<void>;
  get(key: string): Promise<AsyncIterable<Uint8Array>>;
  remove(key: string): Promise<void>;
  /** The list of erased accounts, kept outside the database so restoring an old backup does not forget them. */
  noteErased(code: string, messages: string, cutoff: number): Promise<void>;
  erased(): Promise<{ code: string; messages: string; cutoff: number }[]>;
}

const MAGIC = Buffer.from('UAF1');
const NONCE = 12;
const TAG = 16;
const PURPOSE = 'universe-account-file';
const ERASED = 'erased-accounts/';

export async function* seal(body: AsyncIterable<Uint8Array>): AsyncGenerator<Buffer> {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv('aes-256-gcm', derivedKey(PURPOSE), nonce);
  yield Buffer.concat([MAGIC, nonce]);
  for await (const chunk of body) yield cipher.update(chunk);
  yield cipher.final();
  yield cipher.getAuthTag();
}

/** Opens as it reads. A file that was cut or changed throws at its end, so the download fails instead of looking whole. */
export async function* open(sealed: AsyncIterable<Uint8Array>): AsyncGenerator<Buffer> {
  let held = Buffer.alloc(0);
  let decipher: ReturnType<typeof createDecipheriv> | null = null;
  for await (const chunk of sealed) {
    held = Buffer.concat([held, chunk]);
    if (!decipher) {
      if (held.length < MAGIC.length + NONCE) continue;
      if (!held.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Not a kept file');
      decipher = createDecipheriv('aes-256-gcm', derivedKey(PURPOSE), held.subarray(MAGIC.length, MAGIC.length + NONCE));
      held = held.subarray(MAGIC.length + NONCE);
    }
    if (held.length > TAG) {
      yield decipher.update(held.subarray(0, held.length - TAG));
      held = held.subarray(held.length - TAG);
    }
  }
  if (!decipher || held.length !== TAG) throw new Error('Not a kept file');
  (decipher as import('node:crypto').DecipherGCM).setAuthTag(held);
  yield decipher.final();
}

export const bucketStore: AccountStore = {
  async put(key, body) {
    const { s3, bucket } = artifactBucket();
    await new Upload({ client: s3, params: { Bucket: bucket, Key: key, Body: Readable.from(seal(body), { objectMode: false }), ContentType: 'application/octet-stream', CacheControl: 'private, no-store' } }).done();
  },
  async get(key) {
    const { s3, bucket } = artifactBucket();
    const found = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (!found.Body) throw new Error('The file could not be read');
    return open(found.Body as AsyncIterable<Uint8Array>);
  },
  async remove(key) {
    const { s3, bucket } = artifactBucket();
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  },
  async noteErased(code, messages, cutoff) {
    const { s3, bucket } = artifactBucket();
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: `${ERASED}${code}.${messages}.${cutoff}`, Body: '', CacheControl: 'private, no-store' }));
  },
  async erased() {
    const { s3, bucket } = artifactBucket();
    const { ListObjectsV2Command } = await import('@aws-sdk/client-s3');
    const found: { code: string; messages: string; cutoff: number }[] = [];
    let next: string | undefined;
    do {
      const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: ERASED, ContinuationToken: next }));
      for (const object of page.Contents ?? []) {
        const [code, messages, cutoff] = (object.Key ?? '').slice(ERASED.length).split('.');
        if (/^[0-9a-f]{64}$/.test(code) && /^[0-9]+$/.test(cutoff)) found.push({ code, messages: messages === 'keep' ? 'keep' : 'erase', cutoff: Number(cutoff) });
      }
      next = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (next);
    return found;
  },
};

let current: AccountStore = bucketStore;
export const accountStore = (): AccountStore => current;
/** Tests put their own in place. */
export const useAccountStore = (store: AccountStore | null): void => {
  current = store ?? bucketStore;
};
