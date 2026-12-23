'use client';

/*
 * Universe AI voice (#792): what the Voice part of the Universe AI page, New voice provider and a voice provider's page share:
 * the server's voice providers as a super admin reads them, the companies and what each does in Universe, and small pieces of
 * screen (a caption, a tick line, the model list).
 */

import { useCallback, useEffect, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Check, Plus, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { VOICE_KEY_COMPANIES, companyJobs, voiceKeyCompanyInfo, voicesTiedToModels, type VoiceCompanyJobName } from '@/lib/voice-key-companies';
import type { VoiceModel } from '@/lib/voice-providers';
import { OWN_SERVER_CARD, OWN_SPEECH_ADAPTER } from '@/lib/voice-own-constants';
import { ProviderLogo } from '../../components/ds/provider-logo';

/** The jobs a server provider is set up for. Talking models (game #1910) run on people's own keys; Universe AI on one comes later. */
export type VoiceJob = Exclude<VoiceCompanyJobName, 'talk'>;

/** A server voice provider as GET /api/admin/voice-providers gives it (never the key). */
export interface ServerVoiceProvider {
  id: string;
  adapter: string;
  name: string;
  recognition: boolean;
  speech: boolean;
  enabled: boolean;
  endpoint: string | null;
  region: string | null;
  hasKey: boolean;
  apiKeyLast4: string | null;
  models: VoiceModel[];
  defaultRecognition: boolean;
  defaultSpeech: boolean;
  defaultVoiceId: string | null;
  defaultVoiceName: string | null;
  bots: { recognition: number; speech: number; total: number };
}

/** The jobs each company does in Universe (the game's connectors), from its catalog entry: a company that listens and speaks is under both. */
export const COMPANY_JOBS: Record<string, VoiceJob[]> = Object.fromEntries(
  VOICE_KEY_COMPANIES.map((company) => [company.adapter, companyJobs(company).filter((job): job is VoiceJob => job !== 'talk')] as const),
);

export const JOBS: { job: VoiceJob; word: string; ing: string }[] = [
  { job: 'recognition', word: 'Listens', ing: 'listening' },
  { job: 'speech', word: 'Speaks', ing: 'speaking' },
];

/** A speech server the super admin runs, not a company (lib/voice-own-server.ts). */
export const isOwnServer = (provider: Pick<ServerVoiceProvider, 'adapter'>) => provider.adapter === OWN_SPEECH_ADAPTER;
export const logoOf = (adapter: string) => (adapter === OWN_SPEECH_ADAPTER ? { plainIcon: 'plug' as const } : { logo: voiceKeyCompanyInfo(adapter)?.logo });
export const companyLabel = (adapter: string) => (adapter === OWN_SPEECH_ADAPTER ? OWN_SERVER_CARD : (voiceKeyCompanyInfo(adapter)?.label ?? adapter));
/** Whether a provider holds what it needs to be called: an own server may have no key. */
export const isReady = (provider: Pick<ServerVoiceProvider, 'adapter' | 'hasKey'>) => provider.hasKey || isOwnServer(provider);
/** What a provider is reached with, in a row: the end of its key, or an own server's address. */
export function keyLine(provider: Pick<ServerVoiceProvider, 'adapter' | 'hasKey' | 'apiKeyLast4' | 'endpoint'>): string {
  if (!isOwnServer(provider)) return provider.hasKey ? `key ••••${provider.apiKeyLast4 ?? ''}` : 'No key yet';
  try {
    return new URL(provider.endpoint ?? '').host;
  } catch {
    return 'No address';
  }
}
/** What happens while an own server can't be reached, said where it is set up and on its page. */
export const OWN_SERVER_DOWN = 'If your server stops answering, Bricks on it answer in text and can’t hear anyone until it answers again. Nothing else takes over.';

/** "Listens", "Speaks" or "Listens and speaks". */
export const doesLine = (provider: Pick<ServerVoiceProvider, 'recognition' | 'speech'>) =>
  provider.recognition && provider.speech ? 'Listens and speaks' : provider.recognition ? 'Listens' : 'Speaks';

export const modelName = (model: VoiceModel) => model.label || model.id;

/** The model a bot starts on for a job: the first one the provider lists for it. */
export const startingModel = (provider: Pick<ServerVoiceProvider, 'models'>, job: VoiceJob) => provider.models.find((model) => model.kind === job) ?? null;

/** The models with one moved in front of the others of its job: that is how a model becomes the one bots start on. */
export function withStartingModel(models: VoiceModel[], job: VoiceJob, id: string): VoiceModel[] {
  const picked = models.find((model) => model.kind === job && model.id === id);
  if (!picked) return models;
  const first = models.findIndex((model) => model.kind === job);
  return [...models.slice(0, first), picked, ...models.slice(first).filter((model) => model !== picked)];
}

/**
 * What saving a company and model as Universe AI's default does to bots, for the line under the Change sheets. New bots start
 * with it. Bots already on that same provider move to the picked model (lib/bot-voice.ts followUniverseAi) and keep their voice,
 * except speaking on a company that ties each voice to its models (Groq's Orpheus, Polly, Rime, Smallest AI, Together): those bots
 * keep the model and voice they have, since the voice can't go to another model. Bots on another of the server's providers that
 * is on stay there, since a voice belongs to its company. Bots on one that is off borrow Universe AI's current default
 * (lib/bot-voice.ts borrowUniverseAi), so they use the new one while it is off.
 */
export function defaultChangeLine(
  providers: Pick<ServerVoiceProvider, 'id' | 'adapter' | 'name' | 'bots' | 'enabled'>[],
  picked: Pick<ServerVoiceProvider, 'id' | 'adapter' | 'name' | 'bots'> | null,
  job: VoiceJob,
  modelChanged: boolean,
): string {
  const start = job === 'recognition' ? 'Bricks that turn voice on from now listen with it.' : 'Bricks that turn voice on from now start with it.';
  const lines = [start];
  const here = picked ? picked.bots[job] : 0;
  if (picked && here > 0 && modelChanged) {
    const one = here === 1;
    if (job === 'recognition') lines.push(`The ${bots(here)} listening with ${picked.name} ${one ? 'moves' : 'move'} to this model.`);
    else if (voicesTiedToModels(picked.adapter))
      lines.push(`The ${bots(here)} speaking with ${picked.name} ${one ? 'keeps its model and voice' : 'keep their models and voices'}, since each ${picked.name} voice speaks only in its own models.`);
    else lines.push(`The ${bots(here)} speaking with ${picked.name} ${one ? 'moves' : 'move'} to this model and ${one ? 'keeps its voice' : 'keep their voices'}.`);
  }
  const elsewhere = providers.filter((provider) => provider.id !== picked?.id && provider.bots[job] > 0);
  for (const provider of elsewhere) {
    const count = provider.bots[job];
    const one = count === 1;
    lines.push(
      provider.enabled
        ? `The ${bots(count)} ${job === 'recognition' ? 'listening' : 'speaking'} with ${provider.name} ${one ? 'stays' : 'stay'} on ${provider.name}.`
        : `The ${bots(count)} on ${provider.name} ${job === 'recognition' ? (one ? 'listens' : 'listen') : one ? 'speaks' : 'speak'} with it while ${provider.name} is off.`,
    );
  }
  return lines.join(' ');
}

/** What turning a provider off does to the bots on it, for one job: where they borrow from (null: they answer in text), and the line. */
export interface OffJob {
  job: VoiceJob;
  count: number;
  to: Pick<ServerVoiceProvider, 'id' | 'adapter' | 'name'> | null;
  voice: string | null;
  line: string;
}

/**
 * For the Disable sheet (#840): bots on a provider that is turned off borrow what Universe AI uses now for the job (lib/bot-voice.ts
 * borrowUniverseAi) and get their own back when it is on again. Speaking borrows only when Universe AI has a starting voice; with
 * none, or no usable default for the job, they answer in text until it is on again.
 */
export function offJobs(provider: Pick<ServerVoiceProvider, 'id' | 'name' | 'bots'>, providers: ServerVoiceProvider[]): OffJob[] {
  return JOBS.flatMap(({ job }): OffJob[] => {
    const count = provider.bots[job];
    if (count === 0) return [];
    const one = count === 1;
    const now = providers.find((other) => other.id !== provider.id && other.enabled && isReady(other) && (job === 'recognition' ? other.defaultRecognition : other.defaultSpeech) && startingModel(other, job));
    const voice = job === 'speech' ? (now?.defaultVoiceId ? (now.defaultVoiceName ?? 'its starting voice') : null) : null;
    const lead = `${bots(count)} ${job === 'recognition' ? (one ? 'listens' : 'listen') : one ? 'speaks' : 'speak'} with ${provider.name}.`;
    if (!now || (job === 'speech' && !voice)) {
      return [{ job, count, to: null, voice: null, line: `${lead} ${one ? 'It answers' : 'They answer'} in text until it’s on again, or until ${one ? 'its maker picks' : 'their makers pick'} another voice.` }];
    }
    const they = one ? 'it' : 'they';
    const line =
      job === 'recognition'
        ? `${lead} While it’s off, ${they} ${one ? 'listens' : 'listen'} with ${now.name}. Turn ${provider.name} on again and ${they} ${one ? 'listens' : 'listen'} with it again.`
        : `${lead} While it’s off, ${they} ${one ? 'speaks' : 'speak'} as ${voice} on ${now.name}, so none goes quiet. Turn ${provider.name} on again and ${one ? 'it gets its own voice' : 'they get their own voices'} back. A maker can pick another voice any time.`;
    return [{ job, count, to: { id: now.id, adapter: now.adapter, name: now.name }, voice, line }];
  });
}

/** What the Disable sheets say for each job: where the bots on the provider borrow from while it is off, and the line. */
export function OffJobRows({ jobs }: { jobs: OffJob[] }) {
  return (
    <>
      {jobs.map((each) => (
        <div key={each.job} className="grid gap-3" data-testid={`off-${each.job}`}>
          {each.to && (
            <div className="flex items-center gap-3 rounded-2xl border border-foreground/[.08] bg-foreground/[.04] px-3.5 py-3">
              <ProviderLogo info={logoOf(each.to.adapter)} />
              <span className="grid min-w-0 gap-0.5">
                <span className="text-[15px] font-semibold">{each.job === 'speech' ? `${each.count === 1 ? 'It speaks' : 'They speak'} as ${each.voice} on ${each.to.name}` : `${each.count === 1 ? 'It listens' : 'They listen'} with ${each.to.name}`}</span>
                <span className="text-[13px] text-muted-foreground">{each.job === 'speech' ? 'What Universe AI speaks with now' : 'What Universe AI listens with now'}</span>
              </span>
            </div>
          )}
          <p className="text-sm text-muted-foreground">{each.line}</p>
        </div>
      ))}
    </>
  );
}

export const bots = (value: number) => `${value.toLocaleString('en')} ${value === 1 ? 'Brick' : 'Bricks'}`;

/** How many bots with voice on use a provider, for either job; one that does both counts once. */
export const botsOn = (provider: Pick<ServerVoiceProvider, 'bots'>) => provider.bots.total;

type Answer<T> = { ok: true; data: T } | { ok: false; error: string; status: number };

/** One call to Orbit as the signed-in super admin. The error is a sentence to show as it is. */
export async function callOrbit<T = Record<string, unknown>>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown): Promise<Answer<T>> {
  try {
    const { authenticatedFetch } = await import('@/lib/client-auth');
    const response = await authenticatedFetch(url, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json().catch(() => null);
    if (!response.ok) return { ok: false, status: response.status, error: (data as { error?: string } | null)?.error || 'That didn’t work. Try again.' };
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, status: 0, error: 'We couldn’t reach Universe. Check your connection and try again.' };
  }
}

/** The server's voice providers, loaded once and again when asked. */
export function useVoiceProviders() {
  const [providers, setProviders] = useState<ServerVoiceProvider[] | null>(null);
  const [failed, setFailed] = useState(false);
  // True while a load is out, so a screen that offers a change from the list can wait for the list that follows a save
  const [loading, setLoading] = useState(true);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let current = true;
    void callOrbit<{ providers: ServerVoiceProvider[] }>('GET', '/api/admin/voice-providers').then((answer) => {
      if (!current) return;
      if (answer.ok) setProviders(answer.data.providers);
      setFailed(!answer.ok);
      setLoading(false);
    });
    return () => {
      current = false;
    };
  }, [round]);
  const reload = useCallback(() => {
    setLoading(true);
    setRound((value) => value + 1);
  }, []);
  return { providers, failed, loading, reload };
}

export const FIELD_HINT = 'text-[13px] text-muted-foreground';

/** Small ALL-CAPS caption, as Orbit's limit groups use. */
export function Caption({ children }: { children: ReactNode }) {
  return <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">{children}</h3>;
}

/** "Default for listening": neutral, like the text Default pill. */
export function JobDefaultPill({ job }: { job: VoiceJob }) {
  return (
    <span className="inline-flex h-[22px] items-center whitespace-nowrap rounded-full border border-foreground/15 px-2.5 text-[11px] font-semibold text-foreground/85">
      Default for {job === 'recognition' ? 'listening' : 'speaking'}
    </span>
  );
}

/** The pills for the jobs a provider is the default for. */
export function DefaultPills({ provider }: { provider: Pick<ServerVoiceProvider, 'defaultRecognition' | 'defaultSpeech'> }) {
  return (
    <>
      {provider.defaultRecognition && <JobDefaultPill job="recognition" />}
      {provider.defaultSpeech && <JobDefaultPill job="speech" />}
    </>
  );
}

/** A tick line, as Load models shows. */
export function Answered({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-center gap-1.5 text-sm text-muted-foreground" role="status">
      <Check size={16} aria-hidden="true" className="text-[#4ade80]" />
      {children}
    </p>
  );
}

export function Refused({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-sm text-[#fca5a5]">
      {children}
    </p>
  );
}

/**
 * The models a provider lists, typed as the company writes them. Taking one off asks nothing here: the page that owns the list
 * saves it. A provider that does both jobs lists each job's models under its own small heading and asks which job a new one is for.
 */
export function ModelRows({
  models,
  jobs,
  onChange,
  disabled,
}: {
  models: VoiceModel[];
  /** The jobs the provider does. */
  jobs: VoiceJob[];
  /** `false` says the list was not saved: a model being added then stays typed, so nothing the person wrote is lost. */
  onChange: (models: VoiceModel[]) => void | boolean | Promise<void | boolean>;
  disabled?: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const [id, setId] = useState('');
  const [label, setLabel] = useState('');
  const [job, setJob] = useState<VoiceJob>(jobs[0] ?? 'speech');
  const [problem, setProblem] = useState<string | null>(null);
  const grouped = jobs.length > 1;

  function close() {
    setAdding(false);
    setId('');
    setLabel('');
    setProblem(null);
  }

  async function add() {
    const typed = id.trim();
    if (typed === '') return;
    if (models.some((model) => model.kind === job && model.id === typed)) {
      setProblem('That model is already on the list.');
      return;
    }
    const saved = await onChange([...models, { id: typed, ...(label.trim() ? { label: label.trim() } : {}), kind: job }]);
    if (saved !== false) close();
  }

  // Enter in a model field adds that model; inside the New voice provider form it must not submit the form and drop the model being typed
  function enterAdds(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (!disabled) void add();
  }

  const row = (entry: VoiceModel) => (
    <li key={`${entry.kind}:${entry.id}`} className="flex min-h-12 items-center gap-2 border-t border-foreground/10 pl-3 text-[15px] first:border-t-0" data-testid="model-row">
      <span className="grid min-w-0 flex-1">
        <span className="[overflow-wrap:anywhere]">{modelName(entry)}</span>
        {entry.label && <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{entry.id}</span>}
      </span>
      <button
        type="button"
        aria-label={`Take ${modelName(entry)} off`}
        disabled={disabled}
        onClick={() => void onChange(models.filter((model) => model !== entry))}
        className="grid h-11 w-11 shrink-0 place-content-center rounded-full hover:bg-foreground/[0.08] disabled:opacity-50"
      >
        <X size={18} aria-hidden="true" />
      </button>
    </li>
  );

  return (
    <>
      {models.length > 0 &&
        (grouped ? (
          JOBS.filter((entry) => jobs.includes(entry.job)).map((entry) => {
            const list = models.filter((model) => model.kind === entry.job);
            return (
              list.length > 0 && (
                <div key={entry.job} className="grid gap-1.5">
                  <Caption>{entry.word}</Caption>
                  <ul className="m-0 grid list-none gap-0 rounded-2xl border border-foreground/10 p-0">{list.map(row)}</ul>
                </div>
              )
            );
          })
        ) : (
          <ul className="m-0 grid list-none gap-0 rounded-2xl border border-foreground/10 p-0">{models.map(row)}</ul>
        ))}
      {adding ? (
        <div className="grid gap-2 rounded-2xl border border-foreground/10 p-3">
          {grouped && (
            <div className="grid gap-1.5" role="radiogroup" aria-label="Model for">
              <span className="text-sm font-medium">For</span>
              <div className="flex gap-2">
                {JOBS.filter((entry) => jobs.includes(entry.job)).map((entry) => (
                  <Button key={entry.job} type="button" variant="outline" role="radio" aria-checked={job === entry.job} className={`h-11 px-5 ${job === entry.job ? 'border-[rgba(167,139,250,.7)] bg-[rgba(134,41,252,.14)]' : ''}`} onClick={() => setJob(entry.job)}>
                    {entry.word}
                  </Button>
                ))}
              </div>
            </div>
          )}
          <div className="grid gap-1.5">
            <Label htmlFor="model-id">Model id</Label>
            <Input id="model-id" value={id} autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={255} onChange={(event) => setId(event.target.value)} onKeyDown={enterAdds} className="h-11 rounded-xl" />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="model-label">Name people see (optional)</Label>
            <Input id="model-label" value={label} maxLength={255} onChange={(event) => setLabel(event.target.value)} onKeyDown={enterAdds} className="h-11 rounded-xl" />
          </div>
          {problem && <Refused>{problem}</Refused>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" className="h-11 px-5" onClick={close}>
              Cancel
            </Button>
            <Button type="button" variant="outline" className="h-11 px-5" disabled={id.trim() === '' || disabled} onClick={() => void add()}>
              Add model
            </Button>
          </div>
        </div>
      ) : (
        <Button type="button" variant="outline" className="h-11 w-fit px-5" disabled={disabled} onClick={() => setAdding(true)}>
          <Plus aria-hidden="true" />
          Add a model
        </Button>
      )}
    </>
  );
}
