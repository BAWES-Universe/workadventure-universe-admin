import {
  artifactLimits,
  brickLimits,
  codeJobLimits,
  computerAllowanceLimit,
  fairUsageLimits,
  fileLimits,
  instantLimits,
  moneyLimits,
  replyLimits,
  shown,
  voiceServerLimits,
  type CodeJobLimitViews,
  type InstantLimitViews,
  type Limit,
} from './limits';
import { appLimitRows, computerSharedRows, speechRows, type MeterSettings } from './spending-limits';
import { FAIR_USAGE_RECOMMENDED, type ServerLimits } from '@/lib/bot-limit-values';
import type { VoiceLimits } from '@/lib/voice-limit-values';
import type { LimitChange } from '@/lib/budget/changes';
import type { WarnSettings } from '@/lib/budget/values';

/** One line of the Changes list: a limit, what it was and what it is now, in the words the Limits page uses. */
export interface ChangeLine {
  key: string;
  label: string;
  from: string;
  to: string;
  at: string;
  by: string | null;
}

const plain = (id: string, label: string, value: number | boolean, unit: string): Limit => ({
  id,
  label,
  hint: '',
  unit,
  value: Number(value),
  recommended: -1,
  options: typeof value === 'boolean' ? [{ value: Number(value), label: value ? 'On' : 'Off', meaning: '' }] : [],
});

/** The rows the Limits page would draw from one saved setting. */
function rowsOf(setting: LimitChange['setting'], values: unknown): Limit[] {
  if (setting === 'bot-limits') {
    const v = values as ServerLimits;
    return [...replyLimits(v.universeAi), ...artifactLimits(v.artifacts), plain('guard', 'Say when nothing was saved', v.guard, ''), ...fileLimits(v.files), ...fairUsageLimits(v.fairUsage), ...brickLimits(v.bricks)];
  }
  if (setting === 'voice-limits') return voiceServerLimits(values as VoiceLimits, FAIR_USAGE_RECOMMENDED);
  if (setting === 'instant-limits') return instantLimits(values as InstantLimitViews);
  if (setting === 'code-job-limits') return codeJobLimits(values as CodeJobLimitViews);
  if (setting === 'budget-warnings') {
    const v = values as WarnSettings;
    return [plain('warnDays', 'Warn before something runs out', v.warnDays, 'days'), plain('urgentDays', 'Warn again before something runs out', v.urgentDays, 'days')];
  }
  const meter = values as MeterSettings;
  return [computerAllowanceLimit(meter.memberAllowanceMicros ?? null), ...moneyLimits(meter), ...appLimitRows(meter, null), ...computerSharedRows(meter), ...speechRows(meter, null)];
}

/** Every limit that differs between before and after, newest save first. A save that changed nothing anyone sees gives no line. */
export function changeLines(changes: LimitChange[]): ChangeLine[] {
  return changes.flatMap((change) => {
    const before = new Map(rowsOf(change.setting, change.before).map((row) => [row.id, shown(row)]));
    return rowsOf(change.setting, change.after).flatMap((row) => {
      const from = before.get(row.id);
      const to = shown(row);
      return from === undefined || from === to ? [] : [{ key: `${change.id}:${row.id}`, label: row.label, from, to, at: change.at, by: change.by }];
    });
  });
}
