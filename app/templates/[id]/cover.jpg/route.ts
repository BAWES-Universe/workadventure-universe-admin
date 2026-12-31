import { image, templatePicture } from '@/lib/discover-cover-image';
import { askedVersion } from '@/lib/public-artifact-page';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export async function GET(request:Request,{params}:{params:Promise<{id:string}>}) {
  const query=new URL(request.url).searchParams;
  const version=askedVersion(query.get('v')??undefined);
  const card=query.get('size')==='card';
  if (version>0) {
    const bytes=await templatePicture((await params).id,version,card).catch(()=>null);
    if (bytes) return image(bytes,card);
  }
  return new Response(null,{status:404,headers:{'Cache-Control':'no-store'}});
}
