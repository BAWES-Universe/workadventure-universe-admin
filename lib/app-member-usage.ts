import { createHash } from 'node:crypto';
import { extraRoom } from './extra-room';
import { prisma } from './db';
import { lastAppVersion } from './app-limit-history';
import { APP_LIMITS_RECOMMENDED } from './app-limit-values';
import { currentAppResolutions } from './app-use-resolution';
import { monthOf } from './meter-values';
import { getMeterSettingsStrict } from './meter';
import { feeLines, warningLevels } from './app-receipt-lines';
import type { ActivityItem } from './task-receipts';
import type { LineEvent } from './task-receipts-values';

export async function quickAllowance(personId:string, now:Date) {
  return prisma.$transaction(async tx => {
    const {start,end} = monthOf(now);
    const settings = await getMeterSettingsStrict(tx);
    const version = await lastAppVersion(tx,now);
    const level = version?.active.personWarning ?? APP_LIMITS_RECOMMENDED.personWarning;
    const [sum] = await tx.$queryRaw<{ used:bigint; unknown:boolean }[]>`
      SELECT COALESCE(SUM(e.cost_micros),0)::bigint AS used, COUNT(*) FILTER (WHERE e.cost_micros IS NULL) > 0 AS unknown
      FROM meter_events e LEFT JOIN ${currentAppResolutions} r ON r.event_id=e.event_id
      WHERE e.person_key=${'person:' + personId} AND e.pool='chat' AND e.kind='app_use' AND e.route='app'
        AND e.payer_kind='universe' AND COALESCE(e.detail->>'capExempt','false') <> 'true'
        AND e.occurred_at >= ${start} AND e.occurred_at < ${end} AND r.action IS DISTINCT FROM 'release'`;
    const used = Number(sum.used);
    const base = settings.appUseMemberCeilingMicros;
    const total = base === null ? null : base + await extraRoom(tx, personId, 'apps', now);
    const warnings: string[] = [];
    for (const kind of warningLevels(used,total,level)) {
      const key = 'apps.notice.' + createHash('sha256').update(JSON.stringify([personId,start.toISOString(),kind])).digest('hex');
      const {count} = await tx.appSetting.createMany({data:[{key,value:{at:now.toISOString(),kind,level}}],skipDuplicates:true});
      if (count) warnings.push(kind === 'used' ? 'Your quick connect allowance is used up.' : 'Your quick connect allowance reached ' + level + '%.');
    }
    return {totalMicros:total, availableMicros:total === null || sum.unknown ? null : Math.max(0,total-used),
      renewsAt:end.toISOString(), stops:'Quick connect using your allowance pauses. Own connections and quick connect with your key use separate arrangements.', warnings};
  });
}

// An older App invocation without a task association keeps its own stable
// receipt. Never group unrelated work by a name, account or timestamp.
export async function unlinkedUses(personId:string, limit:number):Promise<ActivityItem[]> {
  const rows = await prisma.$queryRaw<(LineEvent & {id:string; at:Date; bot:string; task:string|null})[]>`
    WITH candidates AS (
      SELECT e.id, e.bot_id AS bot, e.detail->>'taskKey' AS task, e.occurred_at AS at, e.route, e.detail, e.cost_micros::float8 AS "costMicros", r.action,
      (past.action='release' AND r.action IS NULL) AS "heldAgain",
      MAX(e.occurred_at) OVER (PARTITION BY e.bot_id, e.detail->>'taskKey', CASE WHEN e.detail->>'taskKey' IS NULL THEN e.id END) AS last_use
    FROM current_meter_events e LEFT JOIN ${currentAppResolutions} r ON r.event_id=e.event_id
    LEFT JOIN app_use_resolutions past ON past.event_id=e.event_id
    WHERE e.kind='app_use' AND e.route <> 'instant' AND e.person_id=${personId}
      AND e.job_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM task_receipts h WHERE h.bot_id=e.bot_id AND h.person_id=e.person_id
        AND (h.task_key=e.detail->>'taskKey' OR (e.detail->>'taskKey' IS NULL AND h.run_id=e.detail->>'runId')))
    ), ranked AS (
      SELECT *, dense_rank() OVER (ORDER BY last_use DESC,bot,task,CASE WHEN task IS NULL THEN id END) AS position FROM candidates
    )
    SELECT * FROM ranked WHERE position <= ${limit} ORDER BY position,at DESC,id DESC`;
  const receipts = new Map<string,ActivityItem>();
  for (const row of rows) {
    const key = JSON.stringify([row.bot,row.task,row.task === null ? row.id : null]);
    const earlier = receipts.get(key);
    if (earlier) {
      earlier.lines.push(...feeLines(row,personId));
      if (!row.action) { earlier.outcome = 'unconfirmed'; earlier.outcomeText = 'Being checked'; }
      else if (earlier.outcome !== 'unconfirmed' && earlier.outcome !== (row.action === 'release' ? 'failed' : 'done')) {
        earlier.outcome = 'partial';
        earlier.outcomeText = 'Partly done';
      }
      continue;
    }
    receipts.set(key,{
    id:'app_' + createHash('sha256').update(key).digest('hex').slice(0,48), at:row.at.toISOString(), title:row.task ? 'Apps for this task' : row.route === 'app' ? 'Quick connect' : 'Own connection',
    state:'done', outcome:row.action === 'settle' ? 'done' : row.action === 'release' ? 'failed' : 'unconfirmed',
    outcomeText:row.action === 'settle' ? 'Confirmed' : row.action === 'release' ? 'Did not finish' : 'Being checked',
    outcomeNote:null, actions:[], spentMicros:null, category:'apps', payer:row.route === 'app' ? 'universe' : 'you',
    payerName:null, paidBy:'See each cost', lines:feeLines(row,personId),
    });
  }
  return [...receipts.values()];
}
