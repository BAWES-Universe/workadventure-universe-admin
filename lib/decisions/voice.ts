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

/**
 * Why a check could not be made or used. Only the log row has it (the caller is told `unavailable` or `invalid_result`), and the database
 * allows exactly these besides the answer's own reasons. None of them carries the company's words.
 */
export const VOICE_CAUSES = [
  // The company: it refused the key, has no money for the call, is busy, failed, turned the request down, was not reached, or
  // answered as another model
  'key_refused', 'no_credit', 'provider_busy', 'provider_error', 'request_refused', 'no_answer', 'other_model',
  // The saved model is gone, or no longer reads as the one that was tried
  'model_changed',
  // Held back before anything was sent: the model charged more than its price, or one of the two ceilings, or the books did not answer
  'model_stopped', 'minute_limit', 'month_limit', 'amount_not_set', 'books_busy',
] as const;
export type VoiceCause = (typeof VOICE_CAUSES)[number];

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
