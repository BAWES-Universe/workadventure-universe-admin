import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/discover/measure/route';
import { POST as postTemplateUse } from '@/app/api/brick-templates/[id]/use/route';
import { discoverDetail } from '@/lib/discover-browse';
import { makeBrickFromTemplate } from '@/lib/brick-template-use';
import { recordArtifact } from '@/lib/artifact-analytics/record';
import { recordStar } from '@/lib/discover-measure';

jest.mock('@/lib/artifact-analytics/record', () => ({
  ...jest.requireActual('@/lib/artifact-analytics/record'),
  afterAction: (work: () => Promise<void>) => { void work().catch(() => undefined); },
  recordArtifact: jest.fn(() => Promise.resolve()),
}));
jest.mock('@/lib/discover-browse', () => ({ discoverDetail: jest.fn() }));
jest.mock('@/lib/brick-api', () => ({
  brickOwner: async () => ({userId:'sara'}),
  brickJson: (_req: unknown, body: unknown, status: number) => Response.json(body, {status}),
}));
jest.mock('@/lib/brick-template-use', () => ({
  fromTemplateSchema: { safeParse: () => ({success:true,data:{}}) },
  makeBrickFromTemplate: jest.fn(),
}));

const listingId = randomUUID();
const subjectId = randomUUID();
const detail = { kind:'artifact' as const, subjectId, version:4 };
const viewer = { person: {signedIn:false}, inChat:false };
const request = (body: unknown) => new NextRequest('https://orbit.example.test/api/discover/measure', {
  method:'POST', body: JSON.stringify(body), headers:{authorization:'Bearer local-fixture', 'sec-gpc':'1'},
});
const saved = process.env.ADMIN_API_TOKEN;
beforeEach(() => { jest.clearAllMocks(); process.env.ADMIN_API_TOKEN='local-fixture'; });
afterAll(() => { if (saved === undefined) delete process.env.ADMIN_API_TOKEN; else process.env.ADMIN_API_TOKEN=saved; });

it('resolves the listed version server-side and works when recording rejects', async () => {
  (discoverDetail as jest.Mock).mockResolvedValue({item:{...detail,title:'Friday Arcade'}});
  (recordArtifact as jest.Mock).mockRejectedValueOnce(new Error('offline'));
  const response = await POST(request({viewer,listingId,action:'open'}));
  expect(response.status).toBe(200);
  expect(discoverDetail).toHaveBeenCalledWith(listingId,null);
  expect(recordArtifact).toHaveBeenCalledWith({ name:'discover_activity', action:'open', kind:'artifact', artifactId:subjectId,version:4 },null,expect.any(Number),true);
});
it.each([
  ['nothing about the browser', {}, true],
  ['that it checked', { 'x-artifact-privacy': 'allowed' }, false],
  ['that it checked, with an opt-out too', { 'x-artifact-privacy': 'allowed', dnt: '1' }, true],
] as const)('exports a game server\'s visit only when it says %s allows it', async (_, headers, private_) => {
  (discoverDetail as jest.Mock).mockResolvedValue({item:{...detail,title:'Friday Arcade'}});
  await POST(new NextRequest('https://orbit.example.test/api/discover/measure', {
    method:'POST', body: JSON.stringify({viewer,listingId,action:'open'}), headers:{authorization:'Bearer local-fixture', ...headers},
  }));
  expect(recordArtifact).toHaveBeenCalledWith(expect.objectContaining({ action:'open' }),null,expect.any(Number),private_);
});
it.each([{action:'star'}, {action:'made'}, {action:'impression',title:'Orbit Rally'}])('refuses client completion and extra fields %o', async body => {
  expect((await POST(request({viewer,listingId,...body}))).status).toBe(400);
  expect(recordArtifact).not.toHaveBeenCalled();
});
it('counts a server-confirmed save without exposing the user to the event payload', () => {
  recordStar(detail,'sara',new Headers({dnt:'1'}));
  expect(recordArtifact).toHaveBeenCalledWith({ name:'discover_activity',action:'star',kind:'artifact',artifactId:subjectId,version:4 },'sara',expect.any(Number),true);
});
it('counts only completed template uses and keeps the committed version', async () => {
  const call = () => postTemplateUse(request({}),{params:Promise.resolve({id:subjectId})});
  (makeBrickFromTemplate as jest.Mock).mockResolvedValueOnce({ok:false,status:404,error:'Not found'});
  expect((await call()).status).toBe(404);
  expect(recordArtifact).not.toHaveBeenCalled();
  (makeBrickFromTemplate as jest.Mock).mockResolvedValueOnce({ok:true,madeFrom:{version:7,templateName:'Sketchbook'}});
  expect((await call()).status).toBe(201);
  expect(recordArtifact).toHaveBeenCalledWith({name:'discover_activity',kind:'brick_template',action:'made',artifactId:subjectId,version:7},'sara',expect.any(Number),true);
});
