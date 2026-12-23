'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { PickCard, Radio } from '@/components/ui/choice';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useToast } from '@/components/ui/toast';
import { COMPANIES, companyOf, type CompanyId, type ModelInfo } from '@/lib/decisions/companies';
import type { KeyTest } from '@/lib/decisions/connections';
import { FormSheet } from '../../components/form-sheet';
import { callDecisions, companyName, day, problemLine } from './shared';
import { useDecisionWords } from './words';

const endpoint = '/api/admin/decisions/connections';

/** Add a decision model: the company, what it does with the words (shown before anything is added), the key, the model, a test, Add. */
export function AddSheet({ open, onClose, onAdded, termsChecked }: { open: boolean; onClose: () => void; onAdded: () => void; termsChecked: string }) {
  const { w, dir, lang, locale } = useDecisionWords();
  const { addToast } = useToast();
  const [company, setCompany] = useState<CompanyId | null>(null);
  const [key, setKey] = useState('');
  const [address, setAddress] = useState('');
  const [us, setUs] = useState(false);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [model, setModel] = useState('');
  const [result, setResult] = useState<KeyTest | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // An answer for a form that has since changed is not this form's answer
  const version = useRef(0);
  const changed = () => {
    version.current += 1;
    setResult(null);
    setFailure(null);
  };

  useEffect(() => {
    if (!open) return;
    version.current += 1;
    setCompany(null);
    setKey('');
    setAddress('');
    setUs(false);
    setModel('');
    setModels([]);
    setResult(null);
    setFailure(null);
    setBusy(false);
  }, [open]);

  const info = company ? companyOf(company) : null;
  // TypeSafe lists what a key may use; the others can be listed without one
  const listKey = info?.list === 'typesafe' && key.trim().length >= 8 ? key.trim() : undefined;
  useEffect(() => {
    if (!open || !company || company === 'own') return;
    let current = true;
    const timer = setTimeout(() => {
      void callDecisions<{ models: ModelInfo[] }>(endpoint, { action: 'models', company, ...(listKey && { key: listKey }) }).then((answer) => {
        if (!current) return;
        if (!answer.ok) {
          setFailure(problemLine(w, answer));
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
  }, [open, company, listKey, w]);

  const body = company && {
    company,
    key: key.trim(),
    model: model.trim(),
    ...(company === 'own' && { address: address.trim() }),
    ...(info?.usUrl && { us }),
  };
  const ready = !!body && body.key.length >= 8 && !!body.model && (company !== 'own' || address.trim().startsWith('https://'));

  async function send(action: 'test' | 'add') {
    if (!body) return;
    const at = version.current;
    setBusy(true);
    setFailure(null);
    const answer = await callDecisions<KeyTest>(endpoint, { action, ...body, ...(action === 'add' && { proof: result?.proof }) });
    if (at !== version.current) {
      setBusy(false);
      return;
    }
    setBusy(false);
    if (!answer.ok) {
      setResult(null);
      setFailure(answer.code === 'bad_address' || answer.code === 'unknown_model' ? w.noAnswer : problemLine(w, answer));
      return;
    }
    if (action === 'test') {
      setResult(answer.data);
      return;
    }
    addToast({ description: w.added, variant: 'success', duration: 2500 });
    onAdded();
    onClose();
  }

  return (
    <FormSheet open={open} onOpenChange={(next) => !next && !busy && onClose()} title={<span dir={dir} lang={lang}>{w.add}</span>} description={<span dir={dir} lang={lang} className="block text-start">{w.addIntro}</span>} className="overflow-y-auto">
      <div dir={dir} lang={lang} className="grid min-w-0 gap-4">
        <div role="radiogroup" aria-label={w.addIntro} className="grid gap-2">
          {COMPANIES.map((item) => (
            <PickCard
              key={item.id}
              role="radio"
              className="text-start"
              picked={company === item.id}
              onClick={() => {
                if (company === item.id) return;
                changed();
                setCompany(item.id);
                setModels([]);
                setModel('');
                setKey('');
                setUs(false);
              }}
              indicator={<Radio checked={company === item.id} />}
              title={<bdi>{companyName(w, item.id)}</bdi>}
              description={item.id === 'own' ? w.ownOffers : item.id === 'openrouter' ? w.openrouterOffers : <bdi>{item.offers}</bdi>}
            />
          ))}
        </div>

        {info && company && (
          <>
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
                  <span>{w.checked(day(termsChecked, locale))}</span>
                  {info.links.map((link) => (
                    <a key={link.url} href={link.url} target="_blank" rel="noreferrer noopener" className="underline underline-offset-2">{w.links[link.key]}</a>
                  ))}
                </p>
              )}
              {(company === 'deepseek' || company === 'openrouter') && <p className="text-xs text-muted-foreground">{w.checkAgain}</p>}
            </section>

            {company === 'own' && (
              <label className="grid gap-1.5 text-sm font-medium">
                {w.address}
                <Input className="h-11" dir="ltr" type="url" inputMode="url" placeholder="https://" value={address} onChange={(event) => { changed(); setAddress(event.target.value); }} />
              </label>
            )}
            {info.usUrl && (
              <label className="flex min-h-11 items-center gap-2.5 text-sm">
                <Checkbox checked={us} onCheckedChange={(next) => { changed(); setUs(next === true); }} />
                {w.usOnly}
              </label>
            )}
            <label className="grid gap-1.5 text-sm font-medium">
              {w.key}
              <Input className="h-11" dir="ltr" type="password" autoComplete="off" value={key} onChange={(event) => { changed(); setKey(event.target.value); }} />
            </label>
            {company === 'own' ? (
              <label className="grid gap-1.5 text-sm font-medium">
                {w.modelName}
                <Input className="h-11" dir="ltr" autoComplete="off" value={model} onChange={(event) => { changed(); setModel(event.target.value); }} />
              </label>
            ) : (
              <div className="grid gap-1.5">
                <span id="decision-model-label" className="text-sm font-medium">{w.model}</span>
                <Select value={model} onValueChange={(next) => { changed(); setModel(next); }} disabled={!models.length} dir={dir}>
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
            )}
            <p className="text-xs text-muted-foreground">{w.testNote}</p>
          </>
        )}

        <div aria-live="polite">
          {result && (
            <p className={'flex items-center gap-2 text-sm font-medium ' + (result.works ? '' : 'text-destructive')}>
              {result.works && <Check size={16} aria-hidden="true" />}
              {result.works ? w.works : result.problem === 'wrong_answer' ? w.wrong(result.right) : w.noAnswer}
            </p>
          )}
          {failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}
        </div>

        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" className="h-11 px-5" disabled={busy} onClick={onClose}>{w.cancel}</Button>
          {!result?.works && (
            <Button variant="outline" className="h-11 px-5" disabled={!ready || busy} onClick={() => void send('test')}>
              {busy && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}
              {w.test}
            </Button>
          )}
          <Button className="h-11 px-5" disabled={!result?.works || !ready || busy} onClick={() => void send('add')}>{w.addIt}</Button>
        </div>
      </div>
    </FormSheet>
  );
}
