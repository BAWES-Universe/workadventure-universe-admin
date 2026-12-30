import { teamEndpoint } from '@/lib/brick-team-api';
import { teamNotes } from '@/lib/brick-team-notes';

export const runtime = 'nodejs';
export const GET = teamEndpoint('service', teamNotes);
export const POST = GET;
