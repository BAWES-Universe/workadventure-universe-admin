'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { authenticatedFetch } from '@/lib/client-auth';
import type { AiKeySummary } from '@/lib/ai-keys';
import { FormSheet } from '../../components/form-sheet';
import { aiKeyError, aiKeyFailureText } from '../../hooks/use-ai-keys';

/**
 * A new key in place of a saved one, for when its provider stopped accepting it. It stays the same row, so it stays lent and
 * its Bricks stay on it. Nothing is saved until the provider answers with the new key, and neither is ever shown again.
 */
export function ReplaceKey({ target, onClose, onSaved }: { target: AiKeySummary | null; onClose: () => void; onSaved: (key: AiKeySummary) => void }) {
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // A sheet opened for another key starts empty
  useEffect(() => {
    setApiKey('');
    setFailure(null);
  }, [target?.id]);

  async function save() {
    if (!target || busy || apiKey.trim() === '') return;
    setBusy(true);
    setFailure(null);
    try {
      const response = await authenticatedFetch(`/api/me/ai-keys/${encodeURIComponent(target.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: apiKey.trim() }),
      });
      if (!response.ok) {
        const body: { error?: string } = await response.json().catch(() => ({}));
        setFailure(aiKeyError(response.status, body.error));
        return;
      }
      setApiKey('');
      onSaved(target);
    } catch (error) {
      setFailure(aiKeyFailureText(error));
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
      title={target ? `New key for ${target.name}` : 'New key'}
    >
      <p className="text-sm text-muted-foreground">It is checked before it is saved. It stays lent, and its Bricks stay on it.</p>
      {target && (
        <form
          id="ai-key-replace"
          className="grid gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Label htmlFor="ai-key-new-key">API key</Label>
          <Input
            id="ai-key-new-key"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={`Paste a new ${target.kindLabel} key`}
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            className="h-11 rounded-xl"
          />
          {target.last4 && <p className="text-[13px] text-muted-foreground">Takes the place of the one that ends in {target.last4}.</p>}
        </form>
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
        <Button type="submit" form="ai-key-replace" className="h-11 px-5" disabled={busy || apiKey.trim() === ''}>
          {busy ? 'Checking…' : 'Save'}
        </Button>
      </div>
    </FormSheet>
  );
}
