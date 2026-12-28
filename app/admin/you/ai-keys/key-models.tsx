'use client';

import { useEffect, useState } from 'react';
import { authenticatedFetch } from '@/lib/client-auth';
import type { AiKeySummary } from '@/lib/ai-keys';
import type { KeyModelHealth } from '@/lib/ai-key-model-health';

/** A reply older than this no longer says anything about today. */
const LATELY_MS = 7 * 24 * 60 * 60 * 1000;
/** Rows shown before "Show all": every one that isn't working or replied lately is always shown. */
const SHOWN = 6;

/** "Replied today", "Replied yesterday", "Replied 3 days ago"; null when not in the last 7 days. */
export function repliedText(iso: string | null, now = new Date()): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  if (now.getTime() - at.getTime() >= LATELY_MS) return null;
  const day = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const days = Math.round((day(now) - day(at)) / (24 * 60 * 60 * 1000));
  return days <= 0 ? 'Replied today' : days === 1 ? 'Replied yesterday' : `Replied ${days} days ago`;
}

/** What is said of a model that isn't working: what its Bricks do meanwhile. */
function notWorkingText(key: AiKeySummary): string {
  return key.repliesWith
    ? `${key.kindLabel} doesn’t answer with it. Its Bricks reply with ${key.repliesWith} until it does.`
    : `${key.kindLabel} doesn’t answer with it on this key. Until it answers, Bricks that use it reply with another model on this key, or ${key.ifDown === 'stop' ? 'stop replying' : 'with Universe AI'} if none can.`;
}

/**
 * Every model on a key by name (the AI keys page): the ones not working first, then the ones that replied lately, newest
 * first, then the rest. Shows `fallback` until the names are read, and keeps it if they can't be.
 */
export function KeyModels({ keyItem, fallback }: { keyItem: AiKeySummary; fallback: React.ReactNode }) {
  const [read, setRead] = useState<{ of: string; models: KeyModelHealth[] } | null>(null);
  const [all, setAll] = useState(false);
  // What the rows were read for: once any of it changes, the old rows say nothing
  const of = JSON.stringify([keyItem.id, keyItem.address, keyItem.model, keyItem.modelCount, keyItem.notWorking]);
  // Read again each time the key is (an edit that leaves all of the above as it was may still change the names)
  useEffect(() => {
    let gone = false;
    void authenticatedFetch(`/api/me/ai-keys/${encodeURIComponent(keyItem.id)}/models`)
      .then(async (response) => {
        const body = response.ok ? ((await response.json()) as { models?: KeyModelHealth[] }) : null;
        if (gone) return;
        setRead(Array.isArray(body?.models) && body.models.every((model) => typeof model?.id === 'string') ? { of, models: body.models } : null);
      })
      .catch(() => {
        if (!gone) setRead(null);
      });
    return () => {
      gone = true;
    };
  }, [keyItem, of]);

  const models = read?.of === of ? read.models : null;
  if (!models || models.length === 0) return fallback;
  const rows = models
    .map((model) => ({ ...model, replied: model.notWorking ? null : repliedText(model.answeredAt) }))
    .sort((a, b) => Number(b.notWorking) - Number(a.notWorking) || Number(!!b.replied) - Number(!!a.replied) || (a.replied && b.replied ? b.answeredAt!.localeCompare(a.answeredAt!) : 0) || a.id.localeCompare(b.id));
  const shown = all ? rows : rows.slice(0, Math.max(SHOWN, rows.filter((row) => row.notWorking || row.replied).length));
  return (
    <div className="grid gap-2" data-testid="ai-key-models">
      <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Models</h3>
      <ul className="m-0 grid list-none gap-2.5 p-0">
        {shown.map((row) => (
          <li key={row.id} className="flex gap-2.5" data-testid="ai-key-model">
            <i aria-hidden="true" className={`mt-[7px] h-2 w-2 shrink-0 rounded-full ${row.notWorking ? 'bg-[#F5C451]' : row.replied ? 'bg-[#4ade80]' : 'bg-foreground/30'}`} />
            <div className="min-w-0 [overflow-wrap:anywhere]">
              <p className={`text-[15px] ${row.notWorking ? 'font-semibold text-[#92400E] dark:text-[#F5C451]' : ''}`}>{row.notWorking ? `${row.id} isn’t working` : row.id}</p>
              <p className="text-[13px] text-muted-foreground">{row.notWorking ? notWorkingText(keyItem) : (row.replied ?? (row.pictures ? 'Looks at pictures' : 'Not used lately'))}</p>
            </div>
          </li>
        ))}
      </ul>
      {shown.length < rows.length && (
        <button type="button" onClick={() => setAll(true)} className="orbit-press h-11 w-fit text-sm font-semibold underline underline-offset-4">
          Show all {rows.length} models
        </button>
      )}
    </div>
  );
}
