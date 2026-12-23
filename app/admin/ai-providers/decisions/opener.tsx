'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { OPENER_SETTINGS, OPENER_SETTING_NAMES, type OpenerChange, type OpenerSetting, type OpenerValues } from '@/lib/page-opener/settings';
import { callDecisions, problemLine } from './shared';
import { useDecisionWords } from './words';

const en = {
  title: 'Opening pages',
  hint: 'A page with pictures or scripts is opened in a closed box and pictured before it is checked. A few pictures cannot show everything a page can do, so reports and holds still matter.',
  down: 'The page opener isn’t answering. Pages with pictures or scripts stay Checking.',
  waiting: (n: string) => `Waiting to be opened: ${n}`,
  cannot: 'Could not be checked',
  causes: {
    too_big: 'Too big', sound_or_motion: 'Sound, video or animation', unreadable: 'Unreadable file', blank: 'Stayed blank',
    needs_network: 'Loads something from outside', left_page: 'Went to another page', pictures_missed: 'Not every picture could be shown',
    too_much_text: 'Too much text', pictures_too_big: 'Pictures too big to send', slow: 'Too slow', crashed: 'Crashed',
    needs_3d: 'Uses 3D', frames: 'Has a page inside it', too_long: 'Too long to picture', has_secret: 'May hold a key or password',
    other: 'Could not be opened',
  } as Record<string, string>,
  names: {
    loadSeconds: 'Seconds to load', laterSeconds: 'Seconds before the second picture', atOnce: 'Pages opened at once',
    maxPageMb: 'Largest page with its files (MB)', maxPictures: 'Pictures of a page', maxTextKb: 'Words and code read (KB)', retries: 'More tries',
  } as Record<OpenerSetting, string>,
  limits: 'Limits',
  source: 'Source',
  usual: (n: string) => `Usual: ${n}`,
};
const ar: typeof en = {
  title: 'فتح الصفحات',
  hint: 'الصفحة التي فيها صور أو برمجة تُفتح في صندوق مغلق وتُلتقط لها صور قبل فحصها. بضع صور لا تُظهر كل ما يمكن أن تفعله الصفحة، لذلك تبقى البلاغات والإيقاف مهمة.',
  down: 'أداة فتح الصفحات لا تجيب. الصفحات التي فيها صور أو برمجة تبقى قيد الفحص.',
  waiting: (n: string) => `بانتظار الفتح: ${n}`,
  cannot: 'تعذّر فحصها',
  causes: {
    too_big: 'كبيرة جدًا', sound_or_motion: 'صوت أو فيديو أو حركة', unreadable: 'ملف لا يُقرأ', blank: 'بقيت فارغة',
    needs_network: 'تحمّل شيئًا من خارجها', left_page: 'انتقلت إلى صفحة أخرى', pictures_missed: 'لم تظهر كل الصور',
    too_much_text: 'النص كثير جدًا', pictures_too_big: 'الصور أكبر من أن تُرسل', slow: 'بطيئة جدًا', crashed: 'انهارت',
    needs_3d: 'تستخدم الرسم ثلاثي الأبعاد', frames: 'بداخلها صفحة أخرى', too_long: 'أطول من أن تُصوَّر', has_secret: 'قد تحتوي على مفتاح أو كلمة سر',
    other: 'تعذّر فتحها',
  },
  names: {
    loadSeconds: 'ثوانٍ للتحميل', laterSeconds: 'ثوانٍ قبل الصورة الثانية', atOnce: 'صفحات تُفتح معًا',
    maxPageMb: 'أكبر صفحة مع ملفاتها (ميغابايت)', maxPictures: 'صور الصفحة', maxTextKb: 'النص والبرمجة المقروءة (كيلوبايت)', retries: 'محاولات إضافية',
  },
  limits: 'الحدود',
  source: 'المصدر',
  usual: (n: string) => `المعتاد: ${n}`,
};

interface OpenerScreen {
  values: OpenerValues;
  typed: OpenerChange;
  waiting: Record<string, number>;
  cannot: Record<string, number>;
}

const DOWN = ['opener_down', 'no_sandbox'];

function useOpener() {
  const [screen, setScreen] = useState<OpenerScreen | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let current = true;
    void callDecisions<OpenerScreen>('/api/admin/decisions/pages').then((answer) => {
      if (current && answer.ok && answer.data?.values) setScreen(answer.data);
    });
    return () => {
      current = false;
    };
  }, [round]);
  const reload = useCallback(() => setRound((value) => value + 1), []);
  return { screen, reload };
}

const isDown = (screen: OpenerScreen) => DOWN.some((cause) => screen.waiting[cause] > 0);

/** One line wherever community pages are shown, only while the box is not answering. */
export function OpenerDown({ className = 'text-xs text-amber-600 dark:text-amber-400' }: { className?: string }) {
  const { lang } = useDecisionWords();
  const { screen } = useOpener();
  return screen && isDown(screen) ? <span className={className} role="status">{(lang === 'ar' ? ar : en).down}</span> : null;
}

/** How pages are opened, and why some wait or could not be. Under More on the community pages screen. */
export function PageOpening() {
  const { w, lang, locale } = useDecisionWords();
  const t = lang === 'ar' ? ar : en;
  const { screen, reload } = useOpener();
  const [draft, setDraft] = useState<Partial<Record<OpenerSetting, string>>>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (!screen) return null;
  const number = (value: number) => value.toLocaleString(locale);
  const shown = (name: OpenerSetting) => draft[name] ?? (screen.typed[name] === null ? '' : String(screen.typed[name]));
  const changed = Object.keys(draft).length > 0;

  async function save() {
    const body = {} as Record<OpenerSetting, number | null>;
    for (const name of OPENER_SETTING_NAMES) {
      const value = shown(name).trim();
      body[name] = value === '' ? null : Number(value);
      const { min, max } = OPENER_SETTINGS[name];
      if (body[name] !== null && !(Number.isInteger(body[name]) && body[name]! >= min && body[name]! <= max)) {
        setFailure(`${t.names[name]}: ${number(min)}–${number(max)}`);
        return;
      }
    }
    setBusy(true);
    setFailure(null);
    const answer = await callDecisions('/api/admin/decisions/pages', body);
    setBusy(false);
    if (answer.ok) {
      setDraft({});
      reload();
    } else setFailure(problemLine(w, answer, locale));
  }

  const waiting = Object.values(screen.waiting).reduce((sum, value) => sum + value, 0);
  const cannot = Object.entries(screen.cannot);
  return (
    <div className="grid gap-3" data-testid="page-opening">
      <div className="grid gap-1">
        <h3 className="text-xs font-semibold uppercase text-muted-foreground">{t.title}</h3>
        <p className="text-xs text-muted-foreground">{t.hint}</p>
        {isDown(screen) && <p role="status" className="text-sm text-amber-600 dark:text-amber-400">{t.down}</p>}
        {waiting > 0 && <p className="text-sm">{t.waiting(number(waiting))}</p>}
        {cannot.length > 0 && (
          <div className="grid gap-0.5">
            <p className="text-sm font-medium">{t.cannot}</p>
            <ul className="grid gap-0.5 text-sm text-muted-foreground">
              {cannot.map(([cause, total]) => <li key={cause}>{t.causes[cause] ?? t.causes.other}: {number(total)}</li>)}
            </ul>
          </div>
        )}
      </div>
      {/* Closed unless someone wants them: the starting values work as they are */}
      <details data-testid="page-limits">
        <summary className="min-h-11 cursor-pointer content-center text-sm font-medium">{t.limits}</summary>
        <form className="grid gap-3 pt-2" onSubmit={(event) => { event.preventDefault(); if (changed && !busy) void save(); }}>
          {OPENER_SETTING_NAMES.map((name) => (
            <div key={name} className="grid gap-1">
              <label className="grid gap-1.5 text-sm font-medium">
                {t.names[name]}
                <Input className="h-11 w-40" dir="ltr" inputMode="numeric" placeholder={String(OPENER_SETTINGS[name].start)} value={shown(name)}
                  onChange={(event) => setDraft((current) => ({ ...current, [name]: event.target.value }))} />
              </label>
              <span className="text-xs text-muted-foreground">
                {t.usual(number(OPENER_SETTINGS[name].start))}
                {OPENER_SETTINGS[name].source.startsWith('https://') && <> · <a className="underline" href={OPENER_SETTINGS[name].source} target="_blank" rel="noreferrer">{t.source}</a></>}
              </span>
            </div>
          ))}
          {failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}
          {changed && <Button type="submit" variant="outline" className="h-11 justify-self-start px-5" disabled={busy}>{w.save}</Button>}
        </form>
      </details>
    </div>
  );
}
