import { ArtifactError } from '@/lib/artifacts';
import { servePrivateFile, type Context, type PrivateFile, type PrivateFileRequest } from '@/lib/artifact-service';
import { serveLibraryFile } from '@/lib/library-service';

/**
 * One address shape, /af/<pass>/<version>/<name>, serves two kinds of private file: a "Just you" artifact for its owner
 * (servePrivateFile) and a team copy for a member of its Universe (serveLibraryFile). The two passes are kept in different
 * tables, so a pass that is not an artifact pass is looked for among the Library's. Whichever way it ends, a miss is the same
 * plain "not found", so an address tells nothing about what is behind it, or which kind it was.
 */
export async function servePassFile(request: PrivateFileRequest, ctx?: Context): Promise<PrivateFile> {
  try {
    return await servePrivateFile(request, ctx);
  } catch (error) {
    if (error instanceof ArtifactError && error.code === 'not_found') return serveLibraryFile(request, ctx);
    throw error;
  }
}
