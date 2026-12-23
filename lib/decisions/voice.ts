import { z } from 'zod';

const score = z.number().finite().min(0).max(1);

export const VOICE_INPUT = z.object({
  // Same bounds as the voice worker's MAX_TEXT_CHARS and the Orbit bot configuration API.
  line: z.string().max(8000).trim().min(1),
  brickName: z.string().max(100).trim().min(1),
  people: z.number().int().positive().safe(),
  askedQuestion: z.boolean(),
  secondsSinceReply: z.number().finite().nonnegative().nullable(),
}).strict();
export type VoiceInput = z.infer<typeof VOICE_INPUT>;

// The report and decision boundaries belong to this revision. There is no default calibration.
export const VOICE_CALIBRATION = z.object({
  reportId: z.string().trim().min(1).max(100),
  clearAt: score,
  sendAt: score,
  deadlineMs: z.number().int().positive().max(2_147_483_647), // Node timer range
}).strict().refine((c) => c.clearAt < c.sendAt);
export type VoiceCalibration = z.infer<typeof VOICE_CALIBRATION>;

export type VoiceFailure = 'no_live_route' | 'route_changed' | 'timeout' | 'invalid_result' | 'unavailable' | 'uncalibrated';
export type VoiceResult =
  | { outcome: 'send'; reason: 'addressed'; addressed: true; score: number }
  | { outcome: 'clear'; reason: 'not_addressed'; addressed: false; score: number }
  | { outcome: 'review'; reason: 'uncertain'; addressed: null; score: number }
  | { outcome: 'review'; reason: VoiceFailure; addressed: null; score: null };

export const review = (reason: VoiceFailure): VoiceResult => ({ outcome: 'review', reason, addressed: null, score: null });

/** P(the speaker is addressing this Brick), or the JSON model's estimate. Only compare inside a calibrated route. */
export function interpretVoice(value: unknown, calibration: VoiceCalibration): VoiceResult {
  const parsed = score.safeParse(value);
  if (!parsed.success) return review('invalid_result');
  const s = parsed.data;
  if (s >= calibration.sendAt) return { outcome: 'send', reason: 'addressed', addressed: true, score: s };
  if (s <= calibration.clearAt) return { outcome: 'clear', reason: 'not_addressed', addressed: false, score: s };
  return { outcome: 'review', reason: 'uncertain', addressed: null, score: s };
}
