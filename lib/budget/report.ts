import { recentChanges, type LimitChange } from './changes';
import { canBeToldInChat } from './chat';
import { getWarnSettings } from './check';
import { savedSonioxKey, type FetchLike } from './providers';
import { factsOf, readBudgetState, type LimitRow, type MonthState, type ServiceRow } from './state';
import { levelOf, type Level, type WarnSettings, type WarningFacts } from './values';

/** Everything the Budget page draws, in one answer. */
export interface BudgetReport {
  /** What runs out soon, soonest first. Each says which of the two fixes it takes. */
  running: (WarningFacts & { level: Level; topUpUrl: string | null })[];
  month: MonthState;
  services: ServiceRow[];
  limits: LimitRow[];
  computers: { heldMicros: number; setAsideMicros: number };
  speechSeconds: { used: number; ceiling: number | null };
  warn: WarnSettings;
  listeningKey: { last4: string } | null;
  /** Whether the person looking also gets warnings in their Universe chat. */
  inChat: boolean;
  changes: LimitChange[];
}

export async function budgetReport(options: { now?: Date; fetchImpl?: FetchLike; viewerId?: string } = {}): Promise<BudgetReport> {
  const now = options.now ?? new Date();
  const [state, warn, key, changes, inChat] = await Promise.all([
    readBudgetState({ now, fetchImpl: options.fetchImpl }),
    getWarnSettings(),
    savedSonioxKey(),
    recentChanges(),
    options.viewerId ? canBeToldInChat(options.viewerId) : false,
  ]);
  const running = [...state.services, ...state.limits]
    .flatMap((row) => {
      const level = levelOf(row.outlook, warn);
      return level ? [{ ...factsOf(row, now), level, topUpUrl: 'topUpUrl' in row ? row.topUpUrl : null }] : [];
    })
    .sort((a, b) => (a.out ? -1 : (a.days ?? Infinity)) - (b.out ? -1 : (b.days ?? Infinity)));
  return {
    running,
    month: state.month,
    services: state.services,
    limits: state.limits,
    computers: state.computers,
    speechSeconds: state.speechSeconds,
    warn,
    listeningKey: key ? { last4: key.last4 } : null,
    inChat,
    changes,
  };
}
