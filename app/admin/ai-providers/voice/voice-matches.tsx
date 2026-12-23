'use client';

/*
 * The closest voice for each Brick, in the Disable sheets (item 63): what each would speak with while its company is off, played
 * before confirming, with Change to pick another or have it answer in text.
 */

import { useEffect, useState } from 'react';
import { ArrowRight, Pause, Play, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Radio } from '@/components/ui/choice';
import { LoadingRows } from '../../components/ds';
import { useSamples } from './voice-samples';
import { FIELD_HINT, OffJobRows, Refused, bots, callOrbit, type OffJob } from './voice-shared';

interface MatchVoice {
  voiceId: string;
  name: string;
  description: string;
  languages: string[];
  everyLanguage?: boolean;
  previewUrl: string | null;
  gender?: 'woman' | 'man';
  tone: string;
}

interface Brick {
  botId: string;
  name: string;
  voiceOn: boolean;
  from: { voiceId: string; name: string };
  want: { language: string | null };
  match: string | null;
  /** Its own voice couldn't be read: it is matched later. */
  later?: boolean;
}

export interface OffPlan {
  to: { id: string; name: string; startingVoice?: string | null } | null;
  failure: string | null;
  oldFailure?: string | null;
  bricks: Brick[];
  voices: MatchVoice[];
}

/** What a super admin changed, by Brick: a voice id, or null for text. */
type Changes = Record<string, string | null>;

const LANGUAGE_NAMES = typeof Intl !== 'undefined' && 'DisplayNames' in Intl ? new Intl.DisplayNames(['en'], { type: 'language' }) : null;
const languageName = (code: string) => {
  try {
    return LANGUAGE_NAMES?.of(code) ?? code;
  } catch {
    return code;
  }
};

const SHOWN_BRICKS = 3;
const SHOWN_VOICES = 100;

/**
 * The plan for turning a speaking company off, and what was changed in it. `body` is what the PATCH sends beside
 * `enabled: false`: only what was changed here. The rest is matched as it is saved, so a voice list that couldn't be read for
 * this screen never saves "text" for anyone.
 */
export function useOffMatches(providerId: string | null) {
  const [loaded, setLoaded] = useState<{ id: string; plan: OffPlan | null; error: string | null } | null>(null);
  const [edited, setEdited] = useState<{ id: string | null; changes: Changes }>({ id: null, changes: {} });
  useEffect(() => {
    if (!providerId) return;
    let current = true;
    void callOrbit<OffPlan>('GET', `/api/admin/voice-providers/${encodeURIComponent(providerId)}/matches`).then((answer) => {
      if (current) setLoaded({ id: providerId, plan: answer.ok && Array.isArray(answer.data.bricks) ? answer.data : null, error: answer.ok ? null : answer.error });
    });
    // Closed: the next opening reads the list again, with nothing changed
    return () => {
      current = false;
      setLoaded(null);
      setEdited({ id: null, changes: {} });
    };
  }, [providerId]);
  const changes = edited.id === providerId ? edited.changes : {};
  const mine = loaded && loaded.id === providerId ? loaded : null;
  const plan = mine?.plan ?? null;
  const body =
    plan?.to && plan.bricks.length > 0
      ? { voiceMatches: { toProviderId: plan.to.id, voices: changes } }
      : {};
  return {
    plan,
    error: mine?.error ?? null,
    loading: providerId !== null && !mine,
    changes,
    change: (botId: string, voiceId: string | null) => setEdited({ id: providerId, changes: { ...changes, [botId]: voiceId } }),
    body,
  };
}

/** The voices of the company the Bricks move to, to pick another for one Brick, or text. */
function Picker({ voices, picked, onPick, brick }: { voices: MatchVoice[]; picked: string | null; onPick: (voiceId: string | null) => void; brick: string }) {
  const [find, setFind] = useState('');
  const samples = useSamples();
  const needle = find.trim().toLowerCase();
  const matching = needle === '' ? voices : voices.filter((voice) => `${voice.name} ${voice.description} ${voice.languages.map(languageName).join(' ')}`.toLowerCase().includes(needle));
  const row = (id: string | null, title: string, line: string, voice?: MatchVoice) => (
    <div key={id ?? 'text'} className="flex min-h-12 items-center gap-2 border-t border-foreground/10 ps-3 first:border-t-0">
      <button type="button" role="radio" aria-checked={picked === id} onClick={() => onPick(id)} className="flex min-h-11 min-w-0 flex-1 items-center gap-3 text-start">
        <Radio checked={picked === id} />
        <span className="grid min-w-0 flex-1">
          <strong className="text-sm font-semibold [overflow-wrap:anywhere]">{title}</strong>
          {line && <span className="line-clamp-1 text-xs text-muted-foreground">{line}</span>}
        </span>
      </button>
      {voice?.previewUrl ? (
        <button type="button" aria-label={`${samples.playing === voice.voiceId ? 'Stop' : 'Play'} ${voice.name}`} onClick={() => void samples.play(voice)} className="grid h-11 w-11 shrink-0 place-content-center rounded-full hover:bg-foreground/[0.08]">
          {samples.playing === voice.voiceId ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}
        </button>
      ) : (
        <span className="w-11 shrink-0" aria-hidden="true" />
      )}
    </div>
  );
  return (
    <div className="grid gap-2 border-t border-foreground/10 p-3">
      {voices.length > 6 && (
        <div className="relative">
          <Search size={16} aria-hidden="true" className="absolute start-3.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" aria-label="Search voices" placeholder={`Search ${voices.length.toLocaleString('en')} voices`} value={find} onChange={(event) => setFind(event.target.value)} className="h-11 rounded-full ps-10" />
        </div>
      )}
      <div role="radiogroup" aria-label={`Voice for ${brick}`} className="max-h-[220px] overflow-auto rounded-xl border border-foreground/10">
        {row(null, 'Answer in text', '')}
        {matching.slice(0, SHOWN_VOICES).map((voice) => row(voice.voiceId, voice.name, [voice.languages.map(languageName).join(', '), voice.description].filter(Boolean).join(' · '), voice))}
      </div>
      {matching.length > SHOWN_VOICES && <p className={FIELD_HINT}>Showing {SHOWN_VOICES} of {matching.length.toLocaleString('en')}. Search to narrow them.</p>}
      {samples.failed && <Refused>{samples.failed}</Refused>}
    </div>
  );
}

function MatchList({ name, to, plan, changes, change }: { name: string; to: string; plan: OffPlan; changes: Changes; change: (botId: string, voiceId: string | null) => void }) {
  const [all, setAll] = useState(false);
  const [changing, setChanging] = useState<string | null>(null);
  const samples = useSamples();
  const list = plan.bricks.filter((brick) => brick.voiceOn);
  const one = list.length === 1;
  const byId = new Map(plan.voices.map((voice) => [voice.voiceId, voice]));
  // While voices can't be read, the Bricks waiting for them borrow the starting voice, when there is one
  const failure = plan.failure ?? (list.some((brick) => brick.later) ? (plan.oldFailure ?? null) : null);
  const meanwhile = plan.to?.startingVoice ?? null;
  return (
    <div className="grid min-w-0 gap-3" data-testid="off-matches">
      <p className="text-sm text-muted-foreground">
        {bots(list.length)} {one ? 'speaks' : 'speak'} with {name}. While it’s off, {one ? 'it' : 'each'} speaks with the closest voice on {to}.
      </p>
      {failure && (
        <Refused>
          {failure} Until they can be matched, these Bricks {meanwhile ? `speak with ${to}’s starting voice` : 'answer in text'}.
        </Refused>
      )}
      <ul className="m-0 grid max-h-[46dvh] min-w-0 list-none overflow-auto rounded-2xl border border-foreground/10 p-0">
        {(all ? list : list.slice(0, SHOWN_BRICKS)).map((brick) => {
          const picked = Object.hasOwn(changes, brick.botId) ? changes[brick.botId] : brick.match;
          const voice = picked ? byId.get(picked) : undefined;
          const waits = Boolean(plan.failure || brick.later) && !Object.hasOwn(changes, brick.botId);
          const language = brick.want.language && voice && (voice.everyLanguage || voice.languages.includes(brick.want.language)) ? brick.want.language : (voice?.languages[0] ?? null);
          const said = voice
            ? [voice.gender === 'woman' ? 'Woman' : voice.gender === 'man' ? 'Man' : '', voice.tone, language ? languageName(language) : ''].filter(Boolean).join(', ')
            : Object.hasOwn(changes, brick.botId) || waits
              ? ''
              : brick.want.language
                ? `No ${languageName(brick.want.language)} voice found on ${to}`
                : 'Its language isn’t known';
          return (
            <li key={brick.botId} className="min-w-0 border-t border-foreground/10 first:border-t-0" data-testid="off-match">
              <div className="flex min-h-16 items-center gap-3 px-3 py-2">
                <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-content-center rounded-full bg-[rgba(96,165,250,.3)] text-sm font-bold">
                  {brick.name.trim().charAt(0).toUpperCase()}
                </span>
                <span className="grid min-w-0 flex-1">
                  <strong className="truncate text-[15px] font-semibold">
                    <bdi>{brick.name}</bdi>
                  </strong>
                  <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[13px] text-muted-foreground">
                    <bdi>{brick.from.name}</bdi>
                    <ArrowRight size={13} aria-hidden="true" className="rtl:rotate-180" />
                    <span className="sr-only">becomes</span>
                    <bdi className="font-semibold text-foreground">{voice ? voice.name : ((waits ? meanwhile : null) ?? 'Answers in text')}</bdi>
                  </span>
                  {said && <span className="text-[13px] text-muted-foreground">{said}</span>}
                </span>
                {plan.voices.length > 0 && (
                  <Button type="button" variant="ghost" className="h-11 shrink-0 px-2 text-[13px]" aria-expanded={changing === brick.botId} aria-label={`Change ${brick.name}’s voice`} onClick={() => setChanging(changing === brick.botId ? null : brick.botId)}>
                    {changing === brick.botId ? 'Done' : 'Change'}
                  </Button>
                )}
                {voice?.previewUrl ? (
                  <button type="button" aria-label={`${samples.playing === voice.voiceId ? 'Stop' : 'Play'} ${voice.name} for ${brick.name}`} onClick={() => void samples.play(voice)} className="grid h-11 w-11 shrink-0 place-content-center rounded-full hover:bg-foreground/[0.08]">
                    {samples.playing === voice.voiceId ? <Pause size={18} aria-hidden="true" /> : <Play size={18} aria-hidden="true" />}
                  </button>
                ) : (
                  <span className="w-11 shrink-0" aria-hidden="true" />
                )}
              </div>
              {changing === brick.botId && <Picker voices={plan.voices} picked={waits ? '' : picked} brick={brick.name} onPick={(voiceId) => change(brick.botId, voiceId)} />}
            </li>
          );
        })}
        {!all && list.length > SHOWN_BRICKS && (
          <li className="border-t border-foreground/10">
            <button type="button" className="min-h-12 w-full text-sm font-semibold hover:bg-foreground/[0.06]" onClick={() => setAll(true)}>
              Show all {list.length.toLocaleString('en')}
            </button>
          </li>
        )}
      </ul>
      {samples.failed && <Refused>{samples.failed}</Refused>}
      <p className="text-sm text-muted-foreground">
        Turn {name} on again and {one ? 'it gets its own voice' : 'they get their own voices'} back.
      </p>
    </div>
  );
}

/**
 * The body of a Disable sheet: the jobs as before, with speaking shown Brick by Brick when another company can take its voices.
 */
export function OffBody({ name, jobs, matches }: { name: string; jobs: OffJob[]; matches: ReturnType<typeof useOffMatches> }) {
  const { plan, loading, error, changes, change } = matches;
  const listed = Boolean(plan?.to && plan.bricks.some((brick) => brick.voiceOn));
  const speaks = jobs.some((job) => job.job === 'speech');
  return (
    <>
      <OffJobRows jobs={jobs.filter((job) => !(job.job === 'speech' && (listed || loading)))} />
      {speaks && loading && <LoadingRows label="the closest voices" rows={2} />}
      {speaks && error && <Refused>{error}</Refused>}
      {speaks && listed && plan?.to && <MatchList name={name} to={plan.to.name} plan={plan} changes={changes} change={change} />}
    </>
  );
}
