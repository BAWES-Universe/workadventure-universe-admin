import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { parseLimit } from '@/lib/decisions/spending-limit';
import type { ProviderChoice, RevisionView, SaveBody, SlotView } from '@/lib/decisions/config';
import type { FallbackConfig, Protocol } from '@/lib/decisions/types';
import type { Words } from './words';

export type Action =
  | ({ action: 'save' } & SaveBody)
  | { action: 'validate'; revisionId: string; spendingLimit: string }
  | { action: 'promote'; revisionId: string; evidence: string }
  | { action: 'rollback'; revisionId: string }
  | { action: 'limits'; budget: string | null; paidRejectRetries: number | null };

type Controls = {
  w: Words;
  send: (action: Action) => void;
};

const select =
  'w-full min-w-0 h-11 rounded-md border border-input bg-background px-2.5 text-base md:text-sm focus-visible:outline-2 focus-visible:outline-ring';
const field = 'grid min-w-0 gap-1.5 text-sm';

export const protocolName = (w: Words, protocol: Protocol) => (protocol === 'decision' ? w.native : w.chat);

function Picker({
  w,
  providers,
  optional,
  onPick,
}: {
  w: Words;
  providers: ProviderChoice[];
  optional?: boolean;
  onPick: (choice: FallbackConfig | null, incomplete: boolean) => void;
}) {
  const [id, setId] = useState('');
  const routes = providers.find((p) => p.id === id)?.routes ?? [];
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <label className={field}>
        {optional ? w.fallback : w.provider}
        <select
          className={select}
          value={id}
          onChange={(event) => {
            setId(event.target.value);
            onPick(null, !!event.target.value);
          }}
        >
          <option value="">{optional ? w.noFallback : w.choose}</option>
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {id && (
        <label className={field}>
          {w.route}
          <select
            key={id}
            className={select}
            defaultValue=""
            onChange={(event) => {
              const route = routes.find((item) => JSON.stringify([item.model, item.protocol]) === event.target.value);
              onPick(route ? { providerId: id, model: route.model, protocol: route.protocol } : null, !route);
            }}
          >
            <option value="">{w.chooseModel}</option>
            {routes.map(({ model, protocol }) => {
              const value = JSON.stringify([model, protocol]);
              return (
                <option key={value} value={value}>
                  {model} · {protocolName(w, protocol)}
                </option>
              );
            })}
          </select>
        </label>
      )}
    </div>
  );
}

export function AddSetting({ w, providers, send, cancel }: Controls & { providers: ProviderChoice[]; cancel: () => void }) {
  const [primary, setPrimary] = useState<FallbackConfig | null>(null);
  const [fallback, setFallback] = useState<FallbackConfig | null>(null);
  const [incomplete, setIncomplete] = useState(false);
  const [policy, setPolicy] = useState('');
  // Match SAVE_BODY. No policy text or instructions.
  const valid = /^[a-zA-Z0-9_.-]{1,40}$/.test(policy);
  return (
    <div className="grid gap-3 border-t bg-muted/30 p-4">
      <h3 className="font-semibold">{w.newSetting}</h3>
      {providers.length ? (
        <>
          <Picker w={w} providers={providers} onPick={setPrimary} />
          <Picker
            w={w}
            providers={providers}
            optional
            onPick={(choice, pending) => {
              setFallback(choice);
              setIncomplete(pending);
            }}
          />
          <label className={field}>
            {w.policy}
            <Input
              autoComplete="off"
              dir="ltr"
              maxLength={40}
              value={policy}
              aria-invalid={!!policy && !valid}
              onChange={(event) => setPolicy(event.target.value)}
            />
          </label>
          {policy && !valid && <span className="text-muted-foreground">{w.policyHelp}</span>}
        </>
      ) : (
        <p>{w.noProviders}</p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          disabled={!primary || !valid || incomplete}
          onClick={() => {
            if (primary && valid && !incomplete) send({ action: 'save', ...primary, fallback, policyVersion: policy });
          }}
        >
          {w.save}
        </Button>
        <Button type="button" variant="outline" onClick={cancel}>
          {w.cancel}
        </Button>
      </div>
    </div>
  );
}

export function Validate({ w, send, revision, running }: Controls & { revision: RevisionView; running: boolean }) {
  const [typed, setTyped] = useState('');
  if (running || (revision.state === 'validating' && !revision.retryValidation)) return <p role="status">{w.validating}</p>;
  if (revision.estimatedValidationMicros == null) return <p>{w.noPrice}</p>;

  // Keep the operator's decimal exact. The server parses it to micro-dollars.
  const amount = typed.replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660)).replace('٫', '.');
  const valid = parseLimit(amount) !== null;
  return (
    <div className="grid gap-3">
      {revision.retryValidation && <p>{w.stopped}</p>}
      <p className="text-sm text-muted-foreground">{w.consent}</p>
      <div className="flex flex-wrap items-end gap-2">
        <label className={field + ' grow'}>
          {w.limit}
          <Input
            dir="ltr"
            inputMode="decimal"
            autoComplete="off"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            aria-invalid={!!typed && !valid}
          />
        </label>
        <Button
          type="button"
          disabled={!valid}
          onClick={() => {
            if (!valid) return;
            setTyped('');
            send({ action: 'validate', revisionId: revision.id, spendingLimit: amount });
          }}
        >
          {w.validate}
        </Button>
      </div>
    </div>
  );
}

export function Promote({ w, send, revision }: Controls & { revision: RevisionView }) {
  const [evidence, setEvidence] = useState('');
  if (revision.state !== 'candidate' || !revision.validation?.passed) return null;
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className={field + ' grow'}>
        {w.evidence}
        <Input autoComplete="off" maxLength={500} dir="auto" value={evidence} onChange={(event) => setEvidence(event.target.value)} />
      </label>
      <Button
        type="button"
        disabled={!evidence.trim()}
        onClick={() => {
          if (evidence.trim()) send({ action: 'promote', revisionId: revision.id, evidence: evidence.trim() });
        }}
      >
        {w.promote}
      </Button>
    </div>
  );
}

export function RollBack({ w, send, target }: Controls & { target: RevisionView }) {
  const [confirm, setConfirm] = useState(false);
  if (target.state !== 'retired' || !target.validation?.passed) return null;
  if (!confirm)
    return (
      <Button type="button" variant="outline" className="justify-self-start" onClick={() => setConfirm(true)}>
        {w.rollback}
      </Button>
    );
  return (
    <div className="grid gap-2">
      <p>
        {w.restore}{' '}
        <bdi>
          #{target.number} · {target.model}
        </bdi>
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={() => setConfirm(false)}>
          {w.cancel}
        </Button>
        <Button type="button" onClick={() => send({ action: 'rollback', revisionId: target.id })}>
          {w.rollback}
        </Button>
      </div>
    </div>
  );
}

/** What real checks may spend. Both fields start empty: nothing is suggested, and an empty field means no spending and no retry. */
export function Limits({ w, send, spend, lang }: Controls & { spend: SlotView['spend']; lang: 'ar' | 'en' }) {
  const [budget, setBudget] = useState(spend.budgetMicros == null ? '' : String(spend.budgetMicros / 1_000_000));
  const [retries, setRetries] = useState(spend.paidRejectRetries == null ? '' : String(spend.paidRejectRetries));
  const digits = (value: string) => value.replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660)).replace('٫', '.').trim();
  const amount = digits(budget);
  const count = digits(retries);
  const budgetOk = amount === '' || parseLimit(amount) !== null;
  const retriesOk = count === '' || /^\d{1,9}$/.test(count);
  const money = (micros: number) => (micros / 1_000_000).toLocaleString(lang, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
  return (
    <div className="grid gap-3 border-t p-4">
      <h3 className="font-semibold">{w.limitsTitle}</h3>
      <p className="text-sm text-muted-foreground">{w.limitsHelp}</p>
      <p className="text-sm tabular-nums">
        {w.spent} <bdi>{money(spend.spentMicros)}</bdi>
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={field}>
          {w.budget}
          <Input dir="ltr" inputMode="decimal" autoComplete="off" value={budget} aria-invalid={!budgetOk} onChange={(event) => setBudget(event.target.value)} />
        </label>
        <label className={field}>
          {w.retries}
          <Input dir="ltr" inputMode="numeric" autoComplete="off" value={retries} aria-invalid={!retriesOk} onChange={(event) => setRetries(event.target.value)} />
        </label>
      </div>
      <p className="text-sm text-muted-foreground">{w.limitsEmpty}</p>
      <Button
        type="button"
        className="justify-self-start"
        disabled={!budgetOk || !retriesOk}
        onClick={() => send({ action: 'limits', budget: amount === '' ? null : amount, paidRejectRetries: count === '' ? null : Number(count) })}
      >
        {w.saveLimits}
      </Button>
    </div>
  );
}
