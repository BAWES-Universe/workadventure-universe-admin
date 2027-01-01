import { artifactRoute } from '@/lib/artifact-http';
import { libraryItemSchema } from '@/lib/library-http';
import { readTeamPicture } from '@/lib/library-service';
export const runtime = 'nodejs';
export const POST = artifactRoute('POST /api/library/items/:id/picture','game',libraryItemSchema,(body,params)=>readTeamPicture(params.id,body.person,body.version));
