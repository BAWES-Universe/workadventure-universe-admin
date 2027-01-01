import { prisma } from '@/lib/db';
import { readServerLimits } from '@/lib/bot-limit-values';
import { readVoiceLimits } from '@/lib/voice-limit-values';
import { readMeterSettings } from '@/lib/meter-values';
import { instantLimitViews, readInstantLimits } from '@/lib/instant/values';
import { codeJobLimitViews, readCodeJobLimits } from '@/lib/workbench/values';
import { readWarnSettings } from './values';

/**
 * Who changed a limit, and when. Every saved change is written down by the database itself (the trigger in the migration), so no way of
 * saving a limit can be missed. Here each one is turned into what the Limits page would have shown before and after; the page then says
 * each line that differs in that page's own words.
 */

export const CHANGE_SETTINGS = ['meter', 'bot-limits', 'voice-limits', 'instant-limits', 'code-job-limits', 'budget-warnings'] as const;
export type ChangeSetting = (typeof CHANGE_SETTINGS)[number];

/** How many saves are looked back over for the page. */
export const CHANGES_SHOWN = 100;

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** A saved value as the screen reads it. Nothing saved reads as what applied then: the recommended values, or empty. */
export function screenValues(setting: ChangeSetting, saved: unknown, at: Date): unknown {
  if (setting === 'bot-limits') return readServerLimits(saved);
  if (setting === 'voice-limits') return readVoiceLimits(record(saved).limits);
  if (setting === 'instant-limits') return instantLimitViews(readInstantLimits(saved));
  if (setting === 'code-job-limits') return codeJobLimitViews(readCodeJobLimits(saved));
  if (setting === 'budget-warnings') return readWarnSettings(saved);
  return readMeterSettings(saved, at);
}

export interface LimitChange {
  id: string;
  at: string;
  /** Null when Universe made it itself, or the person is gone. */
  by: string | null;
  setting: ChangeSetting;
  before: unknown;
  after: unknown;
}

export async function recentChanges(take = CHANGES_SHOWN): Promise<LimitChange[]> {
  const rows = await prisma.budgetChange.findMany({ orderBy: [{ changedAt: 'desc' }, { id: 'desc' }], take });
  const ids = [...new Set(rows.flatMap((row) => (row.changedById ? [row.changedById] : [])))];
  const people = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } }) : [];
  const names = new Map(people.map((person) => [person.id, person.name || person.email]));
  return rows.flatMap((row) => {
    const setting = CHANGE_SETTINGS.find((key) => key === row.settingKey);
    if (!setting) return [];
    return [
      {
        id: row.id,
        at: row.changedAt.toISOString(),
        by: (row.changedById && names.get(row.changedById)) || null,
        setting,
        before: screenValues(setting, row.oldValue, row.changedAt),
        after: screenValues(setting, row.newValue, row.changedAt),
      },
    ];
  });
}
