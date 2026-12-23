/** Exact decimal USD -> the same integer micro-dollar unit as Usage. Reject unrepresentable
 * amounts instead of rounding up, down or through a floating-point conversion. */
export function parseLimit(value: unknown): number | null {
  if (typeof value !== 'string' || value.length > String(Number.MAX_SAFE_INTEGER).length + 1) return null;
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,6}))?$/.exec(value);
  if (!match) return null;
  const micros = Number(match[1] + (match[2] ?? '').padEnd(6, '0'));
  return Number.isSafeInteger(micros) && micros > 0 ? micros : null;
}
