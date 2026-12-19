import { fundingView, recordProposal } from './app-funding';
import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { APP_LIMIT_PREFIX, lastAppVersion } from './app-limit-history';
import { APP_LIMITS_RECOMMENDED, appKeys, proposeLimits, type AppValues, type AppVersion } from './app-limit-values';
import { issuancePlan } from './app-issuance';
import { getFundingAccount, PLATFORM_ACCOUNT_ID } from './credit-funding';
import { saveInstantMonthly } from './credit-rules';
import { currentRules, lockAll, lockOfRules, lockOfAccount, LOCK_METER_SETTINGS, type Tx } from './credit-store';
import { readMeterSettings } from './meter-values';

export async function appState(tx: Tx, now: Date) {
  const raw = readMeterSettings((await tx.appSetting.findUnique({ where: { key: 'meter' } }))?.value);
  const account = await getFundingAccount(PLATFORM_ACCOUNT_ID, tx);
  const grant = (await currentRules(tx, { categoryId: 'instant_apps', now })).find(r => r.programKind === 'default');
  const version: AppVersion = (await lastAppVersion(tx, now)) ?? {
    revision: 0, at: now.toISOString(), actor: '', changes: [], pending: [], funding: [], accountBudget: account?.budgetMicros != null,
    active: { ...APP_LIMITS_RECOMMENDED, appUseMemberCeilingMicros: raw.appUseMemberCeilingMicros,
      appUseCeilingMicros: raw.appUseCeilingMicros, appUseMicros: raw.appUseMicros,
      instantMonthlyMicros: grant?.schedule === 'monthly' && grant.recipient.kind === 'all' ? grant.amount : null,
      rolloutBudgetMicros: account?.budgetMicros ?? raw.rolloutBudgetMicros },
  };
  const plan = await issuancePlan(tx, now, version.active.instantMonthlyMicros === null ? APP_LIMITS_RECOMMENDED.instantMonthlyMicros : undefined);
  const recommended = { ...APP_LIMITS_RECOMMENDED, rolloutBudgetMicros: plan.budget };
  return { version, recommended, plan, rollout: version.accountBudget ? raw.rolloutBudgetMicros : version.active.rolloutBudgetMicros };
}

export async function appendAppVersion(tx: Tx, next: AppVersion, actor: string, now: Date) {
  const grant = next.changes.find(c => c.key === 'instantMonthlyMicros');
  if (grant) await saveInstantMonthly(tx, grant.after!, new Date(grant.effective), actor, now);
  await tx.appSetting.create({ data: { key: APP_LIMIT_PREFIX + String(next.revision).padStart(16,'0'),
    updatedById: actor, value: { ...next, actor } as unknown as Prisma.InputJsonValue } });
}

export const lockAppLimits = (tx: Tx) => lockAll(tx, [lockOfAccount(PLATFORM_ACCOUNT_ID), lockOfRules('instant_apps'), lockOfRules('computers'), LOCK_METER_SETTINGS]);
export async function readAppLimits(explicit?: Partial<AppValues>) {
  return prisma.$transaction(async tx => {
    const now = new Date();
    const state = await appState(tx, now);
    if (explicit) proposeLimits(state.version, explicit, now);
    if (explicit?.instantMonthlyMicros != null && explicit.instantMonthlyMicros > (state.version.active.instantMonthlyMicros ?? 0)) {
      state.plan = await issuancePlan(tx, now, explicit.instantMonthlyMicros);
    }
    const card = await fundingView(tx, now, state, explicit);
    const rows = await tx.appSetting.findMany({ where: { key: { startsWith: APP_LIMIT_PREFIX } }, orderBy: { key: 'desc' }, take: 20 });
    return { ...state, card, history: rows.map(row => row.value as unknown as AppVersion) };
  }, { isolationLevel: 'RepeatableRead', timeout: 30000 });
}

export async function changeAppLimits(input: { revision: number; patch: Partial<AppValues>; token: string; action: 'check' | 'approve'; custom: boolean }, actor: string) {
  if (!input?.patch || typeof input.patch !== 'object' || Array.isArray(input.patch)
    || !Object.keys(input.patch).every(key => appKeys.some(k => k === key))) throw new Error('Invalid patch');
  await prisma.$transaction(async tx => {
    await lockAppLimits(tx);
    const now = new Date();
    const state = await appState(tx, now);
    if (input.revision !== state.version.revision) throw new Error('Stale version');
    if (input.custom && input.patch.instantMonthlyMicros != null && input.patch.instantMonthlyMicros > (state.version.active.instantMonthlyMicros ?? 0)) {
      state.plan = await issuancePlan(tx, now, input.patch.instantMonthlyMicros);
    }
    const card = await fundingView(tx, now, state, input.custom ? input.patch : undefined);
    if (card.token !== input.token) throw new Error('The funding or eligibility changed.');
    if (input.action === 'check') return recordProposal(tx, card, actor, true);
    if (input.action !== 'approve') throw new Error('Invalid action');
    const next = Object.keys(card.patch).length ? proposeLimits(state.version, card.patch, now) : null;
    if (!next || next.funding.length) {
      if (!card.checked || card.unknownComputer || (card.room.hobby && card.limit > 0)) throw new Error('Verify funding first');
      if ((card.patch.rolloutBudgetMicros ?? state.version.active.rolloutBudgetMicros ?? 0) < state.plan.budget) throw new Error('Not everyone is covered');
      await recordProposal(tx, card, actor, false);
    }
    if (next) await appendAppVersion(tx, next, actor, now);
  }, { isolationLevel: 'Serializable', timeout: 30000 });
}
