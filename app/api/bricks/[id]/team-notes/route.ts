import { teamEndpoint } from '@/lib/brick-team-api';
import { teamNotes } from '@/lib/brick-team-notes';

export const runtime = 'nodejs';
export const GET = teamEndpoint('play', teamNotes);
export const POST = GET;

export { teamOptions as OPTIONS } from '@/lib/brick-team-api';
