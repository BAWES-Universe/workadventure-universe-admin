'use client';

/*
 * Universe AI talks live with (item 65): the sheet that picks one talking model and voice to listen and speak for Universe AI,
 * showing its price first. One with no price set can't be picked: the super admin types it from the company's price list.
 */

import { useCallback, useEffect, useState } from 'react';
import { Loader2, Pause, Play } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PickCard, Radio } from '@/components/ui/choice';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useToast } from '@/components/ui/toast';
import { FormSheet } from '../../components/form-sheet';
import { LoadingRows } from '../../components/ds';
import { ProviderLogo } from '../../components/ds/provider-logo';
import { useSamples } from './voice-samples';
import { FIELD_HINT, Refused, callOrbit, logoOf, type ServerVoiceProvider } from './voice-shared';

export interface LiveView {
  live: { providerId: string; name: string; model: string; modelName: string; voiceId: string; voiceName: string; price: string | null; problem: string | null } | null;
  options: { providerId: string; adapter: string; name: string; problem: string | null; models: { id: string; label: string; price: string | null }[] }[];
  needsDefaults: boolean;
}

/** The live voice row's facts; `view` is null until they are read, and stays null when they can't be. */
export function useLiveVoice() {
  const [view, setView] = useState<LiveView | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let current = true;
    void callOrbit<LiveView>('GET', '/api/admin/voice-live').then((answer) => {
      if (current && answer.ok && Array.isArray(answer.data.options)) setView(answer.data);
    });
    return () => {
      current = false;
    };
  }, [round]);
  return { view, reload: useCallback(() => setRound((value) => value + 1), []) };
}

interface Voice {
  voiceId: string;
  name: string;
  description: string;
  previewUrl: string | null;
}

export function LiveSheet({ open, view, providers, onClose, onSaved }: { open: boolean; view: LiveView | null; providers: ServerVoiceProvider[]; onClose: () => void; onSaved: () => void }) {
  const [picked, setPicked] = useState<{ providerId: string; model: string } | null>(null);
  const [voiceId, setVoiceId] = useState<string | null>(null);
  const [voices, setVoices] = useState<{ id: string; list: Voice[] | null; error: string | null } | null>(null);
  // What was typed for the picked model; null: the price on file
  const [typed, setTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const { addToast } = useToast();
  const samples = useSamples();
  const live = view?.live ?? null;

  useEffect(() => {
    if (!open) return;
    return () => {
      samples.stop();
      setPicked(null);
      setVoiceId(null);
      setTyped(null);
      setFailure(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const chosen = picked ?? (live ? { providerId: live.providerId, model: live.model } : null);
  const option = view?.options.find((entry) => entry.providerId === chosen?.providerId) ?? null;
  const model = option?.models.find((entry) => entry.id === chosen?.model) ?? null;
  const voicesOf = open && option && model && !option.problem ? option.providerId : null;
  const price = (typed ?? model?.price ?? '').trim();
  useEffect(() => {
    if (!voicesOf) return;
    let current = true;
    void callOrbit<{ voices: Voice[] }>('GET', `/api/admin/voice-providers/${encodeURIComponent(voicesOf)}/voices?part=talk`).then((answer) => {
      if (current) setVoices({ id: voicesOf, list: answer.ok ? answer.data.voices : null, error: answer.ok ? null : answer.error });
    });
    return () => {
      current = false;
    };
  }, [voicesOf]);
  const listed = voicesOf && voices?.id === voicesOf ? voices : null;
  const voice = voiceId ?? (live && live.providerId === chosen?.providerId ? live.voiceId : null);

  async function send(method: 'PUT' | 'DELETE', body: unknown, said: string) {
    setBusy(true);
    setFailure(null);
    const answer = await callOrbit(method, '/api/admin/voice-live', body);
    setBusy(false);
    if (!answer.ok) return setFailure(answer.error);
    addToast({ description: said, variant: 'success', duration: 2500 });
    onSaved();
    onClose();
  }

  const nameOf = (job: 'recognition' | 'speech') => providers.find((entry) => (job === 'recognition' ? entry.defaultRecognition : entry.defaultSpeech))?.name;
  const names = [...new Set([nameOf('recognition'), nameOf('speech')].filter(Boolean))].join(' and ');
  const unchanged = live !== null && chosen?.providerId === live.providerId && chosen.model === live.model && voice === live.voiceId && price === (live.price ?? '');

  return (
    <FormSheet open={open} onOpenChange={(next) => !next && !busy && onClose()} title="Universe AI talks live with">
      {view?.needsDefaults && <p className={FIELD_HINT}>Pick what Universe AI listens and speaks with first.</p>}
      <div role="radiogroup" aria-label="Live voice" className="grid max-h-[40dvh] gap-2 overflow-auto">
        {view?.options.flatMap((entry) =>
          entry.models.map((each) => {
            const isPicked = chosen?.providerId === entry.providerId && chosen.model === each.id;
            return (
              <PickCard
                key={`${entry.providerId}:${each.id}`}
                role="radio"
                picked={isPicked}
                disabled={entry.problem !== null || view.needsDefaults}
                onClick={() => {
                  samples.stop();
                  setPicked({ providerId: entry.providerId, model: each.id });
                  setVoiceId(null);
                  setTyped(null);
                }}
                indicator={<ProviderLogo info={logoOf(entry.adapter)} />}
                trailing={<Radio checked={isPicked} />}
                title={`${entry.name} · ${each.label}`}
                description={entry.problem ?? each.price ?? 'Price not set'}
              />
            );
          }),
        )}
        {view && view.options.length === 0 && <p className={FIELD_HINT}>No voice provider talks live yet. Add one first.</p>}
      </div>
      {voicesOf && (
        <div className="grid gap-1.5">
          <Label htmlFor="live-price">Price</Label>
          <Input id="live-price" dir="auto" autoComplete="off" maxLength={80} placeholder="Price not set" value={typed ?? model?.price ?? ''} onChange={(event) => setTyped(event.target.value)} className="h-11 rounded-xl" />
          <p className={FIELD_HINT}>As {option?.name} lists it. It can’t be picked without one.</p>
        </div>
      )}
      {voicesOf && (
        <div className="grid gap-2">
          <span className="text-sm font-medium">Voice</span>
          {!listed && <LoadingRows label="the voices" rows={2} />}
          {listed?.error && <Refused>{listed.error}</Refused>}
          {listed?.list && (
            <div role="radiogroup" aria-label="Voice" className="max-h-[240px] overflow-auto rounded-2xl border border-foreground/10">
              {listed.list.map((each) => (
                <div key={each.voiceId} className="flex min-h-12 items-center gap-2 border-t border-foreground/10 ps-3 first:border-t-0">
                  <button type="button" role="radio" aria-checked={voice === each.voiceId} onClick={() => setVoiceId(each.voiceId)} className="flex min-h-11 min-w-0 flex-1 items-center gap-3 text-start">
                    <Radio checked={voice === each.voiceId} />
                    <span className="grid min-w-0 flex-1">
                      <strong className="text-sm font-semibold [overflow-wrap:anywhere]">{each.name}</strong>
                      {each.description && <span className="line-clamp-1 text-xs text-muted-foreground">{each.description}</span>}
                    </span>
                  </button>
                  {each.previewUrl ? (
                    <button type="button" aria-label={`${samples.playing === each.voiceId ? 'Stop' : 'Play'} ${each.name}`} onClick={() => void samples.play(each)} className="grid h-11 w-11 shrink-0 place-content-center rounded-full hover:bg-foreground/[0.08]">
                      {samples.playing === each.voiceId ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}
                    </button>
                  ) : (
                    <span className="w-11 shrink-0" aria-hidden="true" />
                  )}
                </div>
              ))}
            </div>
          )}
          {names && <p className={FIELD_HINT}>Bricks on {names} talk live with it, in this voice. Stop using it and they are as before.</p>}
        </div>
      )}
      {failure && <Refused>{failure}</Refused>}
      <div className="flex flex-wrap justify-end gap-2">
        {live && (
          <Button variant="outline" className="me-auto h-11 px-5" disabled={busy} onClick={() => void send('DELETE', undefined, 'Universe AI listens and speaks apart again')}>
            Stop using it
          </Button>
        )}
        <Button variant="outline" className="h-11 px-5" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button className="h-11 px-5" disabled={busy || unchanged || !chosen || !voice || !listed?.list || !price} onClick={() => void send('PUT', { providerId: chosen!.providerId, model: chosen!.model, voiceId: voice, ...(price !== model?.price ? { price } : {}) }, 'Universe AI talks live now')}>
          {busy && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}
          Save
        </Button>
      </div>
    </FormSheet>
  );
}
