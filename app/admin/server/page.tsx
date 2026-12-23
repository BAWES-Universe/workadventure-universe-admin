'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { LoadError, LoadingRows } from '../components/ds';
import { useArabic } from '../brick-reports/CaseSummary';
import { FormSheet } from '../components/form-sheet';
import { backupSentence, itemName, titled } from '@/lib/backup-words';
import type { BackupCard, BackupItemView, ServerView, ServiceName } from '@/lib/server-types';
import shared from '../brick-reports/brick-reports.module.css';
import styles from './server.module.css';

const SERVICE: Record<ServiceName, [string, string]> = { game: ['Game', 'اللعبة'], rooms: ['Rooms', 'الغرف'], maps: ['Maps', 'الخرائط'] };

const locale = (ar: boolean) => (ar ? 'ar-SA-u-ca-gregory' : 'en-US');

/** "today, 2:09 AM", "yesterday, 2:09 AM" or "20 Dec, 2:06 AM", in the reader's own time zone. */
export function whenWords(iso: string, ar: boolean, now: Date = new Date()): string {
  const at = new Date(iso);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const day =
    at.toDateString() === now.toDateString()
      ? ar ? 'اليوم' : 'today'
      : at.toDateString() === yesterday.toDateString()
        ? ar ? 'أمس' : 'yesterday'
        : at.toLocaleDateString(ar ? locale(ar) : 'en-GB', { day: 'numeric', month: 'short' });
  return `${day}${ar ? '،' : ','} ${at.toLocaleTimeString(locale(ar), { hour: 'numeric', minute: '2-digit' })}`;
}

export function sizeWords(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toLocaleString('en-US', { maximumFractionDigits: value < 10 && unit > 0 ? 1 : 0 })} ${units[unit]}`;
}

/** The nightly hour is saved in UTC and shown where the reader is. */
export function hourWords(hourUtc: number, ar: boolean, now: Date = new Date()): string {
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUtc));
  return at.toLocaleTimeString(locale(ar), { hour: 'numeric', minute: '2-digit' });
}

const zoneWords = (ar: boolean) => {
  const kuwait = Intl.DateTimeFormat().resolvedOptions().timeZone === 'Asia/Kuwait';
  if (kuwait) return ar ? 'بتوقيت الكويت' : 'Kuwait time';
  return ar ? 'بتوقيتك' : 'your time';
};

function headline(view: ServerView, ar: boolean): string {
  const backups = view.backups.filter((card) => card.state !== 'ok').length;
  const down = view.working.filter((one) => one.state === 'down').length;
  if (ar) {
    const parts = [backups ? `نسخ احتياطية تحتاج إلى نظرة: ${backups}` : null, down ? `خدمات لا ترد: ${down}` : null].filter(Boolean);
    return parts.length ? `${parts.join(' · ')}.` : view.backups.length === 0 ? 'لم يُضبط النسخ الاحتياطي بعد.' : 'لا شيء يحتاج إلى نظرة.';
  }
  const many = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (backups && down) return `${many(backups, 'backup')} and ${many(down, 'service')} need a look.`;
  if (backups) return `${many(backups, 'backup')} ${backups === 1 ? 'needs' : 'need'} a look.`;
  if (down) return `${many(down, 'service')} ${down === 1 ? 'is' : 'are'} not answering.`;
  return view.backups.length === 0 ? 'Backups are not set up yet.' : 'Nothing needs a look.';
}

function itemWords(item: BackupItemView, ar: boolean): string {
  if (item.restoreFailed) return ar ? 'فشل اختبار الاسترجاع' : 'Restore test failed';
  if (item.held) return ar ? 'أقل بكثير من قبل' : 'Far less than before';
  if (!item.ok) return ar ? 'لم يُنسخ' : 'Not copied';
  const parts = [
    item.bytes === null ? null : sizeWords(item.bytes),
    item.files === null ? null : ar ? `${item.files.toLocaleString('en-US')} ملف` : `${item.files.toLocaleString('en-US')} ${item.files === 1 ? 'file' : 'files'}`,
    item.restored ? (ar ? 'نجح اختبار الاسترجاع' : 'restore test passed') : null,
  ].filter(Boolean);
  return parts.join(' · ') || (ar ? 'نُسخ' : 'Copied');
}

const CHIP: Record<BackupCard['state'], [string, string]> = { ok: ['Backed up', 'تم النسخ'], failed: ['Failed', 'فشل'], held: ['Held', 'محجوز'], late: ['Late', 'متأخر'] };

function Backup({ card, ar }: { card: BackupCard; ar: boolean }) {
  const say = (en: string, arabic: string) => (ar ? arabic : en);
  const line = (label: string, value: string, warn = false, key?: string) => (
    <p key={key} className={styles.line}>
      <span><bdi>{label}</bdi></span>
      <span className={warn ? styles.warn : undefined}>{value}</span>
    </p>
  );
  return (
    <section className={styles.card} data-testid="server-backup" data-state={card.state}>
      <h3 className={styles.head}>
        <bdi>{titled(card.source)}</bdi>
        <span className={styles.chip} data-tone={card.state === 'ok' ? 'ok' : 'bad'}>{CHIP[card.state][ar ? 1 : 0]}</span>
      </h3>
      {card.state === 'ok' && card.lastGoodAt && line(say('Last backup', 'آخر نسخة'), whenWords(card.lastGoodAt, ar))}
      {card.problem && <p className={styles.text}>{backupSentence(card.problem, ar)}</p>}
      {card.state === 'failed' && card.lastTryAt && (
        <p className={shared.note}>
          {say('Last try', 'آخر محاولة')} {whenWords(card.lastTryAt, ar)}. {card.retrying ? say('It will try again by itself.', 'ستعاد المحاولة تلقائيًا.') : say('Nothing has been heard since.', 'لم يصل شيء بعدها.')}
        </p>
      )}
      {card.state !== 'late' && card.items.length > 0 && (
        <>
          <div className={styles.sep} />
          {card.items.map((item, index) => line(itemName(item, ar), itemWords(item, ar), !item.ok, `${index}-${item.name}`))}
        </>
      )}
      {card.state !== 'ok' && (
        <>
          {(card.state === 'late' || card.items.length === 0) && <div className={styles.sep} />}
          {line(say('Last good backup', 'آخر نسخة سليمة'), card.lastGoodAt ? whenWords(card.lastGoodAt, ar) : say('none yet', 'لا توجد بعد'))}
        </>
      )}
    </section>
  );
}

type Field = 'keepDaily' | 'keepWeekly' | 'keepMonthly';
const FIELDS: [Field, string, string][] = [
  ['keepDaily', 'Daily copies to keep', 'النسخ اليومية المحفوظة'],
  ['keepWeekly', 'Weekly copies to keep', 'النسخ الأسبوعية المحفوظة'],
  ['keepMonthly', 'Monthly copies to keep', 'النسخ الشهرية المحفوظة'],
];

function ChangeBackups({ view, ar, close, saved }: { view: ServerView; ar: boolean; close: () => void; saved: (settings: ServerView['settings']) => void }) {
  const say = (en: string, arabic: string) => (ar ? arabic : en);
  const [hour, setHour] = useState(view.settings.hourUtc);
  const [typed, setTyped] = useState<Record<Field, string>>({
    keepDaily: String(view.settings.keepDaily),
    keepWeekly: String(view.settings.keepWeekly),
    keepMonthly: String(view.settings.keepMonthly),
  });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const fits = (field: Field) => /^\d{1,4}$/.test(typed[field]) && Number(typed[field]) >= view.ranges[field][0] && Number(typed[field]) <= view.ranges[field][1];
  const valid = FIELDS.every(([field]) => fits(field));

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !valid) return;
    // Only what was changed is sent, so a value somebody else changed meanwhile is left as they set it
    const change: Partial<ServerView['settings']> = {};
    if (hour !== view.settings.hourUtc) change.hourUtc = hour;
    for (const [field] of FIELDS) if (Number(typed[field]) !== view.settings[field]) change[field] = Number(typed[field]);
    if (Object.keys(change).length === 0) return close();
    setBusy(true);
    setFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/backups', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) });
      if (!response.ok) throw new Error('save');
      saved(((await response.json()) as { settings: ServerView['settings'] }).settings);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormSheet open onOpenChange={(open) => !open && close()} title={say('Change backups', 'تغيير النسخ الاحتياطي')}>
      <form onSubmit={(event) => void save(event)} className="grid gap-3.5" dir={ar ? 'rtl' : 'ltr'} data-testid="server-backup-form">
        <div className={styles.field}>
          <div>
            <label htmlFor="backup-hour">{say('Runs every day at', 'يعمل كل يوم الساعة')}</label>
            <span className={shared.note}>{zoneWords(ar)}</span>
          </div>
          <select id="backup-hour" className={styles.input} value={hour} onChange={(event) => setHour(Number(event.target.value))}>
            {Array.from({ length: 24 }, (_, value) => (
              <option key={value} value={value}>{hourWords(value, ar)}</option>
            ))}
          </select>
        </div>
        {FIELDS.map(([field, en, arabic]) => (
          <div key={field} className={styles.field}>
            <div>
              <label htmlFor={`backup-${field}`}>{say(en, arabic)}</label>
              <span className={shared.note}>
                {view.ranges[field][0]} {say('to', 'إلى')} {view.ranges[field][1]}
              </span>
            </div>
            <input
              id={`backup-${field}`}
              className={styles.input}
              inputMode="numeric"
              value={typed[field]}
              aria-invalid={!fits(field)}
              onChange={(event) => setTyped({ ...typed, [field]: event.target.value.trim() })}
            />
          </div>
        ))}
        <p className={shared.note}>{say('Lower numbers delete older copies at the next backup.', 'الأعداد الأقل تحذف النسخ الأقدم عند النسخة التالية.')}</p>
        {failed && <p role="alert">{say('Couldn’t save. Try again.', 'تعذر الحفظ. حاول مجددًا.')}</p>}
        <div className={shared.btns}>
          <button type="submit" disabled={busy || !valid} className={`${shared.tab} ${shared.go}`}>{say('Save', 'حفظ')}</button>
          <button type="button" className={shared.tab} onClick={close}>{say('Cancel', 'إلغاء')}</button>
        </div>
      </form>
    </FormSheet>
  );
}

/** Admin > Server: the backups and their four values, whether the game answers, and Orbit's own size and version. Super admins only. */
export default function ServerPage() {
  const replacePage = useReplacePage();
  const [view, setView] = useState<ServerView | null>(null);
  const [failed, setFailed] = useState(false);
  const [changing, setChanging] = useState(false);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    setFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/server');
      if (mine !== latest.current) return;
      if (response.status === 401 || response.status === 403) return replacePage('/admin');
      if (!response.ok) throw new Error('load');
      const next = (await response.json()) as ServerView;
      if (mine === latest.current) setView(next);
    } catch {
      if (mine === latest.current) setFailed(true);
    }
  }, [replacePage]);

  useEffect(() => {
    void load();
  }, [load]);

  const ar = useArabic();
  const say = (en: string, arabic: string) => (ar ? arabic : en);
  const title = say('Server', 'الخادم');
  return (
    <div dir={ar ? 'rtl' : 'ltr'} lang={ar ? 'ar-SA' : 'en-US'} className="grid min-w-0 gap-1" data-testid="server-page">
      <div className={shared.eyebrow}>{say('Admin', 'الإدارة')}</div>
      <h1 className="orbit-display text-2xl font-bold leading-tight">{title}</h1>
      {failed ? (
        <LoadError label={title} retry={() => void load()} />
      ) : !view ? (
        <LoadingRows label={title} rows={4} />
      ) : (
        <>
          <p className={shared.sub} data-testid="server-headline">{headline(view, ar)}</p>
          <h2 className={styles.heading}>{say('Backups', 'النسخ الاحتياطي')}</h2>
          {view.backups.length === 0 ? (
            <p className={shared.empty} data-testid="server-no-backups">
              {say('No backup has reported yet. Backups start once the backup service is set up on each server.', 'لم تصل أي نسخة احتياطية بعد. يبدأ النسخ بعد إعداد خدمة النسخ على كل خادم.')}
            </p>
          ) : (
            <div className={styles.pair}>
              {view.backups.map((card) => (
                <Backup key={card.source} card={card} ar={ar} />
              ))}
            </div>
          )}
          <section className={`${styles.card} mt-2`} data-testid="server-schedule">
            <h3 className={styles.head}>{say('When and how long', 'متى وكم تُحفظ')}</h3>
            <p className={styles.line}>
              <span>{say('Runs every day at', 'يعمل كل يوم الساعة')}</span>
              <span>{hourWords(view.settings.hourUtc, ar)} {zoneWords(ar)}</span>
            </p>
            <p className={styles.line}>
              <span>{say('Copies kept', 'النسخ المحفوظة')}</span>
              <span>
                {say(
                  `${view.settings.keepDaily} daily, ${view.settings.keepWeekly} weekly, ${view.settings.keepMonthly} monthly`,
                  `يومية ${view.settings.keepDaily}، أسبوعية ${view.settings.keepWeekly}، شهرية ${view.settings.keepMonthly}`,
                )}
              </span>
            </p>
            <div className={shared.btns}>
              <button type="button" className={shared.tab} data-testid="server-change" onClick={() => setChanging(true)}>{say('Change', 'تغيير')}</button>
            </div>
          </section>
          <div className={styles.pair}>
            <div>
              <h2 className={styles.heading}>{say('Working now', 'يعمل الآن')}</h2>
              <section className={styles.card} data-testid="server-working">
                {view.working.map((one) => (
                  <p key={one.service} className={styles.line}>
                    <span>{SERVICE[one.service][ar ? 1 : 0]}</span>
                    <span className={one.state === 'answering' ? styles.good : one.state === 'down' ? styles.warn : undefined}>
                      {one.state === 'answering' ? say('Answering', 'يرد') : one.state === 'down' ? say('Not answering', 'لا يرد') : say('Not checked', 'لم يُفحص')}
                    </span>
                  </p>
                ))}
              </section>
            </div>
            <div>
              <h2 className={styles.heading}>{say('About Orbit', 'عن Orbit')}</h2>
              <section className={styles.card} data-testid="server-about">
                <p className={styles.line}>
                  <span>{say('Database size', 'حجم قاعدة البيانات')}</span>
                  <span><bdi dir="ltr">{view.databaseBytes === null ? say('Not read', 'لم يُقرأ') : sizeWords(view.databaseBytes)}</bdi></span>
                </p>
                <p className={styles.line}>
                  <span>{say('Version', 'الإصدار')}</span>
                  <span><bdi dir="ltr">{view.version}</bdi></span>
                </p>
              </section>
            </div>
          </div>
          {changing && (
            <ChangeBackups
              view={view}
              ar={ar}
              close={() => setChanging(false)}
              saved={(settings) => {
                setView({ ...view, settings });
                setChanging(false);
              }}
            />
          )}
        </>
      )}
    </div>
  );
}
