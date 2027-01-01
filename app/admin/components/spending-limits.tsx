'use client';

import { useEffect, useRef, useState } from 'react';
import { useAdminLanguage } from '../use-admin-language';
import { LoadError, LoadingRows } from './ds';
import { LimitGroup, type Limit } from './limits';
import type { AppUsePerson, AppUseReport } from '@/lib/app-use-report';
import { METER_RANGES } from '@/lib/meter-values';

/**
 * The limits kept in the meter's settings that had no place to see or change them: the two monthly limits on connected Apps (with what
 * has been used and who has run out), the shared computer limits and the speech limits. None has a built-in value here: each shows what
 * is saved, or "Not set".
 */

export type MeterSettings = Record<string, number | null>;
type Settings = MeterSettings;

const dollars = (micros: number, ar: boolean) => {
  const amount = (micros / 1_000_000).toLocaleString(ar ? 'ar-SA' : 'en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return ar ? `${amount} دولار` : `$${amount}`;
};
const day = (iso: string, ar: boolean) => new Date(iso).toLocaleDateString(ar ? 'ar-SA' : 'en-GB', { calendar: 'gregory', day: 'numeric', month: 'long', timeZone: 'UTC' });

/** How a saved number is shown and typed: money in dollars (kept in millionths), speech in minutes (kept in seconds), the rest as is. */
const SCALES: Record<string, number> = {
  appUseCeilingMicros: 1_000_000,
  appUseMemberCeilingMicros: 1_000_000,
  appUseMicros: 1_000_000,
  poolCeilingMicros: 1_000_000,
  reserveMicros: 1_000_000,
  storageMicrosPerGbMonth: 1_000_000,
  speechCeilingSeconds: 60,
  speechMemberCeilingSeconds: 60,
};
const scaleOf = (id: string) => SCALES[id] ?? 1;

function row(settings: Settings, id: keyof typeof METER_RANGES, words: Pick<Limit, 'label' | 'hint' | 'unit' | 'status' | 'note' | 'clearable'>): Limit {
  const saved = settings[id] ?? null;
  const scale = scaleOf(id);
  // The editor uses the same bounds as the server, in display units. A zero rate is distinct from an unset one.
  const { min, max } = METER_RANGES[id];
  const range = { min: min / scale, max: max / scale, whole: scale === 1 };
  return { id, value: saved === null ? 0 : saved / scale, recommended: -1, unset: saved === null, options: [], range, ...words };
}

export function appLimitRows(settings: Settings, report: AppUseReport | null, ar = false): Limit[] {
  const everyone = report?.everyone;
  const back = report ? day(report.month.end, ar) : null;
  // Only those at their own limit now: one turned away by everyone's limit, or before a limit was raised, has not run out of theirs
  const out = report?.people.filter((person) => person.atLimit).length ?? 0;
  const note = ar ? 'يسري التغيير من الخطوة التالية التي ينفذها أي تطبيق.' : 'Applies from the next step an App takes.';
  let everyoneStatus: string | undefined;
  if (everyone && back) {
    const used = dollars(everyone.usedMicros, ar);
    if (everyone.limitMicros === null) {
      everyoneStatus = ar
        ? `لم يُحدّد الحد، فتوقفت الخطوات المدفوعة في التطبيقات المرتبطة بتسجيل الدخول للجميع. استُخدم ${used} هذا الشهر.`
        : `Not set, so paid steps in Apps connected by sign-in are stopped for everyone. ${used} used this month.`;
    } else {
      const limit = dollars(everyone.limitMicros, ar);
      const left = dollars(everyone.limitMicros - everyone.usedMicros, ar);
      if (everyone.atLimit) {
        everyoneStatus = ar
          ? `بلغ الاستخدام الحد المسموح به. استُخدم ${used} من ${limit}. توقفت الخطوات المدفوعة في التطبيقات المرتبطة بتسجيل الدخول للجميع حتى ${back} أو حتى ترفع الحد.`
          : `Reached: ${used} of ${limit} used. Paid steps in Apps connected by sign-in are stopped for everyone until ${back}, or until you raise this.`;
      } else {
        everyoneStatus = ar
          ? `استُخدم ${used} من ${limit} هذا الشهر، وتبقّى ${left}.`
          : `${used} of ${limit} used this month, ${left} left.`;
      }
    }
  }
  const memberStatus = ar
    ? (out === 0 ? 'لم يستنفد أحد حصته هذا الشهر.' : `عدد من استنفدوا حصتهم هذا الشهر هو ${out.toLocaleString('ar-SA')}. انظر أدناه.`)
    : (out === 0 ? 'Nobody has run out this month.' : `${out === 1 ? '1 person has' : `${out} people have`} run out this month. See below.`);
  return [
    row(settings, 'appUseCeilingMicros', {
      label: ar ? 'التطبيقات: الحد الشهري للجميع معًا' : 'Apps: monthly limit for everyone together',
      hint: ar ? 'أقصى ما تدفعه Universe شهريًا للخطوات في التطبيقات المرتبطة بتسجيل الدخول. ضع ٠ لإيقاف الخطوات المدفوعة مؤقتًا.' : 'The most Universe pays in a month for steps in Apps connected by sign-in. 0 pauses the paid steps.',
      unit: 'dollars', status: everyoneStatus, note,
    }),
    row(settings, 'appUseMemberCeilingMicros', {
      label: ar ? 'التطبيقات: الحد الشهري لكل شخص' : 'Apps: monthly limit for each person',
      hint: ar ? 'حصة الشخص الواحد لجميع وحدات Brick لديه مجتمعة. لا تُحسب التطبيقات المرتبطة بمفتاحه الخاص.' : 'One person’s share, all their Bricks added together. Apps connected with their own key are never counted.',
      unit: 'dollars', status: report ? memberStatus : undefined, note,
    }),
    row(settings, 'appUseMicros', {
      label: ar ? 'التطبيقات: سعر موحّد لكل خطوة' : 'Apps: one price for every step',
      hint: ar ? 'تُحسب كل خطوة مدفوعة في التطبيقات بهذا السعر بدلًا من قائمة أسعار المزوّد. لإيقاف الخطوات المدفوعة، ضع ٠ لأحد حدود الاستخدام. الخطوة التي سعرها ٠ تبقى تعمل.' : 'Counts every paid App step at this price instead of the provider’s price list. To stop paid steps, set a limit to 0. A step priced at 0 still runs.',
      unit: 'dollars',
      clearable: { label: ar ? 'استخدام قائمة الأسعار' : 'Use the price list', meaning: ar ? 'تُحسب كل خطوة بسعر المزوّد لها.' : 'Each step counts at the provider’s own price.' },
    }),
  ];
}

export function computerSharedRows(settings: Settings, ar = false): Limit[] {
  const waiting = ar ? 'تنتظر المهام الزائدة دورها.' : 'More than this wait in line.';
  return [
    row(settings, 'poolCeilingMicros', {
      label: ar ? 'أجهزة الكمبيوتر: الميزانية الشهرية للجميع' : 'Computers: monthly budget for everyone',
      hint: ar ? 'أقصى تكلفة لجميع مهام الكمبيوتر خلال شهر.' : 'The most all computer work may cost in a month.',
      unit: 'dollars',
    }),
    row(settings, 'reserveMicros', {
      label: ar ? 'أجهزة الكمبيوتر: احتياطي الأمان' : 'Computers: safety reserve',
      hint: ar ? 'جزء من الميزانية يُحجز ولا يُخصّص لأي مهمة جديدة.' : 'Kept back from the budget, never given to new work.',
      unit: 'dollars',
    }),
    row(settings, 'storageMicrosPerGbMonth', {
      label: ar ? 'أجهزة الكمبيوتر: تكلفة الاحتفاظ بالقرص' : 'Computers: price of a kept disk',
      hint: ar ? 'تكلفة الاحتفاظ بغيغابايت واحد لمدة شهر.' : 'What one GB kept for a month costs.',
      unit: 'dollars',
    }),
    row(settings, 'atOnceMember', { label: ar ? 'أجهزة الكمبيوتر: المهام المتزامنة لكل شخص' : 'Computers: jobs at once for each person', hint: waiting, unit: 'jobs' }),
    row(settings, 'atOnceAll', { label: ar ? 'أجهزة الكمبيوتر: المهام المتزامنة للجميع' : 'Computers: jobs at once for everyone', hint: waiting, unit: 'jobs' }),
    row(settings, 'renewMinutes', {
      label: ar ? 'أجهزة الكمبيوتر: مدة حجز موارد المهمة بالدقائق' : 'Computers: minutes a job’s room is held',
      hint: ar ? 'تجدّد المهمة الجارية حجزها قبل انتهاء المدة.' : 'A running job renews before this ends.',
      unit: 'minutes',
    }),
  ];
}

function times(count: number, ar: boolean) {
  if (!ar) return count === 1 ? 'once' : `${count.toLocaleString('en')} times`;
  if (count === 1) return 'مرة واحدة';
  if (count === 2) return 'مرتين';
  return `${count.toLocaleString('ar-SA')} ${count % 100 >= 3 && count % 100 <= 10 ? 'مرات' : 'مرة'}`;
}

export function speechStatus(report: AppUseReport | null, ar = false): string | undefined {
  const speech = report?.speech;
  if (!speech) return undefined;
  const minutes = Math.round(speech.usedSeconds / 60);
  const used = ar ? `بلغ الاستخدام هذا الشهر ${minutes.toLocaleString('ar-SA')} دقيقة.` : `${minutes.toLocaleString('en')} minutes used this month.`;
  if (!speech.stoppedTimes || !speech.lastStoppedAt) return used;
  const stopped = times(speech.stoppedTimes, ar);
  const last = day(speech.lastStoppedAt, ar);
  return ar ? `${used} رُفض الاستخدام ${stopped}، آخرها في ${last}.` : `${used} Turned away ${stopped}, last on ${last}.`;
}

export function speechRows(settings: Settings, report: AppUseReport | null = null, ar = false): Limit[] {
  const empty = {
    label: ar ? 'تركه فارغًا' : 'Leave it empty',
    meaning: ar ? 'لن تدفع Universe AI تكاليف الصوت إلى أن تحدّد رقمًا.' : 'Universe AI pays for no speech until a number is set.',
  };
  return [
    row(settings, 'speechCeilingSeconds', {
      label: ar ? 'الصوت: الدقائق الشهرية للجميع' : 'Speech: minutes a month for everyone',
      status: speechStatus(report, ar),
      hint: ar ? 'الصوت المسموع والمنطوق عبر Universe AI في المكالمات والرسائل الصوتية. ضع ٠ لإيقافه مؤقتًا.' : 'Audio heard and voice spoken on Universe AI, in calls and voice notes. 0 pauses it.',
      unit: 'minutes', clearable: empty,
    }),
    row(settings, 'speechMemberCeilingSeconds', {
      label: ar ? 'الصوت: الدقائق الشهرية لكل شخص' : 'Speech: minutes a month for each person',
      hint: ar ? 'حصة الشخص الواحد من الدقائق المذكورة أعلاه.' : 'One person’s share of the line above.',
      unit: 'minutes', clearable: empty,
    }),
  ];
}

const REASONS: Record<string, string> = { person: 'their own limit', month: 'everyone’s limit', not_set: 'a limit was not set' };
const REASONS_AR: Record<string, string> = { person: 'بلوغ الحد الفردي', month: 'بلوغ حد الجميع', not_set: 'عدم تحديد حد للاستخدام' };

export function stoppedLine(person: AppUsePerson, ar = false): string | null {
  if (person.stopped.length === 0) return person.atLimit ? (ar ? 'بلغ الحد المخصّص له.' : 'Has reached their own limit.') : null;
  return person.stopped.map((stop) => {
    const count = times(stop.times, ar);
    const last = day(stop.lastAt, ar);
    return ar
      ? `توقف الاستخدام ${count} بسبب ${REASONS_AR[stop.reason] ?? stop.reason}، آخرها في ${last}.`
      : `Stopped ${count} by ${REASONS[stop.reason] ?? stop.reason}, last on ${last}.`;
  }).join(' ');
}

function People({ report, ar }: { report: AppUseReport; ar: boolean }) {
  const title = ar ? 'من استخدم التطبيقات هذا الشهر' : 'Who used Apps this month';
  return (
    <section className="grid gap-2" aria-label={title} data-testid="app-use-people">
      <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">{title}</h3>
      {report.people.length === 0 && <p className="text-sm text-muted-foreground">{ar ? 'لم يستخدم أحد هذا الشهر تطبيقًا تدفع Universe تكلفته.' : 'Nobody has used an App that Universe pays for this month.'}</p>}
      {report.people.map((person) => {
        const line = stoppedLine(person, ar);
        const name = ar && person.name === 'A removed account' ? 'حساب محذوف' : ar && person.name === 'Someone without a name' ? 'شخص بلا اسم' : person.name;
        // Their own limit, extra included: the bar and the figure beside it are what the limit itself counts
        const share = person.limitMicros ? Math.min(100, (person.usedMicros / person.limitMicros) * 100) : person.atLimit ? 100 : 0;
        return (
          <div key={person.id} className="grid gap-1.5 rounded-[14px] border border-border bg-card px-3.5 py-3" data-testid="app-use-person">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <strong dir="auto" className="min-w-0 truncate text-sm font-semibold">{name}</strong>
              <span className="text-sm font-bold">
                {dollars(person.usedMicros, ar)}
                {person.limitMicros !== null && <span className="font-normal text-muted-foreground">{ar ? ' من ' : ' of '}{dollars(person.limitMicros, ar)}</span>}
              </span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-foreground/10">
              <div className={person.atLimit || person.stopped.length > 0 ? 'h-full bg-amber-500' : 'h-full bg-emerald-500'} style={{ width: `${share}%` }} />
            </div>
            <span className={line ? 'text-xs text-amber-500' : 'text-xs text-muted-foreground'}>{line ?? (ar ? `${person.steps.toLocaleString('ar-SA')} خطوة` : `${person.steps.toLocaleString('en')} steps`)}</span>
          </div>
        );
      })}
    </section>
  );
}

/**
 * One group of these limits. The page reads the meter's settings once and saves them; this only reads this month's App use, again after
 * every save (`saves`). Nothing renders until the settings are read: the page says once when they could not be.
 */
export function SpendingLimits({ part, settings, onSave, saves = 0 }: { part: 'apps' | 'computers' | 'speech'; settings: MeterSettings | null; onSave: (change: MeterSettings) => Promise<boolean>; saves?: number }) {
  const { ar, lang, dir } = useAdminLanguage();
  const [report, setReport] = useState<AppUseReport | null>(null);
  const [reportFailed, setReportFailed] = useState(false);

  // Only the newest read is shown: one that began before a save may answer after the one that followed it
  const reads = useRef(0);

  async function loadReport() {
    if (part === 'computers') return;
    const read = ++reads.current;
    setReportFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/app-use');
      if (!response.ok) throw new Error('load');
      const body = (await response.json()) as AppUseReport;
      if (!body?.everyone || !Array.isArray(body.people)) throw new Error('load');
      if (read === reads.current) setReport(body);
    } catch {
      if (read === reads.current) setReportFailed(true);
    }
  }

  useEffect(() => {
    loadReport();
    // Read again after a save; loadReport depends on nothing but the part, which never changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saves]);

  // A negative value is the "leave it empty" card: empty is saved as null
  const save = (id: string, value: number) => onSave({ [id]: value < 0 ? null : Math.round(value * scaleOf(id)) });

  if (!settings) return null;
  // Figures from before a read that failed are not shown as this month's
  const current = reportFailed ? null : report;
  const apps = ar ? 'استخدام التطبيقات هذا الشهر' : 'this month’s App use';
  return (
    <div className="contents" lang={lang} dir={dir}>
      {part === 'computers' && <LimitGroup title={ar ? 'أجهزة الكمبيوتر، الحدود المشتركة' : 'Computers, shared limits'} limits={computerSharedRows(settings, ar)} onChange={save} />}
      {part === 'speech' && (
        <>
          <LimitGroup title={ar ? 'الصوت عبر Universe AI' : 'Speech on Universe AI'} limits={speechRows(settings, current, ar)} onChange={save} />
          {reportFailed && <LoadError label={ar ? 'استخدام الصوت هذا الشهر' : 'this month’s speech use'} retry={loadReport} />}
        </>
      )}
      {part === 'apps' && (
        <>
          <LimitGroup
            title={ar ? 'التطبيقات هذا الشهر' : 'Apps, this month'}
            note={current ? (ar ? `يتجدّد الحد في ${day(current.month.end, ar)}.` : `Starts again on ${day(current.month.end, ar)}.`) : undefined}
            limits={appLimitRows(settings, current, ar)}
            onChange={save}
          />
          {reportFailed ? <LoadError label={apps} retry={loadReport} /> : report ? <People report={report} ar={ar} /> : <LoadingRows label={apps} rows={2} />}
        </>
      )}
    </div>
  );
}
