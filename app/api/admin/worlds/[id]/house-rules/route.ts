import { houseRulesHandlers } from '@/lib/house-rules-admin';

export const runtime = 'nodejs';

// GET, PATCH { rings?, friendRequests?, findByName?, hideRoomName? } - this world's house rules, for its admins
export const { GET, PATCH } = houseRulesHandlers('world');
