'use client';

import { use, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import type { VoiceModel } from '@/lib/voice-providers';
import { lendModelId } from '@/lib/voice-lend-model';
import { companyHost, listedModelJobs, voiceKeyCompanyInfo } from '@/lib/voice-key-companies';
import { LoadError, LoadingRows, PageHeader, SettingSwitch, Settings } from '../../../components/ds';
import { ProviderLogo } from '../../../components/ds/provider-logo';
import { VoiceModelPicker } from '../../../components/ds/voice-model-picker';
import { FormSheet } from '../../../components/form-sheet';
import { EnabledPill } from '../../components/provider-state';
import {
  Answered,
  Caption,
  DefaultPills,
  FIELD_HINT,
  ModelRows,
  OffJobRows,
  Refused,
  bots,
  botsOn,
  callOrbit,
  companyLabel,
  doesLine,
  logoOf,
  modelName,
  offJobs,
  startingModel,
  type ServerVoiceProvider,
  type VoiceJob,
} from '../voice-shared';

/** A fact with one button: what it is now and what changes it (the address, the name). */
function ValueRow({ children, action }: { children: ReactNode; action: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl bg-foreground/[.04] py-1 pl-3 pr-1">
      <span className="min-w-0 flex-1 text-[15px] [overflow-wrap:anywhere]">{children}</span>
      {action}
    </div>
  );
}

/** A value being changed in place: one field with Save and Cancel, and what went wrong. */
function EditField({
  label,
  initial,
  type = 'text',
  placeholder,
  hint,
  save,
  onCancel,
  go = 'Save',
}: {
  label: string;
  initial: string;
  type?: string;
  placeholder?: string;
  hint?: ReactNode;
  save: (value: string) => Promise<string | null>;
  onCancel: () => void;
  go?: string;
}) {
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <form
      className="grid gap-2"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        setProblem(null);
        const refused = await save(value.trim());
        setBusy(false);
        if (refused) setProblem(refused);
      }}
    >
      <Input aria-label={label} type={type} autoComplete="off" spellCheck={false} placeholder={placeholder} value={value} onChange={(event) => setValue(event.target.value)} className="h-11 rounded-xl" />
      {hint && <p className={FIELD_HINT}>{hint}</p>}
      {problem && <Refused>{problem}</Refused>}
      <div className="flex gap-2">
        <Button type="submit" variant="outline" className="h-11 px-5" disabled={busy}>
          {busy ? 'Saving…' : go}
        </Button>
        <Button type="button" variant="outline" className="h-11 px-5" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** A model the company lists for the key, with its short line about it (never saved). */
type Listed = VoiceModel & { note?: string };

/** The most models the server keeps on one provider (lib/voice-providers.ts). */
const MAX_PROVIDER_MODELS = 200;

const verbFor = (provider: ServerVoiceProvider) => (provider.recognition && provider.speech ? 'listen and speak' : provider.recognition ? 'listen' : 'speak');

/** A voice provider's own page (#792): on or off, who uses it, its key, models, address, name and delete. */
export default function VoiceProviderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  const replacePage = useReplacePage();
  const { addToast } = useToast();
  const [provider, setProvider] = useState<ServerVoiceProvider | null>(null);
  const [all, setAll] = useState<ServerVoiceProvider[]>([]);
  const [failed, setFailed] = useState(false);
  const [checked, setChecked] = useState<{ ok: true } | { ok: false; message: string } | { ok: 'note'; message: string } | null>(null);
  const [checking, setChecking] = useState(false);
  /** Which Check key is the latest, so an answer that comes after a key was replaced is dropped. */
  const checkRun = useRef(0);
  /** The provider as last read, to see what changed when it is read again. */
  const seen = useRef<ServerVoiceProvider | null>(null);
  /** Set while a key replaced on this page is saved: the reload that follows is not a change from elsewhere. */
  const keyReplacedHere = useRef(false);
  // The models the company listed for the saved key when it was last checked, to tick (null: not checked, no list, or unreadable)
  const [listed, setListed] = useState<Listed[] | null>(null);
  const [editing, setEditing] = useState<'key' | 'address' | 'name' | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [turningOff, setTurningOff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const [round, setRound] = useState(0);
  const reload = useCallback(() => setRound((value) => value + 1), []);
  useEffect(() => {
    let current = true;
    // The list says how many bots use each provider, which one provider's own route doesn't
    void callOrbit<{ providers: ServerVoiceProvider[] }>('GET', '/api/admin/voice-providers').then((answer) => {
      if (!current) return;
      if (!answer.ok) {
        if (answer.status === 401 || answer.status === 403) return replacePage('/admin');
        return setFailed(true);
      }
      const found = answer.data.providers.find((entry) => entry.id === id);
      if (!found) return replacePage('/admin/ai-providers');
      // A key, address or region changed since the list was read (here or elsewhere): the list and the check were for the old one,
      // and a Check key still out is about it too. A change of name or models keeps the list
      const before = seen.current;
      seen.current = found;
      // The first read after a key was replaced here is the one that follows that save, whether or not the key looks different (a new
      // key can end in the same four characters): the flag is used up by it, so a later change from elsewhere is never taken as ours
      const ownKey = keyReplacedHere.current;
      keyReplacedHere.current = false;
      if (before) {
        const keyChanged = before.hasKey !== found.hasKey || before.apiKeyLast4 !== found.apiKeyLast4;
        const moved = before.endpoint !== found.endpoint || before.adapter !== found.adapter || before.region !== found.region;
        // A key replaced on this page has already cleared the list and said the key is known: that is not undone
        if (moved || (keyChanged && !ownKey)) {
          checkRun.current++;
          setChecking(false);
          setChecked(null);
          setListed(null);
        }
      }
      setAll(answer.data.providers);
      setProvider(found);
      setFailed(false);
    });
    return () => {
      current = false;
    };
  }, [id, round, replacePage]);

  async function change(body: Record<string, unknown>): Promise<string | null> {
    const answer = await callOrbit('PATCH', `/api/admin/voice-providers/${encodeURIComponent(id)}`, body);
    if (!answer.ok) return answer.error;
    // What was saved is kept on the page now, so a second quick edit builds on it and not on the list from before the first
    const saved: Partial<ServerVoiceProvider> = {};
    if (Array.isArray(body.models)) saved.models = body.models as VoiceModel[];
    if (typeof body.enabled === 'boolean') saved.enabled = body.enabled;
    if (typeof body.name === 'string') saved.name = body.name;
    if ('endpoint' in body) {
      saved.endpoint = (body.endpoint as string | null) ?? null;
      // The list read, and the check, were for the old address: they don't carry over, and a Check key still out is about it too
      checkRun.current++;
      setChecking(false);
      setChecked(null);
      setListed(null);
    }
    setProvider((current) => (current ? { ...current, ...saved } : current));
    setAll((list) => list.map((entry) => (entry.id === id ? { ...entry, ...saved } : entry)));
    reload();
    return null;
  }

  if (failed) {
    return (
      <div className="grid min-w-0 max-w-[720px] gap-6">
        <PageHeader kind="provider" title="Voice provider" />
        <LoadError label="the voice provider" retry={reload} />
      </div>
    );
  }
  if (!provider) {
    return (
      <div className="grid min-w-0 max-w-[720px] gap-6">
        <PageHeader kind="provider" title="Voice provider" />
        <LoadingRows label="the voice provider" rows={3} />
      </div>
    );
  }

  const isDefault = provider.defaultRecognition || provider.defaultSpeech;
  const company = companyLabel(provider.adapter);
  const own = companyHost(provider.adapter, provider.recognition ? 'recognition' : 'speech');
  // What turning it off does to its bots, as the Disable sheet on the list says (#840)
  const offLines = offJobs(provider, all);
  const jobs: VoiceJob[] = [...(provider.recognition ? (['recognition'] as const) : []), ...(provider.speech ? (['speech'] as const) : [])];

  const used = [
    provider.defaultRecognition && `Universe AI’s default for listening: Bricks that turn voice on start with ${modelName(startingModel(provider, 'recognition') ?? { id: 'no model', kind: 'recognition' })}. ${bots(provider.bots.recognition)} listen with it.`,
    provider.defaultSpeech &&
      `Universe AI’s default for speaking: Bricks that turn voice on start with ${provider.defaultVoiceName ?? 'the first voice it lists'} on ${modelName(startingModel(provider, 'speech') ?? { id: 'no model', kind: 'speech' })}. ${bots(provider.bots.speech)} speak with it.`,
  ].filter(Boolean) as string[];

  /** A model list change: the default for a job always keeps a model to start from. */
  async function changeModels(models: VoiceModel[]): Promise<boolean> {
    setProblem(null);
    for (const [job, isDefaultFor, word] of [
      ['recognition', provider!.defaultRecognition, 'listening'],
      ['speech', provider!.defaultSpeech, 'speaking'],
    ] as const) {
      if (isDefaultFor && !models.some((model) => model.kind === job)) {
        setProblem(`It’s the default for ${word}, so it keeps a ${word} model. Add another before taking this one off.`);
        return false;
      }
    }
    setBusy(true);
    // The ones this page showed and no longer has are taken off and stay off; one the company's list added meanwhile is kept
    const takenOff = provider!.models.map(lendModelId).filter((id) => !models.some((model) => lendModelId(model) === id));
    const refused = await change({ models, takenOff });
    setBusy(false);
    if (refused) setProblem(refused);
    return !refused;
  }

  async function setEnabled(next: boolean) {
    setBusy(true);
    setProblem(null);
    const refused = await change({ enabled: next });
    setBusy(false);
    setTurningOff(false);
    if (refused) setProblem(refused);
  }

  /** Said instead of a check: the company's own address can't vouch for a key made for another one. */
  const ownAddressNote = `This provider uses its own address, so ${company} can’t check its key.`;

  async function check() {
    if (provider!.endpoint) {
      setChecked({ ok: 'note', message: ownAddressNote });
      return;
    }
    const run = ++checkRun.current;
    setChecking(true);
    setChecked(null);
    const answer = await callOrbit('POST', `/api/admin/voice-providers/${encodeURIComponent(id)}/check`);
    // A key replaced while this was out has moved on: this answer is about the old key and says nothing about the new one
    if (run !== checkRun.current) return;
    setChecking(false);
    setChecked(answer.ok ? { ok: true } : { ok: false, message: answer.error });
    const found = answer.ok ? (answer.data as { models?: unknown } | null)?.models : null;
    setListed(Array.isArray(found) && found.length > 0 ? (found as Listed[]) : null);
  }

  /** On the company's list for this key: ticked there, not typed. */
  const onList = (model: VoiceModel) => listed?.some((entry) => lendModelId(entry) === lendModelId(model)) ?? false;

  /** The ticks on the company's list, saved: models kept in their order, typed ones kept, newly ticked ones last. */
  function tick(ids: string[]) {
    const kept = provider!.models.filter((model) => !onList(model) || ids.includes(lendModelId(model)));
    const added = (listed ?? []).filter((entry) => ids.includes(lendModelId(entry)) && !kept.some((model) => lendModelId(model) === lendModelId(entry)));
    // What is saved is the model only: the line about it is the company's, read again whenever the list is
    const next = [...kept, ...added.map(({ id: modelId, label, kind }) => ({ id: modelId, ...(label ? { label } : {}), kind }))];
    // The server keeps at most 200 models per provider: say so here instead of sending a list it turns down
    if (next.length > MAX_PROVIDER_MODELS && next.length > provider!.models.length) {
      setProblem('A provider can list up to 200 models. Take one off first.');
      return;
    }
    void changeModels(next);
  }

  async function replaceKey(key: string): Promise<string | null> {
    if (key === '') return 'Paste the new key first.';
    // A key is asked about before it replaces the saved one, so a typo never takes a working key away. The check goes to the
    // company's own address only, so a provider with its own address would have a key made for that address turned away: it is
    // not asked there.
    const ownAddress = Boolean(provider!.endpoint);
    if (!ownAddress) {
      // A company whose keys are made per region (AWS, Azure AI Speech) is asked in the provider's saved region, as Check key does
      const region = provider!.region;
      const asked = await callOrbit('POST', '/api/admin/voice-providers/check', { adapter: provider!.adapter, apiKey: key, ...(region ? { region } : {}) });
      if (!asked.ok) return asked.error;
    }
    keyReplacedHere.current = true;
    const refused = await change({ apiKey: key });
    if (refused) {
      keyReplacedHere.current = false;
      return refused;
    }
    // A Check key still out was asked about the old key: let it end without touching the page
    checkRun.current++;
    setChecking(false);
    setEditing(null);
    setChecked(ownAddress ? null : { ok: true });
    // The list read for the old key may not be this one's
    setListed(null);
    addToast({ description: 'Key replaced', variant: 'success', duration: 2500 });
    return null;
  }

  async function remove() {
    setBusy(true);
    setProblem(null);
    const answer = await callOrbit('DELETE', `/api/admin/voice-providers/${encodeURIComponent(id)}`);
    if (!answer.ok) {
      setProblem(answer.error);
      setBusy(false);
      return;
    }
    addToast({ description: `${provider!.name} removed`, variant: 'success', duration: 2500 });
    router.push('/admin/ai-providers');
  }

  return (
    <div className="grid min-w-0 max-w-[720px] gap-6" data-testid="voice-provider">
      <PageHeader
        icon={<ProviderLogo info={logoOf(provider.adapter)} size={30} slot={34} />}
        title={provider.name}
        context={
          <span className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            {doesLine(provider)}
            <EnabledPill enabled={provider.enabled} />
            <DefaultPills provider={provider} />
          </span>
        }
      />
      {!isDefault && (
        <Settings label="On or off">
          <SettingSwitch
            id="enabled"
            label="On"
            hint="Bricks and people’s own keys can use it. Off, its Bricks borrow Universe AI’s current default until it’s on again."
            checked={provider.enabled}
            disabled={busy}
            // A provider that bots use says what happens to them first, as on the list
            onChange={(next) => (next || offLines.length === 0 ? void setEnabled(next) : setTurningOff(true))}
          />
        </Settings>
      )}
      <section className="grid gap-2">
        <Caption>Used by</Caption>
        {used.map((line) => (
          <p key={line} className="text-[15px]">
            {line}
          </p>
        ))}
        {isDefault ? (
          <p className="text-[15px]">It stays on while it’s the default.</p>
        ) : (
          <p className="text-[15px]">{botsOn(provider) > 0 ? `${bots(botsOn(provider))} ${verbFor(provider)} with it because their maker picked it.` : 'No Bricks use it yet.'}</p>
        )}
      </section>
      <section className="grid gap-2">
        <Caption>Key</Caption>
        {editing === 'key' ? (
          <EditField label="New key" initial="" type="password" placeholder="Paste the new key" hint={provider.endpoint ? `Replaces the saved one. ${company} can’t check a key for this provider’s own address. Stored encrypted.` : `Asks ${company} if it knows the key first, then replaces the saved one. Stored encrypted.`} save={replaceKey} onCancel={() => setEditing(null)} go={provider.endpoint ? 'Replace' : 'Check and replace'} />
        ) : (
          <div className="flex flex-wrap items-center gap-2 rounded-xl bg-foreground/[.04] py-1 pl-3 pr-1">
            <span className="min-w-0 flex-1 text-[15px]">{provider.hasKey ? `••••${provider.apiKeyLast4 ?? ''}` : 'No key yet'}</span>
            {provider.hasKey && (
              <Button variant="outline" className="h-11 shrink-0 px-4" disabled={checking} onClick={() => void check()}>
                <ShieldCheck aria-hidden="true" />
                {checking ? 'Checking…' : 'Check key'}
              </Button>
            )}
            <Button variant="outline" className="h-11 shrink-0 px-4" onClick={() => setEditing('key')}>
              <RefreshCw aria-hidden="true" />
              {provider.hasKey ? 'Replace' : 'Add a key'}
            </Button>
          </div>
        )}
        {checked?.ok === true && (
          <Answered>
            {company} knows this key{listed ? ` and lists ${listed.length} ${listed.length === 1 ? 'model' : 'models'} for it` : ''}. Checked just now, nothing paid.
          </Answered>
        )}
        {checked?.ok === false && <Refused>{checked.message}</Refused>}
        {checked?.ok === 'note' && <p className="text-[13px] text-muted-foreground">{checked.message}</p>}
      </section>
      <section className="grid gap-2">
        <Caption>Models</Caption>
        <p className="-mt-1 text-[13px] text-muted-foreground">
          {listedModelJobs(provider).length > 0 && provider.hasKey ? `${company} lists these for this key, and new ones show up by themselves. A model you take off stays off. ` : ''}
          Bricks on Universe AI, and people’s own {company} keys, can use only these.
        </p>
        {listed ? (
          <>
            <p className={FIELD_HINT}>{company} lists these for this key, each with what {company} says about it. Tick one to let bots pick it, untick one to take it off.</p>
            <VoiceModelPicker
              models={[...provider.models.filter(onList).map((model) => listed.find((entry) => lendModelId(entry) === lendModelId(model))!), ...listed.filter((entry) => !provider.models.some((model) => lendModelId(model) === lendModelId(entry)))]}
              mode="many"
              detailed
              label={`${company} models`}
              picked={provider.models.filter(onList).map(lendModelId)}
              onChange={busy ? undefined : tick}
            />
          </>
        ) : (
          provider.hasKey && !provider.endpoint && jobs.some((job) => voiceKeyCompanyInfo(provider.adapter)?.jobs[job]?.modelList) && (
            <p className={FIELD_HINT}>Check the key to tick models from {company}’s own list for it.</p>
          )
        )}
        {/* One ModelRows in both views, so what is typed in its form survives the company's list arriving (Check key) or going (key
            replaced). With the list, the models the company doesn't list for this key (typed, or for a job it has no list for) stay as rows */}
        <ModelRows
          models={listed ? provider.models.filter((model) => !onList(model)) : provider.models}
          alsoListed={listed ? provider.models.filter(onList) : undefined}
          jobs={jobs}
          onChange={
            listed
              ? (next) => changeModels([...provider.models.filter((model) => onList(model) || next.includes(model)), ...next.filter((model) => !provider.models.includes(model))])
              : changeModels
          }
          disabled={busy}
        />
      </section>
      <section className="grid gap-2">
        <Caption>Address</Caption>
        {editing === 'address' ? (
          <EditField
            label="Address"
            type="url"
            initial={provider.endpoint ?? ''}
            placeholder={`${provider.speech ? 'https' : 'wss'}://${own}`}
            hint={`Leave empty to use ${company}’s own. Must start with ${provider.speech ? 'https://' : 'https:// or wss://'}.`}
            save={async (value) => {
              const refused = await change({ endpoint: value === '' ? null : value });
              if (!refused) setEditing(null);
              return refused;
            }}
            onCancel={() => setEditing(null)}
          />
        ) : (
          <ValueRow
            action={
              <Button variant="outline" className="h-11 shrink-0 px-4" onClick={() => setEditing('address')}>
                Change
              </Button>
            }
          >
            {provider.endpoint ? provider.endpoint : <>{own} <span className="text-muted-foreground">({company}’s own)</span></>}
          </ValueRow>
        )}
      </section>
      <section className="grid gap-2">
        <Caption>Name</Caption>
        {editing === 'name' ? (
          <EditField
            label="Name"
            initial={provider.name}
            save={async (value) => {
              if (value === '') return 'A provider needs a name.';
              const refused = await change({ name: value });
              if (!refused) setEditing(null);
              return refused;
            }}
            onCancel={() => setEditing(null)}
          />
        ) : (
          <ValueRow
            action={
              <Button variant="outline" className="h-11 shrink-0 px-4" onClick={() => setEditing('name')}>
                Rename
              </Button>
            }
          >
            {provider.name}
          </ValueRow>
        )}
      </section>
      {problem && !deleting && !turningOff && <Refused>{problem}</Refused>}
      <section className="grid gap-2 border-t border-foreground/10 pt-5">
        <Caption>Danger zone</Caption>
        <Button variant="outline" className="h-11 w-fit border-[#fca5a5]/60 px-5 text-[#fca5a5] hover:text-[#fca5a5]" disabled={isDefault || busy} onClick={() => setDeleting(true)}>
          <Trash2 aria-hidden="true" />
          Delete provider
        </Button>
        {isDefault ? (
          <p className="text-[13px] text-muted-foreground">
            It’s the default for {[provider.defaultRecognition && 'listening', provider.defaultSpeech && 'speaking'].filter(Boolean).join(' and ')}. Make another provider the default first.
          </p>
        ) : (
          <p className="text-[13px] text-muted-foreground">{botsOn(provider) > 0 ? `Its ${bots(botsOn(provider))} answer in text until their maker picks another voice.` : 'No Brick uses it.'}</p>
        )}
      </section>
      <FormSheet open={turningOff} onOpenChange={(open) => !open && !busy && setTurningOff(false)} title={`Disable ${provider.name}?`}>
        <OffJobRows jobs={offLines} />
        {problem && <Refused>{problem}</Refused>}
        <div className="flex justify-end gap-2">
          <Button variant="outline" className="h-11 px-5" disabled={busy} onClick={() => setTurningOff(false)}>
            Cancel
          </Button>
          <Button className="h-11 px-5" disabled={busy} onClick={() => void setEnabled(false)}>
            {busy ? 'Disabling…' : 'Disable'}
          </Button>
        </div>
      </FormSheet>
      <FormSheet open={deleting} onOpenChange={(open) => !open && !busy && setDeleting(false)} title={`Delete ${provider.name}?`}>
        <p className="text-sm text-muted-foreground">
          {botsOn(provider) > 0 ? `Its ${bots(botsOn(provider))} answer in text until their maker picks another voice. ` : ''}
          Its key is deleted with it.
        </p>
        {problem && <Refused>{problem}</Refused>}
        <div className="flex justify-end gap-2">
          <Button variant="outline" className="h-11 px-5" disabled={busy} onClick={() => setDeleting(false)}>
            Cancel
          </Button>
          <Button className="h-11 px-5" disabled={busy} onClick={() => void remove()}>
            {busy ? 'Deleting…' : 'Delete'}
          </Button>
        </div>
      </FormSheet>
    </div>
  );
}
