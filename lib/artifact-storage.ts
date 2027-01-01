import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectsCommand, CopyObjectCommand } from '@aws-sdk/client-s3';
import { ArtifactError } from '@/lib/artifacts';
import { storedWithLinkOpener, withoutLinkOpener } from '@/lib/page-links';

/**
 * The files of live artifacts (game #1422): one small file per version, in a bucket of their own, with the songs, images
 * and videos it carries beside it (#1510). The bucket is served
 * from an address that is not bawes.net (ARTIFACTS_PUBLIC_URL), so a page that runs from it can never reach the
 * sign-in or the game. Orbit is the only one that writes to it; the bot server and the game go through Orbit's routes.
 *
 * ARTIFACTS_S3_BUCKET, ARTIFACTS_S3_ENDPOINT, ARTIFACTS_S3_ACCESS_KEY_ID, ARTIFACTS_S3_SECRET_ACCESS_KEY (and
 * ARTIFACTS_S3_REGION, "auto" for R2) say where to write; ARTIFACTS_PUBLIC_URL is the address the files are served from.
 * Without them every route answers 503, and nothing else in Orbit notices.
 */
export interface ArtifactFiles {
  put(key: string, body: string | Uint8Array, contentType: string): Promise<void>;
  get(key: string, signal?: AbortSignal): Promise<string>;
  /** The bucket's own mark of a file's bytes, without reading them. Every file here is put in one piece and a copy keeps it. */
  etag(key: string, signal?: AbortSignal): Promise<string>;
  /** A file's bytes, or the part asked for, as they come from the bucket: for the media of a private artifact (game #1994). */
  read(key: string, range?: { start: number; end: number }): Promise<ReadableStream<Uint8Array> | Uint8Array>;
  /** A copy inside the bucket, for media a new version keeps from an older one; nothing passes through Orbit. */
  copy(fromKey: string, toKey: string): Promise<void>;
  remove(keys: string[]): Promise<void>;
  /** The address a file is served from (opens in the locked box). */
  urlFor(key: string): string;
}

/** The bucket answered that there is no such file, as opposed to not answering, or failing. */
export const isNoSuchFile = (error: unknown): boolean => ['NoSuchKey', 'NotFound'].includes((error as { name?: unknown } | null)?.name as string);

let client: S3Client | null = null;

function config() {
  const bucket = process.env.ARTIFACTS_S3_BUCKET;
  const endpoint = process.env.ARTIFACTS_S3_ENDPOINT;
  const accessKeyId = process.env.ARTIFACTS_S3_ACCESS_KEY_ID;
  const secretAccessKey = process.env.ARTIFACTS_S3_SECRET_ACCESS_KEY;
  const publicUrl = process.env.ARTIFACTS_PUBLIC_URL;
  if (!bucket || !endpoint || !accessKeyId || !secretAccessKey || !publicUrl) {
    throw new ArtifactError('storage_not_configured', 503, 'Artifact storage is not set up on this Orbit.');
  }
  return { bucket, endpoint, accessKeyId, secretAccessKey, publicUrl: publicUrl.replace(/\/+$/, '') };
}

function s3(): { s3: S3Client; bucket: string } {
  const { bucket, endpoint, accessKeyId, secretAccessKey } = config();
  client ??= new S3Client({
    region: process.env.ARTIFACTS_S3_REGION || 'auto',
    endpoint,
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
  });
  return { s3: client, bucket };
}

/** The bucket's client, for what is not an artifact's file (a Brick computer's saved copy, which lives under a key of its own). */
export function artifactBucket(): { s3: S3Client; bucket: string } {
  return s3();
}

/** How every file is served: a file at a key never changes. */
export const FILE_CACHE = 'public, max-age=31536000, immutable';

export const artifactFiles: ArtifactFiles = {
  async put(key, body, contentType) {
    const { s3: s3Client, bucket } = s3();
    // A page is stored as it is served: with the script that opens its links in a new tab (lib/page-links.ts)
    const stored = typeof body === 'string' && contentType.startsWith('text/html') ? storedWithLinkOpener(body) : body;
    await s3Client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: stored, ContentType: contentType, CacheControl: FILE_CACHE }));
  },
  async get(key, signal) {
    const { s3: s3Client, bucket } = s3();
    const found = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal });
    if (!found.Body) throw new ArtifactError('file_missing', 502, 'The file of this version could not be read.');
    const text = await found.Body.transformToString('utf-8');
    // What is read back is what was written
    return key.endsWith('.html') ? withoutLinkOpener(text) : text;
  },
  async etag(key, signal) {
    const { s3: s3Client, bucket } = s3();
    const found = await s3Client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal });
    if (!found.ETag) throw new ArtifactError('file_missing', 502, 'The file could not be read.');
    return found.ETag;
  },
  async read(key, range) {
    const { s3: s3Client, bucket } = s3();
    const found = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key, ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}) }));
    if (!found.Body) throw new ArtifactError('file_missing', 502, 'The file could not be read.');
    return found.Body.transformToWebStream() as ReadableStream<Uint8Array>;
  },
  async copy(fromKey, toKey) {
    const { s3: s3Client, bucket } = s3();
    // The type and caching headers come with it. The keys only hold letters, digits and . _ - /, so nothing to escape
    await s3Client.send(new CopyObjectCommand({ Bucket: bucket, Key: toKey, CopySource: `${bucket}/${fromKey}` }));
  },
  async remove(keys) {
    if (keys.length === 0) return;
    const { s3: s3Client, bucket } = s3();
    // One request holds up to 1000 keys; a chat never comes near it
    for (let start = 0; start < keys.length; start += 1000) {
      const result = await s3Client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys.slice(start, start + 1000).map((Key) => ({ Key })), Quiet: true } }));
      // A delete that only partly worked still answers 200, with the files it could not remove listed
      if (result.Errors?.length) throw new Error(`The bucket would not remove ${result.Errors.length} file(s), first: ${result.Errors[0].Key}: ${result.Errors[0].Code}`);
    }
  },
  urlFor(key) {
    return `${config().publicUrl}/${key}`;
  },
};
