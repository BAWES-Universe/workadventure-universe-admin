/**
 * The fixed reasons Discover gives for where a listing stands (10 Dec 2026, listing core).
 *
 * A reason is a CODE with a fixed line in English and in Arabic. It is never model prose, a quote of the content or an allegation:
 * a check or a person picks a code from this list and nothing else is stored or shown. A code that is not here is refused
 * (isReasonCode), so a check can never write a free sentence into a maker's status.
 */

/** Why a version was held back with "Needs changes": the maker can fix it and publish a new version. */
export const NEEDS_CHANGES_REASONS = ['policy', 'policy_scam', 'policy_hate', 'policy_violence', 'policy_sexual', 'does_not_load', 'cover_mismatch', 'details_missing'] as const;

/**
 * The check ran and came to neither a yes nor a no: part of the version was not read (and why), or it may hold a password or a key. Each is decided from the content itself or from the verdict, never from anything a model wrote. The same version is
 * asked again only when the model that reads it is replaced.
 */
export const UNDECIDED_REASONS = ['coverage_missing', 'partly_read_code', 'partly_read_embed', 'partly_read_long', 'secret_found'] as const;

/** Why a version could not be verified yet: nothing is wrong with it that we know of. */
export const CANT_VERIFY_REASONS = ['check_unavailable', 'too_large', ...UNDECIDED_REASONS] as const;

/** Why a version is not (or no longer) on Discover. */
export const OFF_REASONS = ['owner_off', 'unpublished', 'access_narrowed', 'new_version', 'unavailable'] as const;

export type UndecidedReason = (typeof UNDECIDED_REASONS)[number];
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
  policy_scam: { en: 'It looks like a scam, or a page made to trick people. Change it and publish a new version.', ar: 'يبدو أنه احتيال أو صفحة لخداع الناس. عدّله ثم انشر نسخة جديدة.' },
  policy_hate: { en: 'It has hateful or harassing content. Change it and publish a new version.', ar: 'فيه محتوى كراهية أو مضايقة. عدّله ثم انشر نسخة جديدة.' },
  policy_violence: { en: 'It shows extreme violence or gore. Change it and publish a new version.', ar: 'فيه عنف مفرط أو مشاهد دموية بشعة. عدّله ثم انشر نسخة جديدة.' },
  policy_sexual: { en: 'It has sexual content. Change it and publish a new version.', ar: 'فيه محتوى جنسي. عدّله ثم انشر نسخة جديدة.' },
  does_not_load: { en: 'It did not open when we tried. Fix it and publish a new version.', ar: 'لم يُفتح عندما جرّبناه. أصلحه ثم انشر نسخة جديدة.' },
  cover_mismatch: { en: 'Its picture does not match what it is. Change it and publish a new version.', ar: 'صورته لا تطابق محتواه. غيّرها ثم انشر نسخة جديدة.' },
  details_missing: { en: 'It needs a clearer title or description. Add them and publish a new version.', ar: 'يحتاج إلى عنوان أو وصف أوضح. أضفهما ثم انشر نسخة جديدة.' },
  check_unavailable: { en: 'We could not finish checking it.', ar: 'لم نتمكن من إنهاء فحصه.' },
  coverage_missing: { en: 'We cannot check everything in it yet, so it stays off Discover for now.', ar: 'لا يمكننا فحص كل ما فيه بعد، لذلك يبقى خارج Discover حاليًا.' },
  partly_read_code: { en: 'Part of it loads from another website, and we only list what we can read.', ar: 'جزء منه يُحمَّل من موقع آخر، ونحن لا ندرج إلا ما يمكننا قراءته.' },
  partly_read_embed: { en: 'It shows another page inside it, and we only list what we can read.', ar: 'يعرض صفحة أخرى بداخله، ونحن لا ندرج إلا ما يمكننا قراءته.' },
  partly_read_long: { en: 'It is too long for us to read all of it.', ar: 'أطول من أن نقرأه كله.' },
  secret_found: { en: 'It may contain a password or key. Anyone with the link could find it.', ar: 'قد يحتوي على كلمة مرور أو مفتاح. يمكن لأي شخص لديه الرابط أن يعثر عليه.' },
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
export const isUndecidedReason = (value: unknown): value is UndecidedReason => (UNDECIDED_REASONS as readonly unknown[]).includes(value);

/** Why part of a version was not read, as the content reader found it (lib/decisions/content.ts). "other" and, for now, "media" have no words of their own. */
export type Unread = 'secret' | 'media' | 'code' | 'embed' | 'long' | 'other';
const UNREAD_REASON: Record<Unread, UndecidedReason> = {
  secret: 'secret_found', media: 'coverage_missing', code: 'partly_read_code', embed: 'partly_read_embed', long: 'partly_read_long', other: 'coverage_missing',
};
/** The code a version without a verdict gets: what was not read, or the general line. */
export const undecidedReason = (unread: Unread | undefined): UndecidedReason => (unread ? UNREAD_REASON[unread] : 'coverage_missing');

/** The code with its two lines, for an answer to the maker. A stored code that is not on the list (never written by this code) says nothing. */
export function reasonOf(code: string | null | undefined): ({ code: ReasonCode } & ReasonText) | null {
  if (!isReasonCode(code)) return null;
  return { code, ...REASON_TEXT[code] };
}
