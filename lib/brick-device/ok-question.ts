import { randomDigits } from './crypto';

/**
 * What the device shows and what its owner answers, when they are asked for their OK. Kept in one place with the number
 * of wrong tries, since the form may still change (a picture to tap instead of digits to type) and nothing else should.
 */
export const OK_QUESTION = {
  /** Something new for the device's screen. */
  make: (): string => randomDigits(4),
  /** Whether this has the form of an answer at all. */
  reads: (answer: unknown): answer is string => typeof answer === 'string' && /^\d{4}$/.test(answer),
  /** Wrong answers before what is asking ends. */
  wrongTries: 5,
};
