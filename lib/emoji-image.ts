/**
 * An uploaded picture made into an emoji: read, resized to fit, and written again as WebP (moving pictures stay moving).
 * The upload itself is never stored or served, so nothing hidden in it travels (metadata, scripts, a second file).
 */
import sharp from 'sharp';
import type { EmojiLimits } from '@/lib/emoji';

/** What a picture may be, by what its bytes say, not by its name or the type the browser claims. No SVG: it is a program. */
const FORMATS = new Set(['png', 'jpeg', 'webp', 'gif']);

/** Every frame of the upload together: more than this is not decoded at all. */
const MAX_INPUT_PIXELS = 50_000_000;

export class EmojiImageError extends Error {
  constructor(readonly code: 'not_a_picture' | 'too_big', message: string) {
    super(message);
  }
}

export interface EmojiImage {
  bytes: Buffer;
  animated: boolean;
}

const notAPicture = () => new EmojiImageError('not_a_picture', 'Use a PNG, JPG, GIF or WebP picture.');
const tooManyPixels = () => new EmojiImageError('too_big', 'That picture is too large to read. Use a smaller one.');

/** `beforeResize` hears whether the picture moves before the costly part, and may refuse it there. */
export async function makeEmojiImage(
  upload: Buffer,
  limits: Pick<EmojiLimits, 'maxDimension' | 'maxKilobytes'>,
  beforeResize?: (animated: boolean) => void | Promise<void>,
): Promise<EmojiImage> {
  const open = () => sharp(upload, { animated: true, limitInputPixels: MAX_INPUT_PIXELS });
  let animated: boolean;
  try {
    const metadata = await open().metadata();
    if (!metadata.format || !FORMATS.has(metadata.format)) throw notAPicture();
    animated = (metadata.pages ?? 1) > 1;
  } catch (error) {
    if (error instanceof EmojiImageError) throw error;
    // Said already while only the header is read
    if (error instanceof Error && /exceeds pixel limit/i.test(error.message)) throw tooManyPixels();
    throw notAPicture();
  }
  await beforeResize?.(animated);

  const largest = limits.maxKilobytes * 1024;
  // Full quality first; a picture that is still too heavy is tried lighter, then smaller
  const attempts = [
    { side: limits.maxDimension, quality: 90 },
    { side: limits.maxDimension, quality: 70 },
    { side: limits.maxDimension, quality: 45 },
    { side: Math.max(16, Math.round(limits.maxDimension / 2)), quality: 70 },
  ];
  for (const { side, quality } of attempts) {
    let bytes: Buffer;
    try {
      const image = open();
      // A phone photo's sideways flag is applied (a moving picture has none, and can't be turned frame by frame)
      if (!animated) image.rotate();
      bytes = await image.resize(side, side, { fit: 'inside', withoutEnlargement: true }).webp({ quality, effort: 4 }).toBuffer();
    } catch {
      // Too many pixels to decode, or a damaged file
      throw tooManyPixels();
    }
    if (bytes.length <= largest) return { bytes, animated };
  }
  throw new EmojiImageError('too_big', `That picture is still over ${limits.maxKilobytes} KB after resizing. Use a shorter or simpler one.`);
}
