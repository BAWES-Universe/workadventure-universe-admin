'use client';

import { useEffect, useState } from 'react';
import { SectionHeader } from '../components/ds';
import type { SlotView } from '@/lib/decisions/config';
import { DECISION_SLOTS } from '@/lib/decisions/types';

const copy = {
  'en-US': {
    title: 'Decisions',
    'discover-check': 'Discover check',
    'picture-check': 'Picture check',
    'voice-check': 'Voice check',
    live: 'Live',
    candidate: 'Candidate',
    rollback: 'Roll back to',
    empty: 'No live route',
    error: 'Couldn’t load decisions.',
  },
  'ar-SA': {
    title: 'القرارات',
    'discover-check': 'فحص الاستكشاف',
    'picture-check': 'فحص الصور',
    'voice-check': 'فحص الصوت',
    live: 'المسار الحالي',
    candidate: 'المرشّح',
    rollback: 'الرجوع إلى',
    empty: 'لا يوجد مسار نشط',
    error: 'تعذّر تحميل القرارات.',
  },
};

export function DecisionsSection() {
  const [slots, setSlots] = useState<SlotView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [locale, setLocale] = useState<keyof typeof copy>('en-US');
  useEffect(() => {
    let active = true;
    if (navigator.language.startsWith('ar')) setLocale('ar-SA');
    async function load() {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/decisions');
      const body = response.ok && await response.json();
      if (!Array.isArray(body?.slots)) throw new Error();
      if (active) setSlots(body.slots);
    }
    void load().catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, []);
  const t = copy[locale];
  return (
    <section className="grid min-w-0 gap-2" dir={locale === 'ar-SA' ? 'rtl' : 'ltr'} lang={locale}>
      <SectionHeader id="decisions" title={t.title} />
      {failed && <p role="alert" className="text-sm text-muted-foreground">{t.error}</p>}
      {slots && DECISION_SLOTS.map((id) => {
        const slot = slots.find((item) => item.slot === id);
        if (!slot) return null;
        return (
          <div key={id} className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] border border-border bg-card px-3.5 py-3 text-sm">
            <span className="font-medium">{t[id]}</span>
            <div className="flex flex-wrap gap-3 text-muted-foreground">
              <span>{slot.live ? t.live + ' #' + slot.live.number : t.empty}</span>
              {slot.candidate && <span>{t.candidate} #{slot.candidate.number}</span>}
              {slot.rollbackTo && <span>{t.rollback} #{slot.rollbackTo.number}</span>}
            </div>
          </div>
        );
      })}
    </section>
  );
}
