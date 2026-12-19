// The five radio options in universe-ux #61, d15-report-p-en and d15-report-p-ar.
// "review" is internal: the owner can ask for a second look even on a hold with no earlier report.
export const REPORT_REASONS = ['scam', 'harassment', 'sexual_violent', 'copyright', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const caseWords = {
  en: {
    scam: 'It tricks people (fake sign-in, scam)',
    harassment: 'Hateful or harassing',
    sexual_violent: 'Sexual or violent',
    copyright: "Someone else's work",
    other: 'Something else',
    review: 'Maker asked for a review',
    title: 'Pages on Discover',
    empty: 'No open cases.',
    loading: 'Loading cases…',
    failed: 'Could not update cases.',
    retry: 'Try again',
    reporter: 'Reported by',
    reportedAs: 'Reported as',
    held: 'Restricted while we check',
    hold: 'Hold',
    release: 'Release',
    close: 'Close',
    more: 'More cases',
  },
  ar: {
    scam: 'تخدع الناس (تسجيل دخول مزيّف، احتيال)',
    harassment: 'كراهية أو مضايقة',
    sexual_violent: 'جنسي أو عنيف',
    copyright: 'عمل شخص آخر',
    other: 'شيء آخر',
    review: 'طلب صاحب العمل مراجعة',
    title: 'صفحات على Discover',
    empty: 'لا توجد بلاغات مفتوحة.',
    loading: 'جارٍ تحميل البلاغات…',
    failed: 'تعذّر تحديث البلاغات.',
    retry: 'حاول مجددًا',
    reporter: 'أبلغ عنه',
    reportedAs: 'أُبلغ عنه باسم',
    held: 'الظهور مقيّد أثناء الفحص',
    hold: 'تقييد',
    release: 'رفع التقييد',
    close: 'إغلاق',
    more: 'المزيد من البلاغات',
  },
};
