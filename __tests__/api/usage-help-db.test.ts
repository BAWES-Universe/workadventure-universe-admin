import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { ensureDefaultBrick } from '@/lib/brick-default';
import { decideExtra, requestExtra } from '@/lib/extra-gifts';
import { extraRoom, extraLotPrefix } from '@/lib/extra-room';
import { collectGiftNotices, acknowledgeUsage, collectUsageNotices, holdMonthly } from '@/lib/usage-waits';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('allowance notices and gifts, disposable database', () => {
  const tag = randomUUID();
  let personId:string;
  let botId:string;
  beforeAll(async () => {
    const user = await prisma.user.create({data:{uuid:tag,email:tag+'@example.test',name:'Synthetic'}});
    personId = user.id;
    await prisma.userPreference.create({data:{userId:personId,key:'timeZone',value:'Asia/Kuwait'}});
    botId = (await ensureDefaultBrick(personId)).brick!.id;
  });
  afterAll(async () => {
    if (personId) {
      await prisma.appSetting.deleteMany({where:{updatedById:personId,key:{startsWith:'extra.'}}});
      await prisma.user.deleteMany({where:{id:personId}});
    }
    await prisma.$disconnect();
  });

  it('does not duplicate monthly offers when two calls arrive together',async()=>{
    await Promise.all([holdMonthly(personId,botId,'apps'),holdMonthly(personId,botId,'apps')]);
    await holdMonthly(personId,botId,'instant');
    const notices = (await collectUsageNotices(new Date(),10,10000)).filter(n=>n.userId===tag);
    expect(notices.map(n=>n.product).sort()).toEqual(['apps','instant']);
    for (const n of notices) {
      expect(n.timeZone).toBe('Asia/Kuwait');
      expect(await acknowledgeUsage(n.itemId,n.waitId)).toBe(true);
    }
    expect((await collectUsageNotices(new Date(),10,10000)).filter(n=>n.userId===tag)).toEqual([]);
  });
  it('one request, one decision, one gift and one acknowledgement survive retries',async()=>{
    const ask = () => requestExtra({personId,botId,product:'goals'});
    const requests = await Promise.all([ask(),ask()]);
    expect(requests.filter(r=>r.created)).toHaveLength(1);
    expect(requests[0].id).toBe(requests[1].id);
    const give = {actorId:personId,action:'give' as const,requestId:requests[0].id,product:'goals' as const,commandId:randomUUID()};
    expect((await decideExtra(give)).given).toBe(1);
    expect((await decideExtra(give)).duplicate).toBe(true);
    const now = new Date();
    expect(await extraRoom(prisma,personId,'goals',now)).toBeGreaterThan(0);
    expect(await prisma.appSetting.count({where:{key:{startsWith:extraLotPrefix(personId,'goals',now)}}})).toBe(1);
    const arrivals = (await collectGiftNotices(now,10,10000)).filter(n=>n.userId===tag);
    expect(arrivals).toHaveLength(1);
    expect(arrivals[0]).toMatchObject({type:'gift',product:'goals',brickId:botId});
    const gift = arrivals[0];
    expect(await acknowledgeUsage(gift.itemId,gift.waitId)).toBe(true);
    expect((await collectGiftNotices(new Date(now.getTime()+10001),10,10000)).filter(n=>n.userId===tag)).toEqual([]);
    await prisma.$executeRaw`DELETE FROM usage_gift_delivery WHERE gift_id=${gift.itemId}`;
  });
});
