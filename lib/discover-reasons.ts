/**
 * The fixed reasons Discover gives for where a listing stands (10 Dec 2026, listing core).
 *
 * A reason is a CODE with a fixed line in English and in Arabic. It is never model prose, a quote of the content or an allegation:
 * a check or a person picks a code from this list and nothing else is stored or shown. A code that is not here is refused
 * (isReasonCode), so a check can never write a free sentence into a maker's status.
 */

/** Why a version was held back with "Needs changes": the maker can fix it and publish a new version. */
export const NEEDS_CHANGES_REASONS = ['policy', 'does_not_load', 'cover_mismatch', 'details_missing'] as const;

/** Why a version could not be verified yet: nothing is wrong with it that we know of. */
export const CANT_VERIFY_REASONS = ['check_unavailable', 'coverage_missing', 'too_large'] as const;

/** Why a version is not (or no longer) on Discover. */
export const OFF_REASONS = ['owner_off', 'unpublished', 'access_narrowed', 'new_version', 'unavailable'] as const;

export type NeedsChangesReason = (typeof NEEDS_CHANGES_REASONS)[number];
export type CantVerifyReason = (typeof CANT_VERIFY_REASONS)[number];
export type OffReason = (typeof OFF_REASONS)[number];
export type ReasonCode = NeedsChangesReason | CantVerifyReason | OffReason;

export interface ReasonText {
  en: string;
  ar: string;
}

export const REASON_TEXT: Record<ReasonCode, ReasonText> = {
  policy: { en: 'It does not fit the Discover rules. Change it and publish a new version.', ar: 'لا يتوافق مع قواعد Discover. عدّله ثم انشر نسخة جديدة.' },
  does_not_load: { en: 'It did not open when we tried. Fix it and publish a new version.', ar: 'لم يُفتح عندما جرّبناه. أصلحه ثم انشر نسخة جديدة.' },
  cover_mismatch: { en: 'Its picture does not match what it is. Change it and publish a new version.', ar: 'صورته لا تطابق محتواه. غيّرها ثم انشر نسخة جديدة.' },
  details_missing: { en: 'It needs a clearer title or description. Add them and publish a new version.', ar: 'يحتاج إلى عنوان أو وصف أوضح. أضفهما ثم انشر نسخة جديدة.' },
  check_unavailable: { en: 'We could not check it yet. It will be checked again.', ar: 'لم نتمكن من فحصه بعد. سيُفحص مرة أخرى.' },
  coverage_missing: { en: 'We cannot check everything in it yet, so it stays off Discover for now.', ar: 'لا يمكننا فحص كل ما فيه بعد، لذلك يبقى خارج Discover حاليًا.' },
  too_large: { en: 'It is too large for us to check.', ar: 'حجمه كبير جدًا لفحصه.' },
  owner_off: { en: 'You turned Discover off for it.', ar: 'أوقفتَ Discover لهذا العنصر.' },
  unpublished: { en: 'It is not published, so it is not on Discover.', ar: 'غير منشور، لذلك ليس على Discover.' },
  access_narrowed: { en: 'It is not open to everyone any more, so it is not on Discover.', ar: 'لم يعد مفتوحًا للجميع، لذلك ليس على Discover.' },
  new_version: { en: 'A newer version was published. This one left Discover.', ar: 'نُشرت نسخة أحدث. غادرت هذه النسخة Discover.' },
  unavailable: { en: 'It is not available, so it is not on Discover.', ar: 'غير متاح، لذلك ليس على Discover.' },
};

const ALL = new Set<string>(Object.keys(REASON_TEXT));

export function isReasonCode(value: unknown): value is ReasonCode {
  return typeof value === 'string' && ALL.has(value);
}

export const isNeedsChangesReason = (value: unknown): value is NeedsChangesReason => (NEEDS_CHANGES_REASONS as readonly unknown[]).includes(value);
export const isCantVerifyReason = (value: unknown): value is CantVerifyReason => (CANT_VERIFY_REASONS as readonly unknown[]).includes(value);

/** The code with its two lines, for an answer to the maker. A stored code that is not on the list (never written by this code) says nothing. */
export function reasonOf(code: string | null | undefined): ({ code: ReasonCode } & ReasonText) | null {
  if (!isReasonCode(code)) return null;
  return { code, ...REASON_TEXT[code] };
}
