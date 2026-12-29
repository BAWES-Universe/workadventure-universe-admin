import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from './db';
import { TIME_ZONE_KEY, firstDue, hasHours, isTimeZone, nextDue, readCadence, withinHours, type Cadence } from './brick-item-time';
import type { HeldNotice, ItemKind } from './brick-items';
import { monthOf } from './meter-values';
import type { ExtraProduct } from './extra-gifts';

type Tx = Prisma.TransactionClient;
type Entry = { due: string; kind: string; cadence: Cadence | null; zone: string };
type Wait = {
  id: string; item_id: string; person_id: string; bot_id: string; kind: ItemKind;
  product: ExtraProduct; zone: string; resumes_at: Date; ended_at: Date | null;
  occurrences: Record<string,Entry>; shared: boolean;
};

export function routineTitle(entries: Entry[]): string {
  if (entries.length > 1) return 'Your routines';
  const {cadence,kind} = entries[0] ?? {};
  const rhythm = cadence?.type === 'every' && cadence.minutes === 60 ? 'hourly ' :
    cadence?.type === 'daily' && cadence.days.length === 1 ? 'weekly ' :
    cadence?.type === 'daily' ? 'daily ' : '';
  return 'Your ' + rhythm + (kind === 'watch' || kind === 'goal' ? kind : 'routine');
}

// Count scheduled occurrences, never polling attempts. The return time itself
// is a real run. Use the scheduler for calendar days across clock changes.
export function skippedRuns(entries: Entry[], end: Date) {
  return entries.reduce((total, entry) => {
    const {cadence,zone} = entry;
    let due: Date | null = new Date(entry.due);
    if (due >= end) return total;
    // Round the clock, the runs are evenly spaced. A check that keeps to hours is stepped through: its nights are not runs
    if (cadence?.type === 'every' && !hasHours(cadence)) {
      const next = nextDue(cadence,zone,due,due);
      return total + (next ? Math.ceil((end.getTime()-due.getTime())/(next.getTime()-due.getTime())) : 1);
    }
    let count = 0;
    while (due && due < end) {
      count++;
      due = cadence ? nextDue(cadence,zone,due,due) : null;
    }
    return total + count;
  },0);
}

type WaitingItem = {id:string; kind:string; cadence:unknown; timeZone:string; botId:string; ownerId:string};
export async function holdRoutine(tx:Tx, item:WaitingItem, due:Date, resumes:Date, now:Date) {
  const entry: Entry = {due:due.toISOString(),kind:item.kind,cadence:readCadence(item.cadence),zone:item.timeZone};
  await recordWait(tx,item.ownerId,item.botId,'goals',now,resumes,item.timeZone,item.id,item.kind,{[item.id]:entry});
}

async function recordWait(tx:Tx,personId:string,botId:string,product:ExtraProduct,now:Date,resumes:Date,zone:string,
    itemId:string=randomUUID(),kind='schedule',items:Record<string,Entry>={},stop:Stop={shared:false}) {
  const {shared,needMicros=null,limitMicros=null}=stop;
  // The partial unique index arbitrates across Bricks. Keep the FIRST due
  // time for each distinct routine. Never copy its text into the outbox.
  if (resumes <= now) return;
  await tx.$executeRaw`UPDATE usage_waits SET ended_at=resumes_at, ended_by='reset'
    WHERE person_id=${personId} AND product=${product} AND ended_at IS NULL AND resumes_at<=${now}`;
  // Running out of your own and everyone's running out are two different things to be told: a new wait, so a new notice
  await tx.$executeRaw`UPDATE usage_waits SET ended_at=${now}, ended_by='reset'
    WHERE person_id=${personId} AND product=${product} AND ended_at IS NULL AND shared<>${shared}`;
  // A limit that was raised and has run out again is a new time they ran out: it is told again
  await tx.$executeRaw`UPDATE usage_waits SET ended_at=${now}, ended_by='reset'
    WHERE person_id=${personId} AND product=${product} AND ended_at IS NULL AND limit_micros<${limitMicros}::bigint`;
  await tx.$executeRaw`INSERT INTO usage_waits(id,person_id,product,bot_id,item_id,kind,zone,started_at,resumes_at,occurrences,shared,need_micros,limit_micros)
    VALUES (${randomUUID()},${personId},${product},${botId},${itemId},${kind},${zone},${now},${resumes},${JSON.stringify(items)}::jsonb,${shared},${needMicros}::bigint,${limitMicros}::bigint)
    ON CONFLICT (person_id,product) WHERE ended_at IS NULL DO UPDATE
    SET occurrences=EXCLUDED.occurrences || usage_waits.occurrences, resumes_at=EXCLUDED.resumes_at,
      need_micros=LEAST(usage_waits.need_micros,EXCLUDED.need_micros)
    WHERE NOT (usage_waits.occurrences @> EXCLUDED.occurrences) OR usage_waits.resumes_at<>EXCLUDED.resumes_at
      OR EXCLUDED.need_micros<usage_waits.need_micros`;
}

export async function endUsageWait(tx:Tx,personId:string|string[],product:ExtraProduct,reason:'asked'|'gift'|'reset'|'removed',at:Date) {
  // Asking acknowledges the prompt. Keep counting any missed runs for the
  // single recovery summary even if the owner asks before the grant arrives.
  if (reason==='asked') {
    await tx.$executeRaw`UPDATE usage_waits SET told_at=COALESCE(told_at,${at})
      WHERE person_id=ANY(${Array.isArray(personId) ? personId : [personId]}::text[]) AND product=${product} AND ended_at IS NULL`;
    return;
  }
  await tx.$executeRaw`UPDATE usage_waits SET ended_at=LEAST(${at},resumes_at), ended_by=${reason}
    WHERE person_id=ANY(${Array.isArray(personId) ? personId : [personId]}::text[]) AND product=${product} AND ended_at IS NULL`;
}

async function zoneFor(personId:string) {
  const pref = await prisma.userPreference.findUnique({where:{userId_key:{userId:personId,key:TIME_ZONE_KEY}},select:{value:true}});
  return typeof pref?.value === 'string' && isTimeZone(pref.value) ? pref.value : 'UTC';
}

/** Which limit refused, for an App step: everyone's or their own, what the step needed and the limit as it stood. */
type Stop = {shared:boolean; needMicros?:number|null; limitMicros?:number|null};

export async function holdMonthly(personId:string,botId:string,product:'instant'|'apps',renewsAt?:string|null,stop?:Stop) {
  const now = new Date();
  const until = renewsAt ? new Date(renewsAt) : monthOf(now).end;
  try {
    const zone = await zoneFor(personId);
    await prisma.$transaction(tx=>recordWait(tx,personId,botId,product,now,until,zone,undefined,undefined,undefined,stop));
    return true;
  } catch {
    // A notice delivery problem can never make a refused execution run.
    console.error('[Apps] Could not queue the allowance notice');
    return false;
  }
}

async function recipient(personId:string,botId:string|null) {
  const where = {ownerId:personId,roomId:null,enabled:true,deletedAt:null};
  const select = {id:true,owner:{select:{uuid:true,matrixChatId:true}}} as const;
  const bot = (botId && await prisma.bot.findFirst({where:{...where,id:botId},select})) ||
    await prisma.bot.findFirst({where,select,orderBy:{createdAt:'asc'}});
  if (!bot?.owner) return null;
  return {brickId:bot.id,userId:bot.owner.uuid,matrixUserId:bot.owner.matrixChatId};
}

// A check that keeps to hours is not spoken about outside them. A wait with anything else in it is told at once
const quiet = (entries: Entry[], now: Date) => entries.length > 0 &&
  entries.every(({cadence,zone}) => !!cadence && hasHours(cadence) && !withinHours(cadence,zone,now));

/** One check that keeps to hours carries on inside them, and that is the time it is told. */
function carriesOn(entries: Entry[], back: Date) {
  const {cadence,zone} = entries.length === 1 ? entries[0] : {} as Partial<Entry>;
  if (!cadence || !zone || !hasHours(cadence) || withinHours(cadence,zone,back)) return back;
  return firstDue(cadence,zone,back) ?? back;
}

// A stable wait ID also gives the Matrix transaction its retry key. Held and
// back-to-normal are distinct deliveries. Leases reuse the scheduler retry.
export async function collectUsageNotices(now:Date,limit:number,retry:number,kinds?:readonly ItemKind[]):Promise<HeldNotice[]> {
  const cutoff = new Date(now.getTime()-retry);
  const scope = kinds ? Prisma.sql`AND kind IN (${Prisma.join([...kinds])})` : Prisma.empty;
  const rows = await prisma.$transaction(async tx=>{
    await tx.$executeRaw`UPDATE usage_waits SET ended_at=resumes_at, ended_by='reset'
      WHERE resumes_at<=${now} AND ended_at IS NULL`;
    const owed = Prisma.sql`((ended_at IS NULL AND told_at IS NULL AND (offered_at IS NULL OR offered_at<=${cutoff}))
          OR (product='goals' AND ended_at IS NOT NULL AND ended_by IN ('reset','gift') AND offered_at IS NOT NULL
            AND back_told_at IS NULL AND (back_offered_at IS NULL OR back_offered_at<=${cutoff})))
          ${scope}`;
    // Those kept back for their hours are left out before the page is cut, so they never keep a later one from being told
    const waiting = await tx.$queryRaw<{id:string; occurrences:Record<string,Entry>}[]>(Prisma.sql`
      SELECT id, occurrences FROM usage_waits WHERE ${owed} ORDER BY COALESCE(ended_at,started_at),id`);
    const ids = waiting.filter(row => !quiet(Object.values(row.occurrences),now)).slice(0,limit).map(row => row.id);
    if (!ids.length) return [];
    return tx.$queryRaw<Wait[]>(Prisma.sql`
      WITH due AS (
        SELECT id FROM usage_waits
        WHERE id IN (${Prisma.join(ids)}) AND ${owed}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE usage_waits w SET offered_at=CASE WHEN ended_at IS NULL THEN ${now} ELSE offered_at END,
        back_offered_at=CASE WHEN ended_at IS NOT NULL THEN ${now} ELSE back_offered_at END
      FROM due WHERE w.id=due.id RETURNING w.*`);
  });
  const notices:HeldNotice[]=[];
  for (const row of rows) {
    const target = await recipient(row.person_id,row.bot_id);
    if (!target) continue;
    const entries = Object.values(row.occurrences);
    const type = row.ended_at ? 'back' : 'held';
    notices.push({...target,itemId:row.item_id,kind:row.kind,words:routineTitle(entries),timeZone:row.zone,
      resumesAt:carriesOn(entries,row.resumes_at).toISOString(),waitId:type+'.'+row.id,type,product:row.product,
      ...(row.shared && type === 'held' ? {shared:true} : {}),
      ...(row.ended_at ? {skipped:skippedRuns(entries,row.ended_at)} : {})});
  }
  return notices;
}

export async function collectGiftNotices(now:Date,limit:number,retry:number):Promise<HeldNotice[]> {
  const {answerRaisedShared,pendingGiftAlerts} = await import('./extra-gifts');
  // A failure here never holds up the gifts already made
  await answerRaisedShared(now).catch(() => console.error('[Apps] Could not check for a raised shared limit'));
  const out:HeldNotice[]=[];
  for (const gift of await pendingGiftAlerts(limit,new Date(now.getTime()-retry))) {
    const target = await recipient(gift.personId,gift.botId);
    if (!target) continue;
    const claimed = await prisma.$executeRaw`INSERT INTO usage_gift_delivery(gift_id,offered_at)
      VALUES (${gift.id},${now}) ON CONFLICT (gift_id) DO UPDATE SET offered_at=EXCLUDED.offered_at
      WHERE usage_gift_delivery.offered_at<=${new Date(now.getTime()-retry)}`;
    if (claimed) out.push({...target,itemId:gift.id,waitId:'gift',kind:'schedule',type:'gift',product:gift.product,
      words:'Your routine',timeZone:await zoneFor(gift.personId),resumesAt:gift.at});
  }
  return out;
}

export async function acknowledgeUsage(itemId:string,waitId:string) {
  if (waitId === 'gift') {
    const {markGiftTold} = await import('./extra-gifts');
    await markGiftTold(itemId);
    return true;
  }
  const match = /^(held|back)\.([\da-f-]+)$/.exec(waitId);
  if (!match) return null;
  const count = match[1]==='held'
    ? await prisma.$executeRaw`UPDATE usage_waits SET told_at=NOW() WHERE id=${match[2]} AND item_id=${itemId}
      AND offered_at IS NOT NULL AND told_at IS NULL AND ended_at IS NULL`
    : await prisma.$executeRaw`UPDATE usage_waits SET back_told_at=NOW() WHERE id=${match[2]} AND item_id=${itemId}
      AND back_offered_at IS NOT NULL AND back_told_at IS NULL AND ended_at IS NOT NULL`;
  return count===1;
}
