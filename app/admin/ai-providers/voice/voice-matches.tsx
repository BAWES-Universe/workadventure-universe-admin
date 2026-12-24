'use client';

/*
 * The closest voice for each Brick, in the Disable sheets (item 63): what each would speak with while its company is off, played
 * before confirming. A Brick's maker can pick another voice on its own page.
 */

import { useEffect, useState } from 'react';
import { ArrowRight, Pause, Play } from 'lucide-react';
import { LoadingRows } from '../../components/ds';
import { useSamples } from './voice-samples';
import { OffJobRows, Refused, bots, callOrbit, type OffJob } from './voice-shared';

interface MatchVoice {
  voiceId: string;
  name: string;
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

const LANGUAGE_NAMES = typeof Intl !== 'undefined' && 'DisplayNames' in Intl ? new Intl.DisplayNames(['en'], { type: 'language' }) : null;
const languageName = (code: string) => {
  try {
    return LANGUAGE_NAMES?.of(code) ?? code;
  } catch {
    return code;
  }
};

const SHOWN_BRICKS = 3;

/** The plan for turning a speaking company off. The matches are made again as it is saved, so nothing is sent from here. */
export function useOffMatches(providerId: string | null) {
  const [loaded, setLoaded] = useState<{ id: string; plan: OffPlan | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!providerId) return;
    let current = true;
    void callOrbit<OffPlan>('GET', `/api/admin/voice-providers/${encodeURIComponent(providerId)}/matches`).then((answer) => {
      if (current) setLoaded({ id: providerId, plan: answer.ok && Array.isArray(answer.data.bricks) ? answer.data : null, error: answer.ok ? null : answer.error });
    });
    // Closed: the next opening reads the list again
    return () => {
      current = false;
      setLoaded(null);
    };
  }, [providerId]);
  const mine = loaded && loaded.id === providerId ? loaded : null;
  return { plan: mine?.plan ?? null, error: mine?.error ?? null, loading: providerId !== null && !mine };
}

function MatchList({ name, to, plan }: { name: string; to: string; plan: OffPlan }) {
  const [all, setAll] = useState(false);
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
          const voice = brick.match ? byId.get(brick.match) : undefined;
          const waits = Boolean(plan.failure || brick.later);
          const language = brick.want.language && voice && (voice.everyLanguage || voice.languages.includes(brick.want.language)) ? brick.want.language : (voice?.languages[0] ?? null);
          const said = voice
            ? [voice.gender === 'woman' ? 'Woman' : voice.gender === 'man' ? 'Man' : '', voice.tone, language ? languageName(language) : ''].filter(Boolean).join(', ')
            : '';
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
                {voice?.previewUrl ? (
                  <button type="button" aria-label={`${samples.playing === voice.voiceId ? 'Stop' : 'Play'} ${voice.name} for ${brick.name}`} onClick={() => void samples.play(voice)} className="grid h-11 w-11 shrink-0 place-content-center rounded-full hover:bg-foreground/[0.08]">
                    {samples.playing === voice.voiceId ? <Pause size={18} fill="currentColor" aria-hidden="true" /> : <Play size={18} fill="currentColor" aria-hidden="true" />}
                  </button>
                ) : (
                  <span className="w-11 shrink-0" aria-hidden="true" />
                )}
              </div>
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
        Turn {name} on again and {one ? 'it gets its own voice' : 'they get their own voices'} back. A Brick’s maker can pick another voice on its own page.
      </p>
    </div>
  );
}

/**
 * The body of a Disable sheet: the jobs as before, with speaking shown Brick by Brick when another company can take its voices.
 */
export function OffBody({ name, jobs, matches }: { name: string; jobs: OffJob[]; matches: ReturnType<typeof useOffMatches> }) {
  const { plan, loading, error } = matches;
  const listed = Boolean(plan?.to && plan.bricks.some((brick) => brick.voiceOn));
  const speaks = jobs.some((job) => job.job === 'speech');
  return (
    <>
      <OffJobRows jobs={jobs.filter((job) => !(job.job === 'speech' && (listed || loading)))} />
      {speaks && loading && <LoadingRows label="the closest voices" rows={2} />}
      {speaks && error && <Refused>{error}</Refused>}
      {speaks && listed && plan?.to && <MatchList name={name} to={plan.to.name} plan={plan} />}
    </>
  );
}
