import type { MeterBasis } from '@/lib/meter-values';

// The App account, the connector and model usage can have three different payers.
// Keep the identity with the grant snapshot, even if the connection is later removed.
export type AppPayer =
  | { kind: 'person'; personId: string }
  | { kind: 'universe'; universeId?: string }
  | { kind: 'unknown' | 'none' };

export const platform = { kind: 'universe' } as const;
export const unknownPayer = { kind: 'unknown' } as const;
export const personPayer = (id: string | null): AppPayer => id ? { kind: 'person', personId: id } : unknownPayer;

export function fee(payer: AppPayer, micros: number | null, basis: MeterBasis) {
  return { payer, micros, basis };
}

// A tool invocation does not tell us which model key paid for the surrounding
// conversation. Only the model_call event can establish this or its amount.
const modelUse = { ...fee(unknownPayer, null, 'unknown'), source: 'model_call' };

export function ownFees(credential: AppPayer, payer: AppPayer) {
  return {
    credential,
    fees: {
      connector: fee({ kind: 'none' }, 0, 'measured'),
      app: fee(payer, null, payer.kind === 'unknown' ? 'unknown' : 'paid_by_other'),
      provider: fee(unknownPayer, null, 'unknown'),
      model: modelUse,
    },
  };
}

export function hostedFees(credential: AppPayer, exposure: number | null, basis: MeterBasis, app = fee(unknownPayer, null, 'unknown')) {
  return {
    credential,
    fees: { app, provider: fee(platform, exposure, exposure === null ? 'unknown' : basis), model: modelUse },
  };
}
