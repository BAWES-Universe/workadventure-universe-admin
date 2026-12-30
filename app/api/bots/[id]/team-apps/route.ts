import { teamEndpoint } from '@/lib/brick-team-api';
import { teamApps } from '@/lib/brick-team-apps';

export const runtime = 'nodejs';
export const GET = teamEndpoint('service', teamApps);
export const POST = teamEndpoint('service', teamApps);
