import { ArtifactError } from '@/lib/artifacts';
import { servePrivateFile, type Context, type PrivateFile, type PrivateFileRequest } from '@/lib/artifact-service';
import { serveLibraryFile } from '@/lib/library-service';
import { serveShowcaseFile } from '@/lib/showcase-open';

/**
 * One address shape, /af/<pass>/<version>/<name>, serves three kinds of private file: a "Just you" artifact for its owner
 * (servePrivateFile), a team copy for a member of its Universe (serveLibraryFile) and a members-only Showcase entry
 * (serveShowcaseFile). The passes are kept in different tables, so a pass is looked for in each in turn. Whichever way it ends,
 * a miss is the same plain "not found", so an address tells nothing about what is behind it, or which kind it was.
 */
export async function servePassFile(request: PrivateFileRequest, ctx?: Context): Promise<PrivateFile> {
  for (const serve of [servePrivateFile, serveLibraryFile]) {
    try {
      return await serve(request, ctx);
    } catch (error) {
      if (!(error instanceof ArtifactError && error.code === 'not_found')) throw error;
    }
  }
  return serveShowcaseFile(request, ctx);
}
