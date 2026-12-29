import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { monthStart, monthEnd, monthKey } from './credit-values';
import type { Tx } from './credit-store';
import { envelopeIn } from './meter-allowance';
import { getMeterSettingsStrict } from './meter';
import { billFrom, readEvent } from './composio-billing';
import { MANAGED_ACCOUNTS_INCLUDED, MANAGED_ACCOUNT_MICROS } from './composio-rates';
import { crossedLevels, sharedView, sources } from './app-funding-values';
import type { appState } from './app-limits';
import type { AppValues } from './app-limit-values';

type State = Awaited<ReturnType<typeof appState>>;

export async function fundingView(tx: Tx, now: Date, state: State, explicit?: Partial<AppValues>) {
  const { plan, version, recommended } = state;
  const active = version.active;
  const month = monthKey(now);
  const period = { gte: monthStart(now), lt: monthEnd(now) };
  const config = (await tx.appSetting.findUnique({ where: { key: 'composio-billing' } }))?.value as { plan?: string; zdrOn?: boolean } | null;
  const events = await tx.meterEvent.findMany({ where: { kind: 'app_use', route: 'app', occurredAt: period },
    select: { costMicros: true, detail: true, occurredAt: true }, orderBy: [{ occurredAt:'asc' },{ id:'asc' }] });
  let quick = 0, keyed = 0;
  const steps = events.flatMap(row => {
    const detail = row.detail as { provider?: string; capExempt?: boolean; providerExposureMicros?: number; listMicros?: number } | null;
    const exempt = detail?.capExempt === true;
    // The Limit books estimated exposure at admission, including pending calls.
    if (!exempt) quick += detail?.providerExposureMicros ?? detail?.listMicros ?? Number(row.costMicros);
    return detail?.provider === 'universe' ? [] : [{ ...readEvent(row), keyed: exempt }];
  });
  const bill = billFrom(steps, { plan: config?.plan === 'hobby' ? 'hobby' : 'pro', zdrOn: config?.zdrOn === true }, month,
    (event, micros) => { if (event.keyed) keyed += micros; });
  const connected = await tx.appConnection.findMany({ where: { source: 'ready_made', connectKind: 'signIn',
    providerConfirmedAt: period, providerAccountId: { not: null } }, distinct: ['providerAccountId'], select: { providerAccountId: true } });
  const accounts = Math.max(0, connected.length - MANAGED_ACCOUNTS_INCLUDED) * MANAGED_ACCOUNT_MICROS;
  const runs = await tx.instantRun.findMany({ where: { createdAt: period, provider: 'composio', state: { not: 'refused' } },
    select: { providerState:true, providerMicros:true, topMicros:true } });
  const instant = runs.reduce((sum, r) => sum + Number(r.providerState === 'settled' && r.providerMicros !== null ? r.providerMicros : r.topMicros), 0);
  const limit = explicit?.appUseCeilingMicros ?? active.appUseCeilingMicros ?? recommended.appUseCeilingMicros;
  const room = sharedView(bill.plan, limit, quick, instant, keyed, accounts);
  const meter = await getMeterSettingsStrict(tx);
  const pool = await envelopeIn(tx, now, meter);
  const computerRoom = Math.max(0, (meter.poolCeilingMicros ?? 0) - pool.totalMicros);
  const credit = sources(plan.due, plan.outstanding, room.appsRoom, computerRoom);
  const alerts = crossedLevels(quick + room.other, room.included, [active.adminWarning!, active.adminFull!]);
  // Every extra occurrence in a receipt group raises its own alert. Do not
  // expose provider identifiers, credentials or tool arguments to the UI.
  const collisions = await tx.$queryRaw<{ at:Date; position:bigint }[]>`
    SELECT at, position FROM (
      SELECT recorded_at AS at, row_number() OVER (PARTITION BY provider, provider_call_id ORDER BY recorded_at,event_id) AS position
      FROM app_use_outcomes WHERE provider_call_id IS NOT NULL
    ) repeated WHERE position > 1 AND at >= ${period.gte} AND at < ${period.lt} ORDER BY at DESC`;
  const patch: Partial<AppValues> = {};
  if (active.appUseCeilingMicros === null) patch.appUseCeilingMicros = limit;
  if (active.appUseMemberCeilingMicros === null) patch.appUseMemberCeilingMicros = recommended.appUseMemberCeilingMicros;
  if (active.instantMonthlyMicros === null) patch.instantMonthlyMicros = recommended.instantMonthlyMicros;
  if (active.rolloutBudgetMicros === null || active.rolloutBudgetMicros < plan.budget) patch.rolloutBudgetMicros = plan.budget;
  if (explicit) {
    for (const key of Object.keys(patch) as (keyof AppValues)[]) delete patch[key];
    Object.assign(patch, explicit);
  }
  const proposal = { month, limit, quick, instant, keyed, accounts, directCalls: bill.directCalls, room, credit, computerRoom,
    unknownComputer: pool.unknownEvents, patch, revision:version.revision, plan, active };
  const token = createHash('sha256').update(JSON.stringify(proposal)).digest('hex');
  const mark = await tx.appSetting.findUnique({ where: { key: 'apps.checked.' + token } });
  return { ...proposal, token, checked: mark?.updatedAt.toISOString() ?? null, alerts,
    collisions: collisions.map(r => ({ at:r.at.toISOString(), position:Number(r.position) })) };
}

export async function recordProposal(tx: Tx, view: Awaited<ReturnType<typeof fundingView>>, actor: string, check: boolean) {
  // An approval is an internal commitment for each source, never a charge to
  // a card or a transfer between balances. The next preview reads fresh usage.
  const row = { month:view.month, token:view.token, actor, at:new Date().toISOString(),
    apps:view.credit.appsGap, computers:view.credit.computerGap, quick:view.room.extra,
    combined:view.credit.combined, offer:view.patch };
  const key = check ? 'apps.checked.' + view.token : 'apps.sponsored.' + view.token;
  await tx.appSetting.create({ data: { key, value:row as Prisma.InputJsonValue, updatedById:actor } });
}
