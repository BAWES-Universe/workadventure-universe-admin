'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { COMPANIES, OPENROUTER_VENDORS, companyOf, vendorOfModel, type CompanyId, type ModelInfo } from '@/lib/decisions/companies';
import type { DecisionScreen } from '@/lib/decisions/screen';
import type { Added } from '@/lib/decisions/setup';
import { FormSheet } from '../../components/form-sheet';
import { Ready } from './ready';
import { Spinner, callDecisions, companyName, day, problemLine } from './shared';
import { useDecisionWords } from './words';

/** What a company does with the words: shown before anything is added. */
function Terms({ company, checked }: { company: CompanyId; checked: string }) {
  const { w, locale } = useDecisionWords();
  const info = companyOf(company)!;
  return (
    <section className="grid gap-2 rounded-2xl border border-border bg-foreground/[.03] p-3.5 text-sm" data-testid="company-terms">
      <h3 className="text-xs font-semibold uppercase text-muted-foreground">{w.termsTitle(companyName(w, company))}</h3>
      <dl className="grid gap-1.5">
        {(['trains', 'keeps', 'where'] as const).map((name) => (
          <div key={name} className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-2">
            <dt className="text-muted-foreground">{w[name]}</dt>
            <dd>{w.terms[company][name]}</dd>
          </div>
        ))}
      </dl>
      {info.links.length > 0 && (
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>{w.checked(day(checked, locale))}</span>
          {info.links.map((link) => (
            <a key={link.url} href={link.url} target="_blank" rel="noreferrer noopener" className="underline underline-offset-2">{w.links[link.key]}</a>
          ))}
        </p>
      )}
      {(company === 'deepseek' || company === 'openrouter') && <p className="text-xs text-muted-foreground">{w.checkAgain}</p>}
    </section>
  );
}

function ModelPick({ models, model, onPick }: { models: ModelInfo[]; model: string; onPick: (id: string) => void }) {
  const { w, dir } = useDecisionWords();
  return (
    <div className="grid gap-1.5">
      <span id="decision-model-label" className="text-sm font-medium">{w.model}</span>
      <Select value={model} onValueChange={onPick} disabled={!models.length} dir={dir}>
        <SelectTrigger aria-labelledby="decision-model-label" className="h-11 rounded-xl px-3 text-[15px]">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {models.map((item) => (
            <SelectItem key={item.id} value={item.id}><bdi>{item.name}</bdi></SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** Add a decision model: the company and what it does with the words, the key, the most the test may cost, then Add and test. */
export function AddSheet({ open, onClose, onChanged, screen }: { open: boolean; onClose: () => void; onChanged: () => void; screen: DecisionScreen }) {
  const { w, dir, lang, locale } = useDecisionWords();
  const [company, setCompany] = useState<CompanyId | ''>('');
  const [key, setKey] = useState('');
  const [address, setAddress] = useState('');
  const [us, setUs] = useState(false);
  const [price, setPrice] = useState('');
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [model, setModel] = useState('');
  const [amount, setAmount] = useState('');
  const [added, setAdded] = useState<Extract<Added, { added: true }> | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const clear = () => {
    setCompany('');
    setKey('');
    setAddress('');
    setUs(false);
    setPrice('');
    setModel('');
    setModels([]);
    setAmount('');
    setAdded(null);
    setFailure(null);
  };
  const info = company ? companyOf(company) : null;
  // TypeSafe lists what a key may use; the others can be listed without one
  const listKey = info?.list === 'typesafe' && key.trim().length >= 8 ? key.trim() : undefined;
  useEffect(() => {
    if (!open || !company || company === 'own') return;
    let current = true;
    const timer = setTimeout(() => {
      void callDecisions<{ models: ModelInfo[] }>('/api/admin/decisions/connections', { action: 'models', company, ...(listKey && { key: listKey }) }).then((answer) => {
        if (!current) return;
        if (!answer.ok) {
          setFailure(problemLine(w, answer, locale));
          return;
        }
        setModels(answer.data.models);
        setModel((chosen) => (answer.data.models.some((item) => item.id === chosen) ? chosen : answer.data.models[0]?.id ?? ''));
      });
    }, listKey ? 600 : 0);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [open, company, listKey, w, locale]);

  const typed = /^\d+(\.\d{1,6})?$/.test(amount.trim()) && Number(amount) > 0;
  const priced = /^\d+(\.\d{1,6})?$/.test(price.trim());
  const ready = !!company && key.trim().length >= 8 && !!model.trim() && typed && (company !== 'own' || (address.trim().startsWith('https://') && priced));
  // OpenRouter passes the words on: the maker of the chosen model sees them too
  const vendor = company === 'openrouter' && model ? OPENROUTER_VENDORS[vendorOfModel(model)] : undefined;

  async function addAndTest() {
    setBusy(true);
    setFailure(null);
    const answer = await callDecisions<Added>('/api/admin/decisions', {
      action: 'add', company, key: key.trim(), model: model.trim(), spendingLimit: amount.trim(), termsSeen: screen.termsChecked,
      ...(company === 'own' && { address: address.trim(), price: price.trim() }),
      ...(info?.usUrl && { us }),
    });
    setBusy(false);
    onChanged();
    if (!answer.ok) {
      // A connection cut on the way says nothing about the test, which may still be spending: say so before it is run twice
      if (answer.status === 0 || answer.status >= 500) setFailure(w.cutOff);
      else if (answer.code === 'terms_changed') setFailure(w.termsChanged);
      else setFailure(answer.code === 'bad_address' || answer.code === 'unknown_model' ? w.noAnswer : problemLine(w, answer, locale));
      return;
    }
    if (!answer.data.added) {
      setFailure(answer.data.test.problem === 'wrong_answer' ? w.wrong(answer.data.test.right) : w.noAnswer);
      return;
    }
    setKey('');
    setAdded(answer.data);
  }

  const name = models.find((item) => item.id === model)?.name ?? model;
  const title = !added ? w.add : added.tests.some((test) => test.passed) ? w.ready(name) : w.added(name);
  return (
    <FormSheet open={open} onOpenChange={(next) => !next && !busy && onClose()} title={<span dir={dir} lang={lang}>{title}</span>} className="overflow-y-auto">
      <div dir={dir} lang={lang} className="grid min-w-0 gap-4">
        {added ? (
          <Ready tests={added.tests} month={screen.month} onChanged={onChanged} onAddAnother={clear} onDone={onClose} />
        ) : (
          <>
            <div className="grid gap-1.5">
              <span id="decision-company-label" className="text-sm font-medium">{w.company}</span>
              <Select
                value={company}
                dir={dir}
                onValueChange={(next) => {
                  setCompany(next as CompanyId);
                  setModels([]);
                  setModel('');
                  setKey('');
                  setUs(false);
                  setFailure(null);
                }}
              >
                <SelectTrigger aria-labelledby="decision-company-label" className="h-11 rounded-xl px-3 text-[15px]">
                  <SelectValue placeholder={w.chooseCompany} />
                </SelectTrigger>
                <SelectContent>
                  {COMPANIES.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {item.id === 'own' ? w.own : <bdi>{item.offers === item.name ? item.name : `${item.name} (${item.offers})`}</bdi>}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {company && (
              <>
                <Terms company={company} checked={screen.termsChecked} />
                {vendor && <Terms company={vendor} checked={screen.termsChecked} />}
                {company === 'openrouter' && <ModelPick models={models} model={model} onPick={setModel} />}
                {company === 'own' && (
                  <>
                    <label className="grid gap-1.5 text-sm font-medium">
                      {w.address}
                      <Input className="h-11" dir="ltr" type="url" inputMode="url" placeholder="https://" value={address} onChange={(event) => setAddress(event.target.value)} />
                    </label>
                    <label className="grid gap-1.5 text-sm font-medium">
                      {w.modelName}
                      <Input className="h-11" dir="ltr" autoComplete="off" value={model} onChange={(event) => setModel(event.target.value)} />
                    </label>
                    <label className="grid gap-1.5 text-sm font-medium">
                      {w.price}
                      <Input className="h-11" dir="ltr" inputMode="decimal" placeholder={w.youType} value={price} onChange={(event) => setPrice(event.target.value)} />
                      <span className="text-xs font-normal text-muted-foreground">{w.priceHint}</span>
                    </label>
                  </>
                )}
                <label className="grid gap-1.5 text-sm font-medium">
                  {w.key}
                  <Input className="h-11" dir="ltr" type="password" autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)} />
                </label>
                <label className="grid gap-1.5 text-sm font-medium">
                  {w.testMayUp}
                  <Input className="h-11" dir="ltr" inputMode="decimal" placeholder={w.youType} value={amount} onChange={(event) => setAmount(event.target.value)} />
                  <span className="text-xs font-normal text-muted-foreground">{w.emptyNoTest}. {company === 'own' ? w.freeOwn : w.spends(companyName(w, company))}</span>
                </label>
                {company !== 'own' && company !== 'openrouter' && (
                  <details className="rounded-[14px] border border-border bg-card px-3.5 py-2.5">
                    <summary className="min-h-7 cursor-pointer text-sm font-semibold">{w.more}</summary>
                    <div className="grid gap-3 pt-3">
                      <ModelPick models={models} model={model} onPick={setModel} />
                      {info?.usUrl && (
                        <label className="flex min-h-11 items-center gap-2.5 text-sm">
                          <Checkbox checked={us} onCheckedChange={(next) => setUs(next === true)} />
                          {w.usOnly}
                        </label>
                      )}
                    </div>
                  </details>
                )}
                <p className="text-xs text-muted-foreground">{w.testNote}</p>
              </>
            )}

            <div aria-live="polite">{failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}</div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" className="h-11 px-5" disabled={busy} onClick={onClose}>{w.cancel}</Button>
              <Button className="h-11 px-5" disabled={!ready || busy} onClick={() => void addAndTest()}>
                <Spinner busy={busy} />
                {busy ? w.testing : w.addAndTest}
              </Button>
            </div>
          </>
        )}
      </div>
    </FormSheet>
  );
}
