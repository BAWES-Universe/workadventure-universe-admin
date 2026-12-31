'use client';
import { useSyncExternalStore } from 'react';
import type { ProblemRow } from './brick-reports-types';

/** The reader's language, and the days and hours every Brick reports screen writes. */
export function useArabic() {
  return useSyncExternalStore(
    (listener) => {
      window.addEventListener('languagechange', listener);
      return () => window.removeEventListener('languagechange', listener);
    },
    () => navigator.language.startsWith('ar') || document.documentElement.lang.startsWith('ar'),
    () => false,
  );
}
const locale = (ar: boolean) => (ar ? 'ar-SA-u-ca-gregory' : 'en-GB');
/** A day as "21 Dec", in the reader's own time zone, like every time on these screens. */
export const day = (iso: string, ar: boolean) => new Date(iso).toLocaleDateString(locale(ar), { day: 'numeric', month: 'short' });
/** An hour ("2026-12-21T11", UTC) as "21 Dec, 14:00" in the reader's own time zone. Never finer than the hour. */
export const hourOf = (hour: string, ar: boolean) => new Date(hour + ':00:00Z').toLocaleString(locale(ar), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export const wordsOf = (p: Pick<ProblemRow, 'code' | 'operation' | 'failure' | 'area' | 'appName'>) => ({ code: p.code ?? '', tool: p.operation, failure: p.failure, area: p.area, appName: p.appName });
