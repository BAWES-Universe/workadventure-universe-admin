'use client';

// The short Limits page: what each person gets, what everyone shares, and the technical limits behind one line.
// A row shows what is saved (nothing here has a built-in amount) and opens the sheet that changes it.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ChevronRight, Pencil, Settings, User, Users } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { LoadError, LoadingRows, PageHeader } from '../components/ds';
import { FormSheet } from '../components/form-sheet';
import { AiSheet, DefaultSheet } from '../ai-providers/grants/grants-sheets';
import { SheetButtons, sendJson } from '../ai-providers/grants/grants-parts';
import { dollarsText, microsOfDollars, usd } from '@/lib/grants-view';
import { SHARED_NAME, bytesWords, moneyEachWords, ranOutWords, sharedState, type LimitsOverview, type RanOut, type SharedKey } from '@/lib/limits-overview-view';

type Open = 'aiReplies' | 'computers' | 'files' | 'appUses' | 'instant' | SharedKey | null;

/** One saved number typed into a box: how it is shown, read back and saved. */
interface Typed {
  title: string;
  description: string;
  unit: string;
  saved: string;
  /** What is saved for the typed text, or null while the text is not a figure that can be saved. */
  read: (text: string) => number | null;
  url: string;
  field: string;
  after: string;
  stat?: RanOut;
}

/** The figure as it is saved, or null when it is not one: a number too large once scaled would be sent as nothing, and clear the limit. */
const wholeOf = (scale: number) => (text: string) => {
  const value = Math.round(Number(text.trim()) * scale);
  return text.trim() !== '' && Number.isSafeInteger(value) && value >= 0 ? value : null;
};

/** Two decimals, and more for a limit so small it would read as 0. */
const gigabytesText = (gigabytes: number) => String(gigabytes > 0 && gigabytes < 0.01 ? +gigabytes.toPrecision(2) : +gigabytes.toFixed(2));

/** A limit may be 0 (it stops that thing), which `microsOfDollars` does not take: it reads amounts to give. */
const dollarsOrZero = (text: string) => (/^\$?0+(\.0{1,2})?$/.test(text.trim()) ? 0 : microsOfDollars(text));

function typedRows(data: LimitsOverview): Partial<Record<Exclude<Open, null>, Typed>> {
  const shared = (key: SharedKey) => data.together.find((row) => row.key === key)?.limit ?? null;
  const money = (title: string, description: string, micros: number | null, field: string, after: string, stat?: RanOut): Typed => ({
    title,
    description,
    unit: 'US dollars a month',
    saved: dollarsText(micros),
    read: dollarsOrZero,
    url: '/api/admin/meter-settings',
    field,
    after,
    stat,
  });
  const gigabyte = 1024 ** 3;
  return {
    appUses: money('App uses for each person', 'The most Universe pays in a month for one person’s steps in Apps connected by sign-in. Apps connected with their own key aren’t counted.', data.each.appUses, 'appUseMemberCeilingMicros', 'When someone runs out, their Brick says so and those Apps wait for the 1st.', data.stats.appUses),
    files: {
      title: 'Files for each person',
      description: 'How much one person may keep of the files their Bricks’ jobs made.',
      unit: 'GB',
      saved: data.each.files === null ? '' : gigabytesText(data.each.files / gigabyte),
      read: wholeOf(gigabyte),
      url: '/api/admin/workbench',
      field: 'maxKeptBytesPerPerson',
      after: 'A file that would take someone over this isn’t kept, and their Brick says so.',
    },
    apps: money('Apps, everyone together', 'The most Universe pays in a month for steps in Apps connected by sign-in.', shared('apps'), 'appUseCeilingMicros', 'When it is used up, those Apps wait for the 1st. 0 stops them.'),
    computers: money('Computers, everyone together', 'The most all computer work may cost in a month.', shared('computers'), 'poolCeilingMicros', 'When it is used up, computer jobs wait.'),
    voice: {
      title: 'Voice, everyone together',
      description: 'Audio heard and voice spoken on Universe AI in a month.',
      unit: 'minutes a month',
      saved: shared('voice') === null ? '' : String(Math.round((shared('voice') as number) / 60)),
      read: wholeOf(60),
      url: '/api/admin/meter-settings',
      field: 'speechCeilingSeconds',
      after: 'When it is used up, Bricks carry on in text. 0 stops voice.',
    },
    gifts: money('Gifts and extra', 'What Universe funds in a month for credit it gives: defaults, renewals and gifts.', shared('gifts'), 'rolloutBudgetMicros', 'When it is used up, nothing more is given until the 1st.'),
  };
}

function RanOutBox({ stat }: { stat?: RanOut }) {
  if (!stat) return null;
  return (
    <div className="rounded-2xl bg-foreground/[.04] px-4 py-3" data-testid="limits-ran-out">
      <strong className="text-sm font-semibold">With the amount you have now</strong>
      <p className="text-sm text-muted-foreground">{ranOutWords(stat)}</p>
    </div>
  );
}

function TypedSheet({ row, onClose, onSaved }: { row: Typed | null; onClose: () => void; onSaved: () => void }) {
  const { addToast } = useToast();
  const [text, setText] = useState(row?.saved ?? '');
  const [saving, setSaving] = useState(false);
  const value = row ? row.read(text) : null;

  async function save() {
    if (!row || value === null) return;
    // What was shown is rounded: saved as typed back, it would move the limit nobody touched
    if (text === row.saved) return onClose();
    setSaving(true);
    const result = await sendJson(row.url, 'PATCH', { [row.field]: value });
    setSaving(false);
    if (!result.ok) {
      addToast({ description: result.error ?? 'That didn’t save.', variant: 'error' });
      return;
    }
    addToast({ description: 'Saved', variant: 'success', duration: 2000 });
    onSaved();
  }

  return (
    <FormSheet open={row !== null} onOpenChange={(next) => !next && onClose()} title={row?.title ?? ''} description={row?.description}>
      {row && (
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <div className="flex items-center gap-3">
            <Input className="h-12" inputMode="decimal" aria-label={row.title} placeholder="Type an amount" value={text} onChange={(event) => setText(event.target.value)} />
            <span className="whitespace-nowrap text-sm text-muted-foreground">{row.unit}</span>
          </div>
          <RanOutBox stat={row.stat} />
          <p className="text-sm text-muted-foreground">{row.after}</p>
          <SheetButtons go="Save" disabled={value === null} saving={saving} onCancel={onClose} />
        </form>
      )}
    </FormSheet>
  );
}

function Card({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <section className="min-w-0 rounded-[22px] border border-border bg-card p-5" aria-label={title}>
      <div className="flex items-center gap-3 pb-3">
        <span className="flex h-11 w-11 items-center justify-center rounded-full bg-violet-500/20 text-violet-600 dark:text-violet-300">{icon}</span>
        <h2 className="orbit-display text-lg font-bold">{title}</h2>
      </div>
      {children}
    </section>
  );
}

function Row({ label, value, share, onOpen }: { label: string; value: string; share?: number | null; onOpen: () => void }) {
  return (
    <button type="button" className="block w-full border-t border-border py-3.5 text-start" onClick={onOpen} aria-label={`Change ${label}: ${value}`}>
      <span className="flex items-center justify-between gap-3">
        <span className="text-sm">{label}</span>
        <span className="flex items-center gap-3 text-sm text-muted-foreground">
          {value}
          <Pencil className="h-4 w-4 shrink-0" aria-hidden />
        </span>
      </span>
      {share !== undefined && share !== null && (
        <span className="mt-2 block h-2 overflow-hidden rounded-full bg-foreground/10">
          <span className="block h-full bg-gradient-to-r from-violet-600 to-blue-500" style={{ width: `${share * 100}%` }} />
        </span>
      )}
    </button>
  );
}

export default function LimitsPage() {
  const replacePage = useReplacePage();
  const [data, setData] = useState<LimitsOverview | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<Open>(null);
  // "computers" names both a person's row and the shared one, so the shared card opens its own
  const [sharedOpen, setSharedOpen] = useState<SharedKey | null>(null);
  // Which editor is on screen, counted: a save that finishes after its editor was dismissed must not close the one opened since
  const [opening, setOpening] = useState(0);
  const onScreen = useRef(0);
  // The figures an editor opened with: a read that lands while it is open must not put them back over what is being typed
  const [openedWith, setOpenedWith] = useState<LimitsOverview | null>(null);
  const nextEditor = () => {
    onScreen.current += 1;
    setOpening(onScreen.current);
    setOpenedWith(data);
  };
  const edit = (which: Open) => {
    nextEditor();
    setOpen(which);
  };
  const editShared = (which: SharedKey) => {
    nextEditor();
    setSharedOpen(which);
  };

  // Only the newest read is shown: a save reads again, and the earlier read finishing last must not put old figures back
  const latest = useRef(0);
  const read = useCallback(async () => {
    const mine = ++latest.current;
    const result = await sendJson('/api/admin/limits', 'GET');
    return mine === latest.current ? result : null;
  }, []);
  const show = useCallback(
    (result: Awaited<ReturnType<typeof sendJson>> | null) => {
      if (!result) return;
      if (result.status === 401 || result.status === 403) {
        replacePage('/admin');
        return;
      }
      setFailed(!result.ok || !result.data);
      if (result.ok && result.data) setData(result.data as unknown as LimitsOverview);
    },
    [replacePage],
  );
  const load = useCallback(() => {
    void read().then(show);
  }, [read, show]);
  // The first read shows its answer in a callback, once it comes
  useEffect(() => {
    void read().then(show);
  }, [read, show]);

  const saved = () => {
    if (onScreen.current === opening) {
      setOpen(null);
      setSharedOpen(null);
    }
    load();
  };
  const edited = openedWith ?? data;
  const typed = edited && open ? typedRows(edited)[open] : undefined;
  const sharedTyped = edited && sharedOpen ? typedRows(edited)[sharedOpen] : undefined;

  return (
    <div className="grid min-w-0 gap-5" data-testid="limits-page">
      <PageHeader kind="provider" title="Limits" context={<span className="text-sm text-muted-foreground">What everyone gets each month. To change one person, open them in <Link className="underline" href="/admin/people">People</Link>.</span>} />
      {failed ? (
        <LoadError label="the limits" retry={load} />
      ) : !data ? (
        <LoadingRows label="the limits" rows={3} />
      ) : (
        <>
          <div className="grid min-w-0 items-start gap-4 lg:grid-cols-2">
            <Card icon={<User className="h-5 w-5" />} title="Each person">
              <Row label="AI replies" value={`${data.each.aiReplies.signedIn.toLocaleString('en')} every ${data.each.aiReplies.windowHours} hours`} onOpen={() => edit('aiReplies')} />
              <Row label="Computer time" value={moneyEachWords(data.each.computers)} onOpen={() => edit('computers')} />
              <Row label="Files" value={bytesWords(data.each.files)} onOpen={() => edit('files')} />
              <Row label="App uses" value={data.each.appUses === null ? 'Not set' : `${usd(data.each.appUses)} a month`} onOpen={() => edit('appUses')} />
              <Row label="Instant Apps" value={moneyEachWords(data.each.instant)} onOpen={() => edit('instant')} />
            </Card>
            <Card icon={<Users className="h-5 w-5" />} title="Everyone together">
              {data.together.map((row) => {
                const state = sharedState(row);
                return <Row key={row.key} label={SHARED_NAME[row.key]} value={state.words} share={state.share} onOpen={() => editShared(row.key)} />;
              })}
              <p className="border-t border-border pt-3.5 text-sm text-muted-foreground">{"You're told at 50%, 75% and 100%."}</p>
            </Card>
          </div>
          <Link href="/admin/limits/safety" className="flex min-w-0 items-center gap-4 rounded-[22px] border border-border bg-card p-5" data-testid="limits-safety">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-foreground/10">
              <Settings className="h-5 w-5" aria-hidden />
            </span>
            <span className="min-w-0 flex-1">
              <strong className="orbit-display block text-base font-bold">Safety limits</strong>
              <span className="block text-sm text-muted-foreground">File sizes, how long a job may run, how many at once. Set to common values. Most people never open this.</span>
            </span>
            <ChevronRight className="h-5 w-5 shrink-0 rtl:rotate-180" aria-hidden />
          </Link>

          <AiSheet open={open === 'aiReplies'} onClose={() => setOpen(null)} onSaved={saved} ai={(edited ?? data).each.aiReplies} note={<RanOutBox stat={data.stats.aiReplies} />} />
          <DefaultSheet
            category={open === 'computers' ? 'computers' : open === 'instant' ? 'instant_apps' : null}
            view={open === 'computers' ? (edited ?? data).each.computers : open === 'instant' ? (edited ?? data).each.instant : null}
            onClose={() => setOpen(null)}
            onSaved={saved}
            note={open === 'computers' ? <RanOutBox stat={data.stats.computers} /> : undefined}
          />
          <TypedSheet key={open ?? 'each'} row={open === 'files' || open === 'appUses' ? (typed ?? null) : null} onClose={() => setOpen(null)} onSaved={saved} />
          <TypedSheet
            key={`shared-${sharedOpen ?? ''}`}
            row={sharedTyped ?? null}
            onClose={() => setSharedOpen(null)}
            onSaved={saved}
          />
        </>
      )}
    </div>
  );
}
