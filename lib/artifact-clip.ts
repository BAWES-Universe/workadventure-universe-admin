import sharp from 'sharp';
import { playSchema } from '@/lib/artifact-play';
import { previewRequest } from '@/lib/preview-service';

export interface ArtifactClip {
  clip: Buffer;
  moments: { card: Buffer; link: Buffer }[];
}

async function moment(encoded: unknown): Promise<ArtifactClip['moments'][number]> {
  if (typeof encoded !== 'string') throw new Error('Missing moment');
  const bytes = Buffer.from(encoded, 'base64');
  const image = sharp(bytes, { limitInputPixels: 480 * 288 });
  const { format, width, height } = await image.metadata();
  if (format !== 'png' || width !== 480 || height !== 288) throw new Error('Invalid moment');
  const card = await image.clone().resize(740, 444).webp({ quality: 80 }).toBuffer();
  const link = await image.clone().resize(1200, 630).jpeg({ quality: 85 }).toBuffer();
  if (link.length >= 600_000) throw new Error('Moment too large');
  return { card, link };
}

/** Call only for an eligible shared app. The worker supplies the same pictureDocument and bounded media as its still. */
export async function takeClip(document: string, images: { name: string; body: Uint8Array }[], play: unknown): Promise<ArtifactClip | null> {
  const service = process.env.ARTIFACT_CLIPS_URL;
  if (!service) return null;
  const plan = playSchema.safeParse(play);
  const body = JSON.stringify({
    document, media: images.map(({ name, body }) => ({ name, body: Buffer.from(body).toString('base64') })),
    play: plan.success ? plan.data : [],
  });
  if (Buffer.byteLength(body) > 25 * 1024 * 1024) return null;
  const result = JSON.parse((await previewRequest(service, '/clip', 'application/json', body, 46_000, 5 * 1024 * 1024)).toString('utf8'));
  if (result.clip === false) return null;
  if (typeof result.clip !== 'string' || !Array.isArray(result.moments) || result.moments.length !== 3) throw new Error('Incomplete clip');
  const clip = Buffer.from(result.clip, 'base64');
  if (clip.length > 2 * 1024 * 1024 || clip.toString('ascii', 4, 8) !== 'ftyp') throw new Error('Invalid clip');
  return { clip, moments: await Promise.all(result.moments.map(moment)) };
}
