import { combineSlotVerdicts, decideVerdict } from '@/lib/decisions/outcome';
import type { NormalizedResult, Verdict } from '@/lib/decisions/types';

const result = (status: NormalizedResult['status'], extra: Partial<NormalizedResult> = {}): NormalizedResult => ({
  status,
  policy: status === 'answered' ? 'pass' : status === 'rejected' ? 'flag' : 'unknown',
  shelf: { choice: null, confidence: null },
  coverage: { text: 'full' },
  uncertainty: null,
  reasonCode: status === 'answered' ? 'clean' : status,
  provider: 'p',
  model: 'm',
  usage: { inputTokens: 1, outputTokens: 1, images: 0, costMicros: 1 },
  latencyMs: 1,
  error: status === 'failed' ? { code: 'provider_down', retryable: true } : null,
  ...extra,
});

describe('verdict rules', () => {
  it('a clean pass is eligible, and carries the shelf the route was sure of', () => {
    expect(decideVerdict({ held: false, primary: result('answered', { shelf: { choice: 'games', confidence: 0.9 } }), fallback: null })).toMatchObject({ kind: 'eligible', shelf: 'games', retry: false });
  });

  it('failure, unsure and rejected are three different outcomes', () => {
    const failed = decideVerdict({ held: false, primary: result('failed'), fallback: null });
    const unsure = decideVerdict({ held: false, primary: result('unsure'), fallback: null });
    const rejected = decideVerdict({ held: false, primary: result('rejected'), fallback: null });
    expect([failed.kind, unsure.kind, rejected.kind]).toEqual(['wait', 'not_listed', 'not_listed']);
    expect(failed.retry).toBe(true);
    expect(unsure).toMatchObject({ reasonCode: 'doubt', retry: false, severity: null });
    expect(rejected).toMatchObject({ severity: 'flag', retry: false });
  });

  it('a failure that cannot be retried says so', () => {
    expect(decideVerdict({ held: false, primary: result('failed', { error: { code: 'no_adapter', retryable: false } }), fallback: null })).toMatchObject({ kind: 'wait', retry: false });
  });

  it('a serious finding is marked severe', () => {
    expect(decideVerdict({ held: false, primary: result('rejected', { policy: 'severe' }), fallback: null }).severity).toBe('severe');
  });

  it('a finding is final: the second model is never able to clear it', () => {
    const verdict = decideVerdict({ held: false, primary: result('rejected'), fallback: result('answered') });
    expect(verdict.kind).toBe('not_listed');
  });

  it('an unsure first answer can be settled by the second model, toward a pass or toward caution', () => {
    expect(decideVerdict({ held: false, primary: result('unsure'), fallback: result('answered') })).toMatchObject({ kind: 'eligible', reasonCode: 'fallback_clean' });
    expect(decideVerdict({ held: false, primary: result('unsure'), fallback: result('rejected', { policy: 'severe' }) })).toMatchObject({ kind: 'not_listed', severity: 'severe' });
    expect(decideVerdict({ held: false, primary: result('unsure'), fallback: result('unsure') })).toMatchObject({ kind: 'not_listed', reasonCode: 'doubt' });
  });

  it('a second model that fails leaves the version waiting, not listed and not refused', () => {
    expect(decideVerdict({ held: false, primary: result('unsure'), fallback: result('failed') })).toMatchObject({ kind: 'wait', reasonCode: 'fallback_failed', retry: true });
  });

  it('nothing a model says can ever make a held version eligible, fallback or not', () => {
    for (const primary of [result('answered'), result('unsure'), result('failed')]) {
      for (const fallback of [null, result('answered')]) expect(decideVerdict({ held: true, primary, fallback }).kind).toBe('not_listed');
    }
    expect(decideVerdict({ held: true, primary: result('answered'), fallback: null }).reasonCode).toBe('held');
  });
});

describe('combining the slots', () => {
  const eligible: Verdict = { kind: 'eligible', reasonCode: 'clean', severity: null, shelf: 'games', retry: false };
  const wait: Verdict = { kind: 'wait', reasonCode: 'provider_down', severity: null, shelf: null, retry: true };
  const refused: Verdict = { kind: 'not_listed', reasonCode: 'policy_flag', severity: 'flag', shelf: null, retry: false };

  it('a text-only version needs the Discover check only', () => {
    expect(combineSlotVerdicts(['text'], { 'discover-check': eligible })).toMatchObject({ kind: 'eligible', shelf: 'games' });
  });

  it('a version with pictures needs a Picture check that passed: without one it waits, and nothing is approved', () => {
    expect(combineSlotVerdicts(['text', 'image'], { 'discover-check': eligible })).toMatchObject({ kind: 'wait', reasonCode: 'picture_check_missing' });
    expect(combineSlotVerdicts(['text', 'image'], { 'discover-check': eligible, 'picture-check': eligible }).kind).toBe('eligible');
  });

  it('one refusal is a refusal whatever the other says, and a wait is a wait', () => {
    expect(combineSlotVerdicts(['text', 'image'], { 'discover-check': eligible, 'picture-check': refused }).kind).toBe('not_listed');
    expect(combineSlotVerdicts(['text', 'image'], { 'discover-check': wait, 'picture-check': eligible }).kind).toBe('wait');
  });

  it('nothing said yet is waiting', () => {
    expect(combineSlotVerdicts(['text'], {})).toMatchObject({ kind: 'wait', reasonCode: 'discover_check_missing' });
  });
});
