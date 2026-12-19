import {
  DIRECT_EXECUTION_MICROS, DIRECT_INCLUDED_PER_MONTH, FREE_MANAGED_CALLS_PER_MONTH, FREE_TOOL_CALLS_PER_MONTH,
  HOBBY_INSTANT_MICROS, LISTED_GROUP, MANAGED_ACCOUNTS_INCLUDED, MANAGED_ACCOUNT_MICROS, PREMIUM_GROUP,
  PRO_PLAN_CREDIT_MICROS, PRO_PLAN_FEE_MICROS, RATE_MICROS, SANDBOX_RUN_MICROS, ZDR_ADD_ON_MICROS,
} from '@/lib/composio-rates';
import { instantListedPrices, usdToMicros } from '@/lib/instant/values';

// Existing Instant price-review cadence, shared by both scheduled checks.
export const DRIFT_EVERY_MS = 6 * 60 * 60 * 1000;

// D10, Connecting Apps design review, 18 Dec 2026. These are exclusions, not zero-priced capabilities.
export const unmodelled = {
  decision: 'Apps design reviewers · D10 · 18 Dec 2026',
  items: ['Shared connections', 'Proxy execution', 'Trigger events', 'Sandbox model tokens', 'Other optional add-ons'],
};

const normalized = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');
const names = (values: readonly string[]) => [...new Set(values.map(normalized))].sort().join(',');
const amount = (text: string) => {
  const matches = text.match(/\$\d+(?:\.\d+)?/g);
  return matches?.length === 1 && !/\$\d+\.\d{6}\d*[1-9]/.test(text) ? usdToMicros(matches[0]) : null;
};

function included(text: string) {
  const result = /^([\d,]+)(k)?\s*(?:\/\s*month|included)\b/i.exec(text);
  return result ? Number(result[1].replaceAll(',', '')) * (result[2] ? 1000 : 1) : null;
}

type PlanGroups = { premium: readonly string[]; listed: readonly string[]; instant: { tool: string; listed: string }[] };

/** Read only the named rows and the Pro column. A change of shape is a reason to check, never a new price. */
export function comparePriceTerms(markdown: string, expected: PlanGroups = { premium: PREMIUM_GROUP, listed: LISTED_GROUP, instant: instantListedPrices() }) {
  const lines = markdown.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const issues: string[] = [];
  const compare = (title: string, matches: string[], ok: (line: string) => boolean) => {
    if (matches.length !== 1) issues.push(title + (matches.length ? ' appears more than once.' : ' is missing.'));
    else if (!ok(matches[0])) issues.push(title + ' differs from the dated terms or could not be read.');
  };
  const single = (title: string, pattern: RegExp, micros: number) =>
    compare(title, lines.filter((line) => pattern.test(line)), (line) => amount(line) === micros);
  single('Monthly plan fee', /^###\s+Pro\s*:/i, PRO_PLAN_FEE_MICROS);
  single('Monthly usage credit', /^-\s*\$[\d.]+\s+of included usage credit/i, PRO_PLAN_CREDIT_MICROS);
  single('Initial Instant Apps credit', /^-\s*\$[\d.]+\s+in credits included for Instant/i, HOBBY_INSTANT_MICROS);

  const rows: { label: string; pro: string }[] = [];
  let columns: string[] = [];
  for (const line of lines) {
    if (!line.startsWith('|')) { columns = []; continue; }
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    if (/^(item|feature)$/i.test(cells[0])) { columns = cells; continue; }
    if (columns.length !== cells.length || columns.filter((c) => c === 'Pro').length !== 1) continue;
    rows.push({ label: cells[0], pro: cells[columns.indexOf('Pro')] });
  }
  const reviewed = new Set<string>();
  const row = (title: string, match: RegExp, amountMicros: number | null, allowance?: number, unit = /per call\b/i) => {
    const found = rows.filter(({ label }) => match.test(label)).map(({ label, pro }) => {
      reviewed.add(label);
      return pro;
    });
    compare(title, found, (pro) => (allowance === undefined || included(pro) === allowance) &&
      (amountMicros === null ? !pro.includes('$') : amount(pro) === amountMicros && unit.test(pro)));
  };
  row('Tool call price or allowance', /^Tool calls:/i, RATE_MICROS.own, FREE_TOOL_CALLS_PER_MONTH);
  row('Managed call allowance', /^Tool calls \(all managed/i, null, FREE_MANAGED_CALLS_PER_MONTH);
  row('Managed account price or allowance', /^Connected accounts:/i, MANAGED_ACCOUNT_MICROS, MANAGED_ACCOUNTS_INCLUDED, /per account,\s*once\b/i);
  row('Direct execution price or allowance', /^Direct execution:/i, DIRECT_EXECUTION_MICROS, DIRECT_INCLUDED_PER_MONTH);
  row('Sandbox execution price', /^Sandbox execution:/i, SANDBOX_RUN_MICROS);
  row('Zero data retention price', /^ZDR:/i, ZDR_ADD_ON_MICROS);

  // Alert on new charge types without importing their prices or enabling any option.
  const excluded = /^(?:(?:Polling |Realtime )?Trigger events|Shared connection tool calls|Proxy execute|Sandbox LLM tokens|Advanced white-labeling|Firewall|IP allowlist|BAA)\b/i;
  if (rows.some(({ label, pro }) => /\$\d+(?:\.\d+)?(?:\s|$)/.test(pro) && !reviewed.has(label) && !excluded.test(label))) {
    issues.push('The published plan includes a new priced item. Review it before use.');
  }

  // Check membership as well as amounts. Moving an App between tiers changes its rate.
  const groupRows = lines.filter((line) => /^-\s*(?:from\s+)?\$.*credits per tool call/i.test(line));
  const groups = groupRows.filter((line) => /^-\s*\$/i.test(line) && !/:\s*all other /i.test(line));
  const group = (title: string, members: readonly string[], micros: number) => {
    const found = groups.filter((line) => names(line.slice(line.indexOf(':') + 1).split(',')) === names(members));
    compare(title, found, (line) => amount(line) === micros &&
      included((line.match(/after the\s+([\d,k]+\s+included)/i) ?? [])[1] ?? '') === FREE_MANAGED_CALLS_PER_MONTH);
  };
  const namedGroups = [
    ['Premium App group or price', expected.premium, RATE_MICROS.managed_premium],
    ['Listed App group or price', expected.listed, RATE_MICROS.managed_listed],
  ] as const;
  for (const [title, members, price] of namedGroups) group(title, members, price);
  if (groups.length > namedGroups.length) issues.push('An additional managed App price group needs review.');
  compare('Other managed App price', groupRows.filter((line) => /:\s*all other /i.test(line)), (line) => amount(line) === RATE_MICROS.managed_other);
  compare('Maps starting price', groupRows.filter((line) => /^-\s*from\b/i.test(line) && /\bmaps\b/i.test(line)),
    (line) => amount(line.split(':')[0]) === RATE_MICROS.managed_maps && /first call/i.test(line));

  const instant = lines.filter((line) => line.startsWith('- '));
  const missing = expected.instant.filter(({ tool, listed }) => {
    const key = '(' + tool + '):';
    const matches = instant.filter((line) => line.includes(key));
    return matches.length !== 1 || matches[0].split(key)[1].trim().replace(/\.$/, '') !== listed.replace(/\.$/, '');
  });
  if (missing.length) issues.push('Missing or changed Instant Apps prices (' + missing.length + ').');
  return issues;
}
