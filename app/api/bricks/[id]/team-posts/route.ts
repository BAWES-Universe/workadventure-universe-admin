import { teamEndpoint } from '@/lib/brick-team-api';
import { teamPosts } from '@/lib/brick-team-posts';

export const runtime = 'nodejs';
export const GET = teamEndpoint('play', teamPosts);
export const POST = GET;

export { teamOptions as OPTIONS } from '@/lib/brick-team-api';
