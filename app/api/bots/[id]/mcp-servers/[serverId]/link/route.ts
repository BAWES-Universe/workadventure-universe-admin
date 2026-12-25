import { NextRequest } from 'next/server';
import { serviceRoute,json,readBody } from '@/lib/bot-action-api';
import { linkInput, forwardOwnLink } from '@/lib/mcp/orbit-link';

export async function POST(request:NextRequest,{params}:{params:Promise<{id:string;serverId:string}>}) {
  return serviceRoute(request,'contacting the selected App',async()=>{
    const {id,serverId} = await params;
    const body = await readBody(request,linkInput);
    if (body.response) return body.response;
    if (id !== body.data.botId || body.data.serverId !== serverId) return json(request,{code:'refused'},403);
    try {
      const result = await forwardOwnLink(body.data);
      if (!result) return json(request,{code:'refused',error:'This step is on hold. Check the selected connection and access.'},403);
      return json(request,result);
    } catch {
      // Never log a request, address, credential, tool result or raw transport error.
      return json(request,{code:'unavailable',error:'The App could not confirm the result. Check before trying again.'},502);
    }
  });
}
