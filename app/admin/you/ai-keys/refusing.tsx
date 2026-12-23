'use client';

import { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PickCard, Radio } from '@/components/ui/choice';
import { authenticatedFetch } from '@/lib/client-auth';
import type { AiKeySummary } from '@/lib/ai-keys';
import { AiKeyFailure, aiKeyError, aiKeyFailureText } from '../../hooks/use-ai-keys';
import { FormSheet } from '../../components/form-sheet';
import { ModelCaps } from '../../components/ds/model-caps';
import { names } from './key-text';

/**
 * A key whose provider keeps turning replies down as a request it will not take (key-refused message, 8 Dec 2026): the key is still
 * Working and nothing moves by itself. What shows here is the plain sentence and the two ways out, both buttons the owner presses:
 * pick another model for the Brick, or let that Brick use Universe AI. Both change one Brick, through the route the Brick's owner
 * already uses for it (`PATCH /api/bricks/:id`), so the same checks apply as when they pick on the Brick's page.
 */

/** The Universe AI choice as a Brick's ref (lib/universe-ai.ts; that file reads the database, so it is not imported here). */
const UNIVERSE_AI = 'universe-ai';

/**
 * One Brick: "The model refused the last 3 replies. Pick another model, or let this Brick use Universe AI. Nothing moves unless you press."
 * Several Bricks each have their own run (and may be on different models), so no one count is told for them: "Replies for A and B keep being refused."
 */
export function refusingText(key: Pick<AiKeySummary, 'refusedReplies' | 'bricks'>): string {
  if (key.bricks.length === 0) return `The model refused the last ${Math.min(key.refusedReplies, 99)} replies. Nothing moves by itself: pick another model for the Bricks on this key.`;
  if (key.bricks.length === 1) return `The model refused the last ${Math.min(key.refusedReplies, 99)} replies. Pick another model, or let this Brick use Universe AI. Nothing moves unless you press.`;
  return `Replies for ${names(key.bricks.map((brick) => brick.name))} keep being refused. Pick another model for each, or let any of them use Universe AI. Nothing moves unless you press.`;
}

type Brick = AiKeySummary['bricks'][number];
type ModelList = { status: 'loading' } | { status: 'ready'; models: string[]; facts: Record<string, { tools?: boolean; vision?: boolean }> } | { status: 'typed' } | { status: 'failed'; message: string };

export function RefusingActions({ keyItem, onChanged }: { keyItem: AiKeySummary; onChanged: (message: string) => void }) {
  const [picking, setPicking] = useState<Brick | null>(null);
  const [asking, setAsking] = useState<Brick | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function patch(brick: Brick, change: { aiProviderRef?: string; aiModel: string | null }, done: string) {
    setBusy(true);
    setFailure(null);
    try {
      const response = await authenticatedFetch(`/api/bricks/${encodeURIComponent(brick.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) });
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      if (!response.ok) throw new AiKeyFailure(aiKeyError(response.status, body?.error));
      setPicking(null);
      setAsking(null);
      onChanged(done);
    } catch (error) {
      setFailure(aiKeyFailureText(error));
    } finally {
      setBusy(false);
    }
  }

  if (keyItem.bricks.length === 0) return null;
  const many = keyItem.bricks.length > 1;
  return (
    <div className="grid gap-3" data-testid="ai-key-refusing-actions">
      {keyItem.bricks.map((brick) => (
        <div key={brick.id} className="grid gap-2">
          {many && <strong className="text-sm [overflow-wrap:anywhere]">{brick.name}{brick.model ? ` · ${brick.model}` : ''}</strong>}
          <div className="flex flex-wrap gap-2">
            <Button className="h-11 w-fit rounded-full px-5" onClick={() => {
                setFailure(null);
                setPicking(brick);
              }} data-testid="ai-key-pick-model">
              Pick another model
            </Button>
            <Button variant="outline" className="h-11 w-fit rounded-full px-5" onClick={() => {
                setFailure(null);
                setAsking(brick);
              }} data-testid="ai-key-use-universe-ai">
              Use Universe AI for {many ? brick.name : 'this Brick'}
            </Button>
          </div>
        </div>
      ))}

      <PickAnotherModel
        keyItem={keyItem}
        brick={picking}
        busy={busy}
        failure={failure}
        onClose={() => !busy && setPicking(null)}
        onPick={(brick, model) => void patch(brick, { aiModel: model }, `${brick.name} now replies on ${model}`)}
      />

      <FormSheet open={asking !== null} onOpenChange={(open) => !open && !busy && setAsking(null)} title={asking ? `Let ${asking.name} use Universe AI?` : 'Use Universe AI?'}>
        <p className="text-sm text-muted-foreground">
          {asking?.name} stops using {keyItem.name} and replies on Universe AI from its next message. Its replies then count against Universe AI’s limits and budget, not your key.
          Nothing else changes: {keyItem.name} stays as it is. You can put {asking?.name} back on it from the Brick’s page, and pick its model again there.
        </p>
        {failure && (
          <p role="alert" className="text-sm text-[#fca5a5]">
            {failure}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="outline" className="h-11 px-5" disabled={busy} onClick={() => setAsking(null)}>
            Cancel
          </Button>
          <Button className="h-11 px-5" disabled={busy} onClick={() => asking && void patch(asking, { aiProviderRef: UNIVERSE_AI, aiModel: null }, `${asking.name} now replies on Universe AI`)} data-testid="ai-key-use-universe-ai-confirm">
            {busy ? 'Moving…' : 'Use Universe AI'}
          </Button>
        </div>
      </FormSheet>
    </div>
  );
}

/** The key's own models, without the one that is refusing and without any the provider says call no tools (a Brick always offers them). */
function PickAnotherModel({
  keyItem,
  brick,
  busy,
  failure,
  onClose,
  onPick,
}: {
  keyItem: AiKeySummary;
  brick: Brick | null;
  busy: boolean;
  failure: string | null;
  onClose: () => void;
  onPick: (brick: Brick, model: string) => void;
}) {
  return (
    <FormSheet open={brick !== null} onOpenChange={(next) => !next && onClose()} title={brick ? `Pick another model for ${brick.name}` : 'Pick another model'} description={`The models ${keyItem.name} offers. Only the one you pick changes.`}>
      {/* Mounted only while the sheet is open, so each opening starts on "Loading" and reads the list afresh */}
      {brick && <ModelChoices key={brick.id} keyItem={keyItem} brick={brick} busy={busy} failure={failure} onClose={onClose} onPick={onPick} />}
    </FormSheet>
  );
}

function ModelChoices({ keyItem, brick, busy, failure, onClose, onPick }: { keyItem: AiKeySummary; brick: Brick; busy: boolean; failure: string | null; onClose: () => void; onPick: (brick: Brick, model: string) => void }) {
  const [models, setModels] = useState<ModelList>({ status: 'loading' });
  const [picked, setPicked] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  useEffect(() => {
    let cancelled = false;
    authenticatedFetch(`/api/me/ai-keys/${encodeURIComponent(keyItem.id)}/models`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .then(async (response) => {
        const data = (await response.json().catch(() => ({}))) as { ok?: boolean; models?: string[]; facts?: Record<string, { tools?: boolean; vision?: boolean }>; message?: string; noList?: boolean };
        if (cancelled) return;
        if (data.ok && Array.isArray(data.models)) setModels({ status: 'ready', models: data.models, facts: data.facts ?? {} });
        else if (data.noList) setModels({ status: 'typed' });
        else setModels({ status: 'failed', message: data.message || 'Couldn’t load the models. Close this and try again.' });
      })
      .catch(() => {
        if (!cancelled) setModels({ status: 'failed', message: 'Couldn’t load the models. Close this and try again.' });
      });
    return () => {
      cancelled = true;
    };
  }, [keyItem.id]);

  const choices = useMemo(() => {
    if (models.status !== 'ready') return [];
    const wanted = search.trim().toLowerCase();
    return models.models.filter((id) => id !== brick.model && models.facts[id]?.tools !== false && (!wanted || id.toLowerCase().includes(wanted)));
  }, [models, brick.model, search]);

  return (
    <>
      {models.status === 'loading' && <p className="text-sm text-muted-foreground">Loading the models…</p>}
      {models.status === 'typed' && (
        <p className="text-sm text-muted-foreground">{keyItem.kindLabel} doesn’t list its models, so there is nothing to pick from here. Add the key again with another model, or let {brick.name} use Universe AI.</p>
      )}
      {models.status === 'failed' && (
        <p role="alert" className="text-sm text-[#fca5a5]">
          {models.message}
        </p>
      )}
      {models.status === 'ready' && (
        <div className="grid gap-2">
          <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search models" aria-label="Search models" className="h-11" />
          <div className="grid max-h-[40dvh] gap-1.5 overflow-y-auto" role="radiogroup" aria-label="Models">
            {choices.length === 0 && <p className="text-sm text-muted-foreground">No other model to pick.</p>}
            {choices.slice(0, 100).map((id) => (
              <PickCard key={id} role="radio" picked={picked === id} title={<span className="[overflow-wrap:anywhere]">{id}</span>} indicator={<Radio checked={picked === id} />} onClick={() => setPicked(id)}>
                <ModelCaps facts={models.facts[id]} />
              </PickCard>
            ))}
          </div>
        </div>
      )}
      {failure && (
        <p role="alert" className="text-sm text-[#fca5a5]">
          {failure}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="outline" className="h-11 px-5" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button className="h-11 px-5" disabled={busy || !picked} onClick={() => picked && onPick(brick, picked)} data-testid="ai-key-pick-model-confirm">
          {busy ? 'Saving…' : 'Use this model'}
        </Button>
      </div>
    </>
  );
}
