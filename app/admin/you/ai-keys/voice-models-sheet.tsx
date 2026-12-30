'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { authenticatedFetch } from '@/lib/client-auth';
import { lendModelId } from '@/lib/voice-lend-model';
import type { VoiceKeySummary } from '@/lib/voice-keys';
import { VoiceModelPicker } from '../../components/ds/voice-model-picker';
import { FormSheet } from '../../components/form-sheet';
import { pulledBySaving } from './voice-key-text';

/**
 * The models on a voice key (#768): untick one to take it off the key. A universe that may use only models taken off is
 * pulled from the key on Save, so the sheet says so above the button.
 */
export function VoiceModelsSheet({ target, onClose, onSaved }: { target: VoiceKeySummary | null; onClose: () => void; onSaved: (key: VoiceKeySummary) => void }) {
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Each opening starts from the key as it is
  useEffect(() => {
    setPicked(target?.models.map(lendModelId) ?? []);
    setFailure(null);
    // Not on every re-read of the same key: that would undo what was just unticked
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.id]);

  async function save() {
    if (!target) return;
    setBusy(true);
    setFailure(null);
    // The unticked ones are named as taken off: only those stay off when the company's list is read again. A model it added while this
    // was open isn't named either way, so Save keeps it (lib/voice-hidden-models.ts)
    const kept = target.models.filter((model) => picked.includes(lendModelId(model)));
    const takenOff = target.models.map(lendModelId).filter((id) => !picked.includes(id));
    try {
      const response = await authenticatedFetch(`/api/me/voice-keys/${encodeURIComponent(target.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ models: kept, takenOff }),
      });
      const body: { key?: VoiceKeySummary; error?: string } = await response.json().catch(() => ({}));
      if (!response.ok || !body.key) {
        setFailure(response.status === 401 ? 'Sign in again, then try again.' : (body.error ?? 'That didn’t save. Try again.'));
        return;
      }
      onSaved(body.key);
    } catch {
      setFailure('We couldn’t reach Universe. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormSheet
      open={target !== null}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={target ? `Models on ${target.name}` : 'Models'}
    >
      {target && <VoiceModelPicker models={target.models} mode="many" picked={picked} onChange={setPicked} label={`Models on ${target.name}`} />}
      {target &&
        pulledBySaving(target, picked).map((line) => (
          <p key={line.universeId} className="text-sm text-muted-foreground [overflow-wrap:anywhere]" data-testid="models-pull-line">
            {line.text}
          </p>
        ))}
      {failure && (
        <p role="alert" className="text-sm text-[#fca5a5]">
          {failure}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="outline" className="h-11 px-5" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button className="h-11 px-5" disabled={busy || picked.length === 0} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </FormSheet>
  );
}
