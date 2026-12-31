'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useAdminLanguage } from '../use-admin-language';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { Context, EntityRow, Figure, Figures, LoadError, LoadingRows, SectionHeader, StatLine } from './ds';
import { WokaAvatar } from './profile-card';
import { SurePill } from './sure-pill';
import styles from './ds/ds.module.css';
import { COSTS_MAX_DAYS, amountWords, askedForLine, computerTime, day, didLine, dollars, givenDates, givenPill, goesLines } from '@/lib/costs-words';
import type { CostsReport, GoesRow, GivenRow, AskedRow, WayRow } from '@/lib/meter-costs';

/** A row that leads nowhere: the same card as a list row, without the arrow. */
function Line({ title, context, aside, testId }: { title: string; context?: ReactNode; aside?: ReactNode; testId?: string }) {
  return (
    <div className={styles.row} data-testid={testId}>
      <div className={styles.rowText}>
        <strong className="text-sm font-semibold leading-snug">{title}</strong>
        {context}
      </div>
      {aside && <div className={styles.aside}>{aside}</div>}
    </div>
  );
}

const goesNames: Record<GoesRow['key'], string> = {
  models: 'نماذج الذكاء الاصطناعي', voice: 'الصوت', computers: 'أجهزة الكمبيوتر',
  instant: 'التطبيقات الفورية', apps: 'التكاليف الإضافية للتطبيقات', files: 'الملفات المحفوظة',
};
const wayNames: Record<WayRow['key'], string> = { answered: 'ردّ فقط', app: 'استخدم تطبيقًا', computer: 'استخدم الكمبيوتر' };
const requests: Record<NonNullable<AskedRow['category']>, string> = {
  apps: 'نفد رصيد التطبيقات الفورية', replies: 'نفدت ردود Universe AI مؤقتًا', tasks: 'نفدت ردود Universe AI للأهداف والمهام مؤقتًا',
  computer: 'نفد وقت الكمبيوتر لهذا الشهر', storage: 'طلب مساحة إضافية في Drive',
};
const dateAr = (iso: string) => new Date(iso).toLocaleDateString('ar-u-nu-latn', { day: 'numeric', month: 'short' });
const askedAr = (row: AskedRow) => [row.category && requests[row.category], row.askedByBrick && `طلبه ${row.askedByBrick}`].filter(Boolean).join(' · ');
const giftAr = (row: GivenRow) => row.noLimit || row.multiplier === null ? 'بلا حد' : row.multiplier === 2 ? 'ضعف المعتاد' : `${row.multiplier} أضعاف المعتاد`;
const giftDatesAr = (row: GivenRow) => `من ${dateAr(row.startsAt)} إلى ${dateAr(row.endsAt)}${row.ended ? '، انتهت' : ''}`;
const giftPillAr = (row: GivenRow) => row.settlement === 'gift' ? 'هدية' : row.billedAt ? 'تمت الفوترة' : 'بانتظار الفوترة';

function timeAr(seconds: number) {
  if (seconds <= 0) return null;
  return seconds >= 3600 ? `وقت الكمبيوتر بالساعات ${Math.round(seconds / 3600)}` : `وقت الكمبيوتر بالدقائق ${Math.max(1, Math.round(seconds / 60))}`;
}

function didAr(row: Parameters<typeof didLine>[0]) {
  return [row.replies > 0 && `عدد الردود ${row.replies}`, row.appUses > 0 && `مرات استخدام التطبيقات ${row.appUses}`, timeAr(row.computerSeconds)];
}

function goesAr(row: GoesRow) {
  const our = row.ourMicros === null ? 'لم يُعرف السعر بعد' : `بحسب حسابنا ${dollars(row.ourMicros)}`;
  if (row.key === 'files') {
    const gb = (row.bytes ?? 0) / 1_000_000_000;
    return [gb >= 0.1 ? `المحفوظ ${gb.toFixed(1)} غيغابايت` : gb > 0 ? 'المحفوظ أقل من 0.1 غيغابايت' : 'لا ملفات محفوظة بعد', row.ourMicros === null ? 'لم يُحدّد السعر بعد' : `${our} شهريًا`];
  }
  if (row.key === 'apps' || row.key === 'instant') {
    return [`مرات الاستخدام ${row.uses ?? 0}`, our, !!row.releasedUnconfirmed && `مرات تشغيل أُفرج عن تكلفتها دون تأكيد ${row.releasedUnconfirmed}`];
  }
  return [row.ourMicros === null ? 'لم تتوفر حصيلتنا بعد' : our,
    row.ourMicros !== null && row.settledMicros !== null && `سوّت الخدمة ${dollars(row.settledMicros)}`,
    row.unpriced > 0 && `مرات استخدام بلا سعر حتى الآن ${row.unpriced}`];
}

const dayInput = (date: Date) => date.toISOString().slice(0, 10);

/**
 * What Universe AI costs us (game #1999), from the meter's books: by dates, person, Brick and day. It was the Costs page; the Budget page
 * now keeps it behind one row.
 */
export function CostsDetail() {
  const { ar, lang, dir } = useAdminLanguage();
  const replacePage = useReplacePage();
  const today = new Date();
  const [range, setRange] = useState({ from: dayInput(new Date(today.getTime() - 6 * 86400000)), to: dayInput(today) });
  // The report is kept with the dates it was read for, and shown only while those are the dates in the boxes: when one valid date is
  // changed to another, the old figures are not painted under the new dates before they are read
  const [loaded, setLoaded] = useState<{ data: CostsReport; from: string; to: string } | null>(null);
  const report = loaded && loaded.from === range.from && loaded.to === range.to ? loaded.data : null;
  const [failed, setFailed] = useState(false);
  // Only the latest read may show: a slower read of older dates must not land on top of the dates now showing
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    // The figures showing belong to the old dates, so they go while the new dates load
    setLoaded(null);
    setFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/meter-costs?from=${range.from}&to=${range.to}`);
      if (mine !== latest.current) return;
      if (response.status === 401 || response.status === 403) {
        replacePage('/admin');
        return;
      }
      if (!response.ok) throw new Error('load');
      const next = (await response.json()) as CostsReport;
      if (mine === latest.current) setLoaded({ data: next, from: range.from, to: range.to });
    } catch {
      if (mine === latest.current) setFailed(true);
    }
  }, [range.from, range.to, replacePage]);

  // Figures only ever belong to the dates showing: while the dates are not a usable range, none are shown
  const span = range.from && range.to ? (new Date(range.to).getTime() - new Date(range.from).getTime()) / 86400000 : null;
  const datesReady = span !== null && span >= 0 && span < COSTS_MAX_DAYS;
  const datesWords = ar ? (span === null ? 'حدّد التاريخين لعرض التكاليف.' : span < 0 ? 'تاريخ البداية بعد تاريخ النهاية. رتّب التاريخين لعرض التكاليف.' : `اختر فترة لا تتجاوز ${COSTS_MAX_DAYS} يومًا شاملةً تاريخي البداية والنهاية لعرض التكاليف.`) : span === null ? 'Pick both dates to see the costs.' : span < 0 ? 'The first date comes after the last one. Put them in order to see the costs.' : `Pick a range of at most ${COSTS_MAX_DAYS} days, including both dates, to see the costs.`;

  useEffect(() => {
    if (datesReady) load();
    else {
      latest.current += 1;
      setLoaded(null);
    }
  }, [datesReady, load]);

  const asked = report?.asked ?? [];
  const given = report?.given ?? [];

  return (
    <div className="grid min-w-0 gap-6" data-testid="costs-page" dir={dir} lang={lang}>
      {datesReady && report && (
        <Figures>
          <Figure value={dollars(report.totals.costMicros)} label={ar ? (report.totals.partEstimated ? 'التكلفة علينا · بعضها تقديري' : 'التكلفة علينا') : report.totals.partEstimated ? 'cost to us · part estimated' : 'cost to us'} />
          <Figure value={report.totals.people} label={ar ? 'الأشخاص' : 'people'} />
          <Figure value={report.totals.guests} label={ar ? 'الضيوف' : 'guests'} />
          <Figure value={report.totals.bricks} label={ar ? 'وحدات Brick' : 'Bricks'} />
          <Figure value={report.totals.computers} label={ar ? 'أجهزة الكمبيوتر' : 'computers'} />
        </Figures>
      )}

      <section aria-labelledby="costs-range" className="min-w-0 rounded-2xl border bg-card p-4 sm:p-5">
        <h2 id="costs-range" className="sr-only">
          {ar ? 'التواريخ' : 'Dates'}
        </h2>
        <div className="grid grid-cols-2 gap-4">
          <div className="space-y-2">
            <Label htmlFor="from">{ar ? 'من' : 'From'}</Label>
            <Input id="from" type="date" className="h-11" value={range.from} onChange={(event) => setRange({ ...range, from: event.target.value })} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="to">{ar ? 'إلى' : 'To'}</Label>
            <Input id="to" type="date" className="h-11" value={range.to} onChange={(event) => setRange({ ...range, to: event.target.value })} />
          </div>
        </div>
      </section>

      {!datesReady ? (
        <p className="text-sm text-muted-foreground" data-testid="costs-dates-note" role="status">
          {datesWords}
        </p>
      ) : failed ? (
        <LoadError label={ar ? 'التكاليف' : 'the costs'} retry={load} />
      ) : !report ? (
        <LoadingRows label={ar ? 'التكاليف' : 'the costs'} rows={4} />
      ) : (
        <>
          <section aria-labelledby="costs-goes" className="min-w-0" data-testid="costs-goes">
            <SectionHeader id="costs-goes" title={ar ? 'حسابنا وحساب الخدمة' : 'Our count and theirs'} />
            <div className="grid min-w-0 gap-0.5">
              {report.goes.map((row) => (
                <Line key={row.key} testId={`costs-goes-${row.key}`} title={ar ? goesNames[row.key] : row.title} context={<StatLine items={ar ? goesAr(row) : goesLines(row)} />} aside={<SurePill how={row.sure} />} />
              ))}
            </div>
            <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
              {ar ? 'المقاس هو ما حسبناه وقدّمت الخدمة رقمها له. والتقديري هو ما حسبناه وفق قائمة أسعار، ونقدّر أيضًا مقدار الاستخدام في الرد المتوقف. ما دفعه شخص آخر استُخدم فيه مفتاحه الخاص. وغير المعروف لم يتوفر له سعر بعد. والمبلغ المسوّى هو ما سوّته الخدمة حتى الآن.' : 'Measured: we counted it and the provider gave its own figure. Estimated: we counted it with a price from a list; for a stopped reply, we estimate how much it used too. Paid by someone else: on a person’s own key. Unknown: nothing to price it with yet. “Settled” is what the provider has settled so far.'}
            </p>
          </section>

          <section aria-labelledby="costs-people" className="min-w-0" data-testid="costs-people">
            <SectionHeader id="costs-people" title={ar ? 'حسب الشخص' : 'By person'} count={report.people.total} />
            <div className="grid min-w-0 gap-0.5">
              {report.people.rows.map((person) => (
                <EntityRow
                  key={person.id}
                  href={`/admin/users/${person.id}`}
                  kind="people"
                  chevron
                  leading={<WokaAvatar layers={person.woka} name={person.name} size={40} />}
                  title={person.name}
                  context={<StatLine items={[dollars(person.costMicros), ar ? `وحدات Brick ${person.bricks}` : `${person.bricks} ${person.bricks === 1 ? 'Brick' : 'Bricks'}`, person.extraUntil && (ar ? `استخدام إضافي حتى ${dateAr(person.extraUntil)}` : `Extra usage until ${day(person.extraUntil)}`)]} />}
                  meta={<StatLine items={ar ? didAr(person) : didLine(person)} />}
                />
              ))}
            </div>
            {report.people.total === 0 && <p className="text-sm text-muted-foreground">{ar ? 'لا توجد سجلات في هذه الفترة.' : 'Nothing recorded in these dates.'}</p>}
            {report.people.more.count > 0 && (
              <p className="mt-3 text-sm text-muted-foreground">
                {ar ? `أشخاص آخرون (${report.people.more.count}) · ${dollars(report.people.more.costMicros)}` : <>{report.people.more.count.toLocaleString('en')} more {report.people.more.count === 1 ? 'person' : 'people'} · {dollars(report.people.more.costMicros)}</>}
              </p>
            )}
          </section>

          <section aria-labelledby="costs-asked" className="min-w-0" data-testid="costs-asked">
            <SectionHeader id="costs-asked" title={ar ? 'طلبات المزيد' : 'Asked for more'} count={asked.length} />
            <div className="grid min-w-0 gap-0.5">
              {asked.map((person) => (
                <EntityRow
                  key={`${person.personId}:${person.category ?? 'unnamed'}`}
                  href={`/admin/users/${person.personId}`}
                  kind="people"
                  chevron
                  leading={<WokaAvatar layers={person.woka} name={person.name} size={40} />}
                  title={person.name}
                  context={<StatLine items={[askedWhen(person.askedAt, ar), ar ? askedAr(person) : askedForLine(person.category, person.askedByBrick)]} />}
                />
              ))}
            </div>
            {asked.length === 0 && <p className="text-sm text-muted-foreground">{ar ? 'لا أحد ينتظر.' : 'Nobody is waiting.'}</p>}
            {report.askedMore > 0 && (
              <p className="mt-3 text-sm text-muted-foreground" data-testid="costs-asked-more">
                {ar ? `عدد الأشخاص الآخرين في الانتظار ${report.askedMore}. تظهر طلباتهم هنا بعد الرد على الطلبات أعلاه.` : <>{report.askedMore.toLocaleString('en')} more {report.askedMore === 1 ? 'person is' : 'people are'} waiting. They show here as the ones above are answered.</>}
              </p>
            )}
          </section>

          <section aria-labelledby="costs-given" className="min-w-0" data-testid="costs-given">
            <SectionHeader id="costs-given" title={ar ? 'الاستخدام الإضافي الممنوح' : 'Extra usage given'} count={given.length} />
            <div className="grid min-w-0 gap-0.5">
              {given.map((gift) => (
                <EntityRow
                  key={gift.grantKey}
                  href={`/admin/users/${gift.personId}`}
                  kind="people"
                  chevron
                  leading={<WokaAvatar layers={gift.woka} name={gift.name} size={40} />}
                  title={gift.name}
                  context={<StatLine items={ar ? [giftAr(gift), giftDatesAr(gift)] : [amountWords(gift), givenDates(gift)]} />}
                  meta={<StatLine items={ar ? [`${dollars(gift.aboveUsualMicros)} فوق المعتاد حتى الآن`, `منحها ${gift.givenByName}`] : [`${dollars(gift.aboveUsualMicros)} above the usual so far`, `given by ${gift.givenByName}`]} />}
                  aside={<span className={styles.pill}>{ar ? giftPillAr(gift) : givenPill(gift)}</span>}
                />
              ))}
            </div>
            {given.length === 0 && <p className="text-sm text-muted-foreground">{ar ? 'لم تُمنح أي إضافة.' : 'Nothing has been given.'}</p>}
            <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
              {ar ? 'استخدم هذه القائمة لإصدار الفواتير يدويًا حتى يُعدّ الدفع. لا يلزم سداد قيمة الهدية. تبقى علامة «بانتظار الفوترة» حتى تضع علامة «تمت الفوترة» على صفحة الشخص. «فوق المعتاد» هي التكلفة الإضافية علينا من وقت الكمبيوتر حتى الآن.' : 'Use this list to bill by hand until payments are set up. A gift is never owed. “To bill” stays until you mark it billed on the person’s page. “Above the usual” is what it has cost us so far, in computer time.'}
            </p>
          </section>

          <section aria-labelledby="costs-bricks" className="min-w-0" data-testid="costs-bricks">
            <SectionHeader id="costs-bricks" title={ar ? 'حسب وحدة Brick' : 'By Brick'} count={report.bricks.total} />
            <div className="grid min-w-0 gap-0.5">
              {report.bricks.rows.map((brick) => (
                <EntityRow
                  key={brick.id}
                  href={`/admin/bots/${brick.id}`}
                  kind="bot"
                  chevron
                  title={brick.name}
                  context={brick.ownerName && brick.ownerId ? <Context parts={[{ label: brick.ownerName, kind: 'people' }]} /> : undefined}
                  meta={
                    brick.sure === 'Paid by someone else' ? (
                      // The pill goes under the words, so a narrow phone wraps it instead of scrolling sideways
                      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        <StatLine items={[ar ? `عدد الردود باستخدام المفتاح الخاص ${brick.ownKeyReplies}` : `${brick.ownKeyReplies.toLocaleString('en')} ${brick.ownKeyReplies === 1 ? 'reply' : 'replies'} on their own key`]} />
                        <SurePill how="Paid by someone else" />
                      </span>
                    ) : (
                      <StatLine items={[dollars(brick.costMicros), ...(ar ? didAr(brick) : didLine(brick))]} />
                    )
                  }
                />
              ))}
            </div>
            {report.bricks.total === 0 && <p className="text-sm text-muted-foreground">{ar ? 'لم يسجَّل أي نشاط لوحدات Brick في هذه الفترة.' : 'No Brick did anything in these dates.'}</p>}
            {report.bricks.more.count > 0 && (
              <p className="mt-3 text-sm text-muted-foreground">
                {ar ? `وحدات Brick أخرى (${report.bricks.more.count}) · ${dollars(report.bricks.more.costMicros)}` : <>{report.bricks.more.count.toLocaleString('en')} more {report.bricks.more.count === 1 ? 'Brick' : 'Bricks'} · {dollars(report.bricks.more.costMicros)}</>}
              </p>
            )}
          </section>

          <section aria-labelledby="costs-ways" className="min-w-0" data-testid="costs-ways">
            <SectionHeader id="costs-ways" title={ar ? 'حسب ما فعله Brick' : 'By what a Brick did'} />
            <div className="grid min-w-0 gap-0.5">
              {report.ways.map((way) => (
                <Line
                  key={way.key}
                  title={ar ? wayNames[way.key] : way.title}
                  context={
                    <StatLine
                      items={[
                        dollars(way.costMicros),
                        way.key === 'answered' && (ar ? `عدد الردود ${way.replies}` : `${way.replies.toLocaleString('en')} ${way.replies === 1 ? 'reply' : 'replies'}`),
                        way.key === 'app' && (ar ? `مرات استخدام التطبيقات ${way.appUses}` : `${way.appUses.toLocaleString('en')} ${way.appUses === 1 ? 'app use' : 'app uses'}`),
                        way.key === 'computer' && (ar ? `عدد المهام ${way.jobs}` : `${way.jobs.toLocaleString('en')} ${way.jobs === 1 ? 'job' : 'jobs'}`),
                        way.key === 'computer' && (ar ? timeAr(way.computerSeconds) : computerTime(way.computerSeconds)),
                      ]}
                    />
                  }
                />
              ))}
            </div>
          </section>

          <section aria-labelledby="costs-guests" className="min-w-0" data-testid="costs-guests">
            <SectionHeader id="costs-guests" title={ar ? 'وحدات Brick للضيوف حسب العالم' : 'Bricks for guests, by universe'} />
            <div className="grid min-w-0 gap-0.5">
              {report.guests.map((universe) => (
                <EntityRow
                  key={universe.universeKey}
                  href={universe.universeKey === 'outside' ? '/admin/ai-providers/costs' : `/admin/universes/${universe.universeKey}`}
                  kind="universe"
                  universeId={universe.universeKey === 'outside' ? undefined : universe.universeKey}
                  chevron
                  title={ar && universe.universeKey === 'outside' ? 'خارج أي عالم' : universe.name}
                  context={<StatLine items={ar ? [dollars(universe.costMicros), `عدد الضيوف ${universe.guests}`, `عدد الردود ${universe.replies}`] : [dollars(universe.costMicros), `${universe.guests.toLocaleString('en')} ${universe.guests === 1 ? 'guest' : 'guests'}`, `${universe.replies.toLocaleString('en')} ${universe.replies === 1 ? 'reply' : 'replies'}`]} />}
                />
              ))}
            </div>
            {report.guests.length === 0 && <p className="text-sm text-muted-foreground">{ar ? 'لم يستخدم أي ضيف وحدة Brick في هذه الفترة.' : 'No guest used a Brick in these dates.'}</p>}
          </section>

          <section aria-labelledby="costs-days" className="min-w-0" data-testid="costs-days">
            <SectionHeader id="costs-days" title={ar ? 'حسب اليوم' : 'By day'} />
            <ul className="grid min-w-0 gap-1 rounded-2xl border bg-card p-2">
              {report.days.map((entry) => (
                <li key={entry.day} className="flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-xl px-3 text-sm">
                  <span className="min-w-0">{new Date(`${entry.day}T00:00:00Z`).toLocaleDateString(ar ? 'ar-u-nu-latn' : 'en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}</span>
                  <span className="flex flex-none items-baseline gap-3">
                    <span className="text-xs text-muted-foreground">
                      {ar ? `عدد الأشخاص ${entry.people}` : <>{entry.people.toLocaleString('en')} {entry.people === 1 ? 'person' : 'people'}</>}
                    </span>
                    <strong dir="ltr" className="min-w-14 text-right font-semibold tabular-nums">{dollars(entry.costMicros)}</strong>
                  </span>
                </li>
              ))}
            </ul>
            {report.days.length === 0 && <p className="text-sm text-muted-foreground">{ar ? 'لا توجد سجلات في هذه الفترة.' : 'Nothing recorded in these dates.'}</p>}
          </section>
        </>
      )}
    </div>
  );
}

/** "Today at 1:05 PM" for today, the day for an earlier one. */
function askedWhen(iso: string, ar: boolean): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString(ar ? 'ar-SA' : 'en-US', { hour: 'numeric', minute: '2-digit' });
  if (ar) return `${at.toDateString() === new Date().toDateString() ? 'اليوم' : dateAr(iso)} الساعة ${time}`;
  return at.toDateString() === new Date().toDateString() ? `Today at ${time}` : `${day(iso)} at ${time}`;
}
