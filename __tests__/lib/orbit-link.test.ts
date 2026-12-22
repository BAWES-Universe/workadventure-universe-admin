import { linkInput, readableTools, forwardOwnLink, orbitPolicy } from '@/lib/mcp/orbit-link';
import { prisma } from '@/lib/db';
import { pinnedFetch } from '@/lib/mcp/outbound-guard';
import { selectionForBrick } from '@/lib/app-selection';

jest.mock('@/lib/db', () => ({ prisma: {botMcpServer:{findFirst:jest.fn()}} }));
jest.mock('@/lib/mcp/outbound-guard', () => ({ pinnedFetch:jest.fn() }));
jest.mock('@/lib/mcp/address-consent', () => ({readAddressApproval:jest.fn(async () => ({id:'check'})), addressAccess:()=> 'universe',
  assertApprovedAddress:jest.fn(async () => ({resource:'https://app.example.invalid/mcp'})) }));
jest.mock('@/lib/mcp/oauth-refresh', () => ({}));
jest.mock('@/lib/app-connections', () => ({effectiveServer:(row:unknown)=>row}));
jest.mock('@/lib/app-selection', () => ({selectionForBrick:jest.fn()}));
const base = { botId:'synthetic',serverId:'s',authRevision:'old',message:{jsonrpc:'2.0',id:1,method:'tools/list'} };
it('accepts only supported messages and no caller-supplied credential or destination',()=>{
  expect(linkInput.safeParse(base).success).toBe(true);
  for (const extra of [{headers:{}},{url:'https://example.invalid'},{authConfig:'sample'},{message:{...base.message,method:'custom'}}]) {
    expect(linkInput.safeParse({...base,...extra}).success).toBe(false);
  }
});
it('denies unclassified, changed and unchecked tools',()=>{
  const read = { name:'get',heading:'looksUp',fingerprint:'test',confirmedAt:new Date() };
  expect(readableTools([read,{...read,name:'new',confirmedAt:null},{...read,name:'other',heading:null},{...read,name:'send',heading:'makesNew'}],false)).toEqual(['get']);
  expect(readableTools([read],true)).toEqual([]);
});
it('refuses a stale approval before contacting the App', async()=>{
  (prisma.botMcpServer.findFirst as jest.Mock).mockResolvedValue({id:'s',connectionId:null,tools:[],bot:{roomId:null}});
  expect(await forwardOwnLink(linkInput.parse(base))).toBeNull();
  expect(pinnedFetch).not.toHaveBeenCalled();
});
it('keeps the account revision stable when the tool list is confirmed', async()=>{
  const policy = (policyRevision:number,signInGeneration:number) => orbitPolicy({id:'s',connectionId:null,tools:[],policyRevision,signInGeneration} as unknown as Parameters<typeof orbitPolicy>[0]);
  const initial = (await policy(1,1)).authRevision;
  expect((await policy(2,1)).authRevision).toBe(initial);
  expect((await policy(2,2)).authRevision).not.toBe(initial);
});
it('still lists what an App that gave no answer can do, so it can be seen working again, and runs nothing on it', async()=>{
  const row = {id:'s',connectionId:null,tools:[],bot:{roomId:null},authType:'none',headers:null,policyRevision:1,signInGeneration:1};
  (prisma.botMcpServer.findFirst as jest.Mock).mockResolvedValue(row);
  const {authRevision} = await orbitPolicy(row as unknown as Parameters<typeof orbitPolicy>[0]);
  const route = (failure:string) => (selectionForBrick as jest.Mock).mockResolvedValue({routes:[{serverId:'s',selected:true,failure}]});
  (pinnedFetch as jest.Mock).mockImplementation(async () => new Response('{}',{status:200,headers:{'content-type':'application/json'}}));
  route('offline');
  expect(await forwardOwnLink(linkInput.parse({...base,authRevision}))).toMatchObject({status:200});
  const call = {...base,authRevision,callId:'c',message:{jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'get'}}};
  expect(await forwardOwnLink(linkInput.parse(call))).toBeNull();
  route('refused');
  expect(await forwardOwnLink(linkInput.parse({...base,authRevision}))).toBeNull();
  expect(pinnedFetch).toHaveBeenCalledTimes(1);
});
