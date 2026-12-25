import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { ensureDefaultBrick } from '@/lib/brick-default';
import { decideExtra, pendingExtraRequests, requestExtra } from '@/lib/extra-gifts';
import { getMeterSettings, saveMeterSettings } from '@/lib/meter';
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
  it('says when it is the limit everyone shares that ran out, and gives nobody more until it is raised',async()=>{
    const before = await prisma.appSetting.findUnique({where:{key:'meter'}});
    try {
      await prisma.usageWait.deleteMany({where:{personId}});
      await holdMonthly(personId,botId,'apps',null,{shared:true});
      const [notice] = (await collectUsageNotices(new Date(),10,10000)).filter(n=>n.userId===tag);
      expect(notice).toMatchObject({type:'held',product:'apps',shared:true});
      await acknowledgeUsage(notice.itemId,notice.waitId);
      // Their own running out later is a different thing, told anew
      await holdMonthly(personId,botId,'apps');
      const [own] = (await collectUsageNotices(new Date(),10,10000)).filter(n=>n.userId===tag);
      expect(own.waitId).not.toBe(notice.waitId);
      expect(own).not.toHaveProperty('shared');

      await saveMeterSettings({appUseCeilingMicros:0,appUseMemberCeilingMicros:1000},personId);
      const {id} = await requestExtra({personId,botId,product:'apps'});
      expect((await pendingExtraRequests()).find(row=>row.id===id)).toMatchObject({shared:true});
      const give = () => decideExtra({actorId:personId,action:'give',requestId:id,product:'apps',commandId:randomUUID()});
      await expect(give()).rejects.toThrow('The limit everyone shares for Apps is used up');
      expect((await collectGiftNotices(new Date(),10,10000)).filter(n=>n.userId===tag)).toEqual([]);

      await saveMeterSettings({appUseCeilingMicros:1_000_000_000},personId);
      expect((await pendingExtraRequests()).find(row=>row.id===id)).not.toHaveProperty('shared');
      expect((await give()).given).toBe(1);
      expect((await getMeterSettings()).appUseMemberCeilingMicros).toBe(1000);
      const [gift] = (await collectGiftNotices(new Date(),10,10000)).filter(n=>n.userId===tag);
      await acknowledgeUsage(gift.itemId,gift.waitId);
      await prisma.$executeRaw`DELETE FROM usage_gift_delivery WHERE gift_id=${gift.itemId}`;
      await prisma.usageWait.deleteMany({where:{personId}});
    } finally {
      if (before) await prisma.appSetting.update({where:{key:'meter'},data:{value:before.value as never}});
      else await prisma.appSetting.deleteMany({where:{key:'meter'}});
    }
  });
  it('tells someone who asked once the shared limit is raised, without giving them anything',async()=>{
    const before = await prisma.appSetting.findUnique({where:{key:'meter'}});
    const told = async () => (await collectGiftNotices(new Date(),10,10000)).filter(n=>n.userId===tag);
    const open = async () => (await pendingExtraRequests()).filter(row=>row.personId===personId && row.product==='apps');
    try {
      await prisma.usageWait.deleteMany({where:{personId}});
      await prisma.meterRequest.deleteMany({where:{personId}});
      // An earlier gift would leave room in their own share
      await prisma.appSetting.deleteMany({where:{key:{startsWith:extraLotPrefix(personId,'apps',new Date())}}});
      await saveMeterSettings({appUseCeilingMicros:0,appUseMemberCeilingMicros:0},personId);
      await holdMonthly(personId,botId,'apps',null,{shared:true,needMicros:1000,limitMicros:0});
      await requestExtra({personId,botId,product:'apps'});
      expect(await told()).toEqual([]);
      // Grants says they will be told only when raising it is all they need: not while their own share is empty too
      expect((await open())[0]).toMatchObject({shared:true});
      expect((await open())[0]).not.toHaveProperty('told');
      await saveMeterSettings({appUseMemberCeilingMicros:1000},personId);
      expect((await open())[0]).toMatchObject({shared:true,told:true});
      // Nor when what they asked about was their own allowance and the shared one ran out afterwards
      await prisma.usageWait.updateMany({where:{personId},data:{shared:false}});
      expect((await open())[0]).toMatchObject({shared:true});
      expect((await open())[0]).not.toHaveProperty('told');
      await prisma.usageWait.updateMany({where:{personId},data:{shared:true}});
      // Nor after the limit was lowered below the one that refused them: raising it back up to that tells nobody
      await prisma.usageWait.updateMany({where:{personId},data:{limitMicros:500}});
      expect((await open())[0]).toMatchObject({shared:true});
      expect((await open())[0]).not.toHaveProperty('told');
      await prisma.usageWait.updateMany({where:{personId},data:{limitMicros:0}});
      await saveMeterSettings({appUseMemberCeilingMicros:0},personId);

      // Raised, but their own share has no room: the admin still has this one to answer
      await saveMeterSettings({appUseCeilingMicros:1_000_000_000},personId);
      expect(await told()).toEqual([]);
      expect(await open()).toHaveLength(1);

      await saveMeterSettings({appUseMemberCeilingMicros:1000},personId);
      const [note] = await told();
      expect(note).toMatchObject({type:'gift',product:'apps'});
      expect(await open()).toEqual([]);
      expect(await prisma.appSetting.count({where:{key:{startsWith:extraLotPrefix(personId,'apps',new Date())}}})).toBe(0);
      expect((await getMeterSettings()).appUseMemberCeilingMicros).toBe(1000);
      await acknowledgeUsage(note.itemId,note.waitId);
      expect(await told()).toEqual([]);
      await prisma.$executeRaw`DELETE FROM usage_gift_delivery WHERE gift_id=${note.itemId}`;
    } finally {
      await prisma.usageWait.deleteMany({where:{personId}});
      if (before) await prisma.appSetting.update({where:{key:'meter'},data:{value:before.value as never}});
      else await prisma.appSetting.deleteMany({where:{key:'meter'}});
    }
  });
  it('counts the step it refused when the shared limit still has a little room, and tells a second run-out again',async()=>{
    const before = await prisma.appSetting.findUnique({where:{key:'meter'}});
    const shared = async () => (await collectUsageNotices(new Date(),10,10000)).filter(n=>n.userId===tag && n.product==='apps');
    try {
      await prisma.usageWait.deleteMany({where:{personId}});
      await prisma.meterRequest.deleteMany({where:{personId}});
      // Room for 1,000: enough for the smallest charge, not for the step that was just refused
      await saveMeterSettings({appUseCeilingMicros:1000,appUseMemberCeilingMicros:1000},personId);
      await holdMonthly(personId,botId,'apps',null,{shared:true,needMicros:2000,limitMicros:1000});
      const [first] = await shared();
      await acknowledgeUsage(first.itemId,first.waitId);
      const {id} = await requestExtra({personId,botId,product:'apps'});
      expect((await pendingExtraRequests()).find(row=>row.id===id)).toMatchObject({shared:true});
      await expect(decideExtra({actorId:personId,action:'give',requestId:id,product:'apps',commandId:randomUUID()}))
        .rejects.toThrow('The limit everyone shares for Apps is used up');

      // Refused again under the same limit: already told
      await holdMonthly(personId,botId,'apps',null,{shared:true,needMicros:2000,limitMicros:1000});
      expect(await shared()).toEqual([]);
      // Raised, used up again: told again
      await holdMonthly(personId,botId,'apps',null,{shared:true,needMicros:2000,limitMicros:1500});
      const [second] = await shared();
      expect(second).toMatchObject({type:'held',shared:true});
      expect(second.waitId).not.toBe(first.waitId);
    } finally {
      await prisma.usageWait.deleteMany({where:{personId}});
      await prisma.meterRequest.deleteMany({where:{personId}});
      if (before) await prisma.appSetting.update({where:{key:'meter'},data:{value:before.value as never}});
      else await prisma.appSetting.deleteMany({where:{key:'meter'}});
    }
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
