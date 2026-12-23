'use client';

/*
 * New voice provider, step 2 for a speech server the super admin runs (#792): the same form as for a person's own server in
 * AI keys (address, key if it has one, Load models, what it does, name), saved as one of the server's providers.
 */

import { useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Segmented } from '@/components/ui/choice';
import { useToast } from '@/components/ui/toast';
import { OWN_SERVER_CARD, OWN_SPEECH_ADAPTER, OWN_SPEECH_NAME, OWN_SPEECH_STEPS } from '@/lib/voice-own-constants';
import type { VoiceModel } from '@/lib/voice-providers';
import { ProviderLogo } from '../../../components/ds/provider-logo';
import { Answered, FIELD_HINT, JOBS, OWN_SERVER_DOWN, Refused, callOrbit, logoOf, modelName } from '../voice-shared';

type Loaded =
  | { status: 'none' }
  | { status: 'loading' }
  | { status: 'ready'; models: VoiceModel[]; unsure: string[]; voices: number | null }
  | { status: 'failed'; message: string };

export function OwnServerSetup({ headingRef, onChange, Part }: {
  headingRef: React.Ref<HTMLHeadingElement>;
  /** Back to the list of companies. */
  onChange: () => void;
  Part: (props: { n: number; title: string; children: ReactNode }) => ReactNode;
}) {
  const router = useRouter();
  const { addToast } = useToast();
  const [address, setAddress] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [loaded, setLoaded] = useState<Loaded>({ status: 'none' });
  // For models the server lists without saying what they do: what was picked for each
  const [marks, setMarks] = useState<Record<string, VoiceModel['kind']>>({});
  const [name, setName] = useState(OWN_SPEECH_NAME);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Only the newest load may answer: a slow one for an address or key since changed is dropped
  const latest = useRef(0);

  function changed() {
    latest.current += 1;
    setLoaded({ status: 'none' });
    setMarks({});
    setFailure(null);
  }

  async function load() {
    const mine = ++latest.current;
    setLoaded({ status: 'loading' });
    const answer = await callOrbit<{ models?: VoiceModel[]; unsure?: string[]; voices?: number | null }>('POST', '/api/admin/voice-providers/check', { adapter: OWN_SPEECH_ADAPTER, address, apiKey });
    if (mine !== latest.current) return;
    if (!answer.ok) return setLoaded({ status: 'failed', message: answer.error });
    setLoaded({ status: 'ready', models: answer.data.models ?? [], unsure: answer.data.unsure ?? [], voices: answer.data.voices ?? null });
  }

  const unsure = loaded.status === 'ready' ? loaded.unsure : [];
  // Own keys only: a model a server names `constructor` is not already picked
  const markOf = (id: string) => (Object.hasOwn(marks, id) ? marks[id] : undefined);
  const picked: VoiceModel[] = loaded.status === 'ready' ? [...loaded.models, ...unsure.flatMap((id) => (markOf(id) ? [{ id, kind: markOf(id)! }] : []))] : [];
  const canAdd = loaded.status === 'ready' && picked.length > 0 && unsure.every((id) => markOf(id)) && name.trim() !== '';

  async function add() {
    if (!canAdd) return;
    setSaving(true);
    setFailure(null);
    const answer = await callOrbit('POST', '/api/admin/voice-providers', {
      adapter: OWN_SPEECH_ADAPTER,
      name: name.trim(),
      recognition: picked.some((model) => model.kind === 'recognition'),
      speech: picked.some((model) => model.kind === 'speech'),
      enabled: true,
      endpoint: address.trim(),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      models: picked,
    });
    if (!answer.ok) {
      setFailure(answer.error);
      setSaving(false);
      return;
    }
    addToast({ description: `${name.trim()} added`, variant: 'success', duration: 2500 });
    router.push('/admin/ai-providers');
  }

  return (
    <form
      className="grid w-full max-w-[720px] gap-6 rounded-3xl border border-foreground/10 bg-foreground/[.03] p-4"
      data-testid="step-own-server"
      onSubmit={(event) => {
        event.preventDefault();
        void add();
      }}
    >
      <div className="grid gap-3">
        <div className="grid gap-0.5">
          <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Step 2 of 2</span>
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold focus:outline-none">Set up your own speech server</h2>
        </div>
        <div className="flex items-center gap-3 rounded-2xl border border-[rgba(167,139,250,.7)] bg-[rgba(134,41,252,.14)] px-3.5 py-2.5" data-testid="picked-provider">
          <ProviderLogo info={logoOf(OWN_SPEECH_ADAPTER)} />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-bold">{OWN_SERVER_CARD}</span>
            <span className="mt-0.5 block text-xs text-muted-foreground">Speaches, Kokoro-FastAPI, your own Whisper: anything that answers /v1/audio.</span>
          </span>
          <Button type="button" variant="outline" className="h-11 shrink-0 px-4" disabled={saving} onClick={onChange}>
            Change
          </Button>
        </div>
      </div>
      <Part n={1} title="Start your server">
        <ol className="m-0 grid list-none gap-2 p-0 text-[13px]">
          {OWN_SPEECH_STEPS.map((step) => (
            <li key={step.text} className="grid gap-1 rounded-2xl border border-foreground/[.08] bg-foreground/[.04] px-3.5 py-3 [overflow-wrap:anywhere]">
              {step.text}
              {step.code && (
                <code dir="ltr" className="text-start text-xs">
                  {step.code}
                </code>
              )}
            </li>
          ))}
        </ol>
      </Part>
      <Part n={2} title="Paste its address">
        <div className="grid gap-1.5">
          <Label htmlFor="own-address">Address</Label>
          <Input id="own-address" type="url" inputMode="url" dir="ltr" autoComplete="off" placeholder="https://speech.example.com" value={address} onChange={(event) => { setAddress(event.target.value); changed(); }} className="h-11 rounded-xl" />
          <p className={FIELD_HINT}>Must start with https:// and be reachable from the internet. Private network addresses are refused. A quick tunnel’s address changes each time cloudflared restarts; a named Cloudflare tunnel keeps one.</p>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="own-key">API key, if your server asks for one</Label>
          <Input id="own-key" type="password" autoComplete="off" spellCheck={false} placeholder="Leave empty if none" value={apiKey} onChange={(event) => { setApiKey(event.target.value); changed(); }} className="h-11 rounded-xl" />
          <p className={FIELD_HINT}>Stored encrypted. Nobody sees it again, not even you. A tunnel with no key can be used by anyone who finds its address, so set a key on your server if it allows one.</p>
        </div>
        <div className="grid gap-2" aria-live="polite">
          <Button type="button" variant="outline" className="h-11" disabled={address.trim() === '' || loaded.status === 'loading'} onClick={() => void load()}>
            <Download aria-hidden="true" />
            {loaded.status === 'loading' ? 'Loading…' : 'Load models'}
          </Button>
          {loaded.status === 'none' && <p className={FIELD_HINT}>Loads your server’s models, which also checks that it answers.</p>}
          {loaded.status === 'failed' && <Refused>{loaded.message}</Refused>}
          {loaded.status === 'ready' && (
            <Answered>
              It answered. Your server has {loaded.models.length + unsure.length} {loaded.models.length + unsure.length === 1 ? 'model' : 'models'}.
            </Answered>
          )}
        </div>
      </Part>
      <Part n={3} title="What it does">
        {loaded.status !== 'ready' && <p className={FIELD_HINT}>What your server listens and speaks with shows here once it answers.</p>}
        {JOBS.map(({ job, word }) => {
          const list = picked.filter((model) => model.kind === job);
          return (
            list.length > 0 && (
              <div key={job} className="grid gap-1.5" data-testid={`voice-models-${job}`}>
                <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">{word}</h3>
                {job === 'recognition' && <p className={FIELD_HINT}>It hears a person once they pause, so no words show while they talk.</p>}
                <ul className="m-0 grid list-none gap-0 rounded-2xl border border-foreground/10 p-0">
                  {list.map((model) => (
                    <li key={model.id} className="flex min-h-11 items-center border-t border-foreground/10 px-3 text-[15px] [overflow-wrap:anywhere] first:border-t-0" data-testid="model-row">
                      {modelName(model)}
                    </li>
                  ))}
                </ul>
                {job === 'speech' && loaded.status === 'ready' && (
                  <p className={FIELD_HINT}>{loaded.voices ? `${loaded.voices} voices from your server. Pick the starting one under Universe AI speaks with.` : 'Your server doesn’t list its voices. Type the starting one’s name under Universe AI speaks with.'}</p>
                )}
              </div>
            )
          );
        })}
        {unsure.length > 0 && (
          <div className="grid gap-1.5" data-testid="own-speech-unsure">
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Listens or speaks?</h3>
            <p className={FIELD_HINT}>Your server lists these models without saying what they do. Pick for each one.</p>
            <ul className="m-0 grid list-none gap-0 rounded-2xl border border-foreground/10 p-0">
              {unsure.map((id) => (
                <li key={id} className="grid gap-2 border-t border-foreground/10 px-3 py-2 text-[15px] first:border-t-0 sm:flex sm:items-center" data-testid="unsure-row">
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{id}</span>
                  <Segmented aria-label={`What ${id} does`} className="sm:w-[220px]" value={markOf(id) ?? ('' as VoiceModel['kind'])} onChange={(next) => setMarks((all) => ({ ...all, [id]: next }))} options={[{ value: 'recognition', label: 'Listens' }, { value: 'speech', label: 'Speaks' }]} />
                </li>
              ))}
            </ul>
          </div>
        )}
        <p className={FIELD_HINT} data-testid="own-server-down">{OWN_SERVER_DOWN}</p>
      </Part>
      <Part n={4} title="Name it">
        <Input aria-label="Name" value={name} maxLength={255} onChange={(event) => setName(event.target.value)} className="h-11 rounded-xl" />
        <p className={FIELD_HINT}>Shown here and on Brick pages.</p>
      </Part>
      {failure && <Refused>{failure}</Refused>}
      <div className="grid gap-2">
        <Button type="submit" className="h-11" disabled={!canAdd || saving}>
          {saving ? 'Adding…' : 'Add provider'}
        </Button>
        <Button type="button" variant="outline" className="h-11" disabled={saving} onClick={() => router.back()}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
