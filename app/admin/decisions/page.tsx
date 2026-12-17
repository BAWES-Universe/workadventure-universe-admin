'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Globe2, ImageIcon, Plus, RefreshCw } from 'lucide-react';
import { useIsSuperAdmin } from '@/app/admin/admin-bootstrap-context';
import { PageHeader } from '@/app/admin/components/ds';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { Button } from '@/components/ui/button';
import { authenticatedFetch } from '@/lib/client-auth';
import type { ProviderChoice, RevisionView, SlotView } from '@/lib/decisions/config';
import type { Modality } from '@/lib/decisions/types';
import { AddSetting, Limits, Promote, RollBack, Validate, protocolName, type Action } from './controls';
import { decisionWords, type Words } from './words';

const endpoint = '/api/admin/decisions';
const subscribe = (listener: () => void) => {
  window.addEventListener('languagechange', listener);
  return () => window.removeEventListener('languagechange', listener);
};
type Summary = { providers: ProviderChoice[]; slots: SlotView[] };
type Display = { providers: ProviderChoice[]; w: Words; lang: 'ar' | 'en' };
type Change = { slot: SlotView['slot']; body: Action };
const formats: Modality[] = ['text', 'image', 'audio', 'video'];

function Route({ revision: r, providers, w, lang }: Display & { revision: RevisionView }) {
  const provider = (id: string) => providers.find((p) => p.id === id)?.name ?? w.missing;
  const money = (micros: number | null | undefined) =>
    micros == null ? w.unknown : (micros / 1_000_000).toLocaleString(lang, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
  const usage = r.measuredUsage;
  const counts = [
    usage?.inputTokens == null ? null : usage.inputTokens.toLocaleString(lang) + ' ' + w.input,
    usage?.outputTokens == null ? null : usage.outputTokens.toLocaleString(lang) + ' ' + w.output,
    usage?.images == null ? null : usage.images.toLocaleString(lang) + ' ' + w.images,
  ]
    .filter(Boolean)
    .join(' · ');
  const coverage = formats
    .filter((f) => r.validation?.passed && r.capabilities?.[f])
    .map((f) => w[f])
    .join(' · ');
  return (
    <div className="grid min-w-0 gap-2">
      <div>
        <h4 className="text-base font-semibold">
          <bdi>{r.model}</bdi>
        </h4>
        <p className="text-muted-foreground">
          <bdi>{provider(r.providerId)}</bdi> · {protocolName(w, r.protocol)} · {w.policy} <bdi>{r.policyVersion}</bdi>
        </p>
        {r.fallback && (
          <p>
            {w.fallback} · <bdi>{provider(r.fallback.providerId)}</bdi> · <bdi>{r.fallback.model}</bdi> · {protocolName(w, r.fallback.protocol)}
          </p>
        )}
      </div>
      <dl className="grid gap-1.5 text-[13px] tabular-nums">
        <div className="flex flex-wrap justify-between gap-x-3">
          <dt className="text-muted-foreground">{w.coverage}</dt>
          <dd>{coverage || w.unknown}</dd>
        </div>
        <div className="flex flex-wrap justify-between gap-x-3">
          <dt className="text-muted-foreground">{w.estimate}</dt>
          <dd>
            <bdi>{money(r.estimatedValidationMicros)}</bdi>
          </dd>
        </div>
        <div className="flex flex-wrap justify-between gap-x-3">
          <dt className="text-muted-foreground">{w.measured}</dt>
          <dd>
            <bdi>{money(usage?.costMicros)}</bdi>
          </dd>
        </div>
        {counts && (
          <div className="flex flex-wrap justify-between gap-x-3">
            <dt className="text-muted-foreground">{w.usage}</dt>
            <dd>{counts}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

function failure(r: RevisionView, w: Words) {
  const code = r.validation?.tests?.find((test) => !test.ok)?.code;
  if (code === 'spending_limit_reached') return w.limitReached;
  if (code === 'unknown_charge' || code === 'charge_outside_ceiling') return w.charge;
  if (code === 'no_image_support' || code === 'no_text_support' || code === 'coverage_incomplete') return w.incomplete;
  if (code === 'provider_unavailable') return w.missing;
  if (code === 'route_mismatch') return w.mismatch;
  return w.failed;
}

function CheckRow({ view, display, pending, send }: { view: SlotView; display: Display; pending: Action | null; send: (action: Action) => void }) {
  const [adding, setAdding] = useState(false);
  const { w } = display;
  const discover = view.slot === 'discover-check';
  const Icon = discover ? Globe2 : ImageIcon;
  const settings = view.revisions.filter((r) => r.state === 'saved' || r.state === 'validating');
  const { live, candidate, rollbackTo } = view;
  return (
    <article aria-labelledby={view.slot} className="min-w-0 rounded-2xl border bg-card text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-col items-start justify-between gap-2 p-4 sm:flex-row sm:flex-wrap sm:items-center">
        <h2 id={view.slot} className="flex items-center gap-2 text-lg font-bold">
          <Icon size={20} aria-hidden className="text-muted-foreground" />
          {discover ? w.discover : w.picture}
        </h2>
        {!adding && (
          <Button type="button" variant="outline" onClick={() => setAdding(true)}>
            <Plus aria-hidden />
            {view.chooseProvider ? w.choose : w.newSetting}
          </Button>
        )}
      </div>
      {adding && <AddSetting w={w} providers={display.providers} send={send} cancel={() => setAdding(false)} />}
      <div className="grid border-t sm:grid-cols-2">
        <div className="grid min-w-0 content-start gap-3 p-4">
          <h3 className="flex items-center gap-2 font-semibold">
            <span aria-hidden className={live ? 'size-2 rounded-full bg-[var(--status-live)]' : 'size-2 rounded-full bg-muted-foreground'} />
            {w.live}
          </h3>
          {live ? <Route revision={live} {...display} /> : <p className="text-muted-foreground">{discover ? w.discoverWait : w.pictureWait}</p>}
          {live && rollbackTo && <RollBack key={rollbackTo.id} w={w} send={send} target={rollbackTo} />}
        </div>
        <div className="grid min-w-0 content-start gap-3 border-t p-4 sm:border-s sm:border-t-0">
          <h3 className="flex items-center gap-2 font-semibold">
            <span aria-hidden className={candidate ? 'size-2 rounded-full bg-[var(--status-waiting)]' : 'size-2 rounded-full bg-muted-foreground'} />
            {w.candidate}
          </h3>
          {candidate ? (
            <>
              <Route revision={candidate} {...display} />
              <Promote key={candidate.id} w={w} send={send} revision={candidate} />
            </>
          ) : (
            <p className="text-muted-foreground">{w.noCandidate}</p>
          )}
        </div>
      </div>
      <Limits key={view.slot + ':' + (view.events[0]?.id ?? '')} w={w} lang={display.lang} send={send} spend={view.spend} />
      {settings.map((r, index) => {
        const running = pending?.action === 'validate' && pending.revisionId === r.id;
        return (
          <details key={r.id} open={index === 0 || running} className="border-t px-4">
            <summary className="cursor-pointer py-3 font-semibold">
              {running || r.state === 'validating' ? w.validating : w.saved} ·{' '}
              <bdi>
                #{r.number} · {r.model}
              </bdi>
            </summary>
            <div className="grid min-w-0 gap-3 pb-4">
              {r.validation?.passed === false && <p role="status">{failure(r, w)}</p>}
              <Route revision={r} {...display} />
              <Validate w={w} revision={r} send={send} running={running} />
            </div>
          </details>
        );
      })}
    </article>
  );
}

export default function DecisionsPage() {
  return useIsSuperAdmin() ? <Decisions /> : null;
}

function Decisions() {
  const replace = useReplacePage();
  const ar = useSyncExternalStore(
    subscribe,
    () => navigator.language.startsWith('ar'),
    () => false,
  );
  const lang = ar ? 'ar' : 'en';
  const w = decisionWords[lang];
  const [data, setData] = useState<Summary | null>(null);
  const [busy, setBusy] = useState<Change | 'read' | null>('read');
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const writing = useRef(false);

  const run = useCallback(
    async (change?: Change) => {
      if (writing.current) return;
      writing.current = !!change;
      const token = ++request.current;
      if (change) setBusy(change);
      try {
        const response = change
          ? await authenticatedFetch(endpoint + '/' + change.slot, { method: 'POST', body: JSON.stringify(change.body) })
          : await authenticatedFetch(endpoint, { cache: 'no-store' });
        if (token !== request.current) return;
        if (response.status === 401 || response.status === 403) {
          setData(null);
          replace('/admin');
          return;
        }
        if (!response.ok) throw new Error('decisions');
        const answer = await response.json();
        if (token !== request.current) return;
        if (change) {
          if (answer.slot?.slot !== change.slot) throw new Error('decisions');
          setData((current) => current && { ...current, slots: current.slots.map((view) => (view.slot === change.slot ? answer.slot : view)) });
        } else {
          setData(answer);
        }
        setFailed(false);
      } catch {
        // A lost reply may follow a successful change. Never repeat a write on refresh.
        if (token === request.current) {
          setData(null);
          setFailed(true);
        }
      } finally {
        if (token === request.current) {
          writing.current = false;
          setBusy(null);
        }
      }
    },
    [replace],
  );

  useEffect(() => {
    const token = request;
    void run();
    return () => {
      token.current++;
      writing.current = false;
    };
  }, [run]);

  function reload() {
    setBusy('read');
    setFailed(false);
    setData(null);
    void run();
  }

  return (
    <section lang={lang} dir={ar ? 'rtl' : 'ltr'} className="ph-no-capture grid min-w-0 gap-4" aria-busy={!!busy} data-sentry-block>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <PageHeader title={w.title} />
        <Button type="button" variant="ghost" onClick={reload} disabled={!!busy}>
          <RefreshCw aria-hidden />
          {w.retry}
        </Button>
      </div>
      {failed ? (
        <p role="alert">{w.error}</p>
      ) : !data ? (
        <p role="status">{w.loading}</p>
      ) : (
        <fieldset className="grid min-w-0 gap-4" disabled={!!busy}>
          {data.slots.map((view) => (
            <CheckRow
              key={view.slot + ':' + view.events[0]?.id}
              view={view}
              display={{ w, lang, providers: data.providers }}
              pending={busy && busy !== 'read' && busy.slot === view.slot ? busy.body : null}
              send={(body) => void run({ slot: view.slot, body })}
            />
          ))}
        </fieldset>
      )}
    </section>
  );
}
