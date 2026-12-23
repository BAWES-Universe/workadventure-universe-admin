/** What the game asks about house rules, on behalf of the person it names: the rules where they are, and whether a ring may go through. */
import { findAccount, loadPeopleSettings } from '@/lib/friends';
import type { RingFrom } from '@/lib/people-settings';
import { effectiveRules, placesAt, reach, strictest, type HouseRules, type Limit, type LimitKind, type Place, type PlaceLevel } from '@/lib/house-rules';
import { ruleSource } from '@/lib/house-rules-levels';

/** The card for the room someone is in. */
export interface HouseRulesHere {
  roomName: string;
  worldName: string;
  universeName: string;
  /**
   * Whose admins the card names: the world's when the world or the room sets the rule, else the universe's. Kept for
   * games from before each rule said its own level.
   */
  setBy: 'universe' | 'world';
  /** Which level each rule comes from; null where there is no such rule. */
  ringsBy: PlaceLevel | null;
  friendRequestsBy: PlaceLevel | null;
  findByNameBy: PlaceLevel | null;
  hideRoomNameBy: PlaceLevel | null;
  rings: Limit | null;
  /** For `members`: the world or universe whose members may. Empty otherwise. */
  ringsMembersOf: string;
  friendRequests: Limit | null;
  friendRequestsMembersOf: string;
  findByNameOff: boolean;
  hideRoomName: boolean;
  /**
   * When only this room holds rings back: who may ring the viewer elsewhere in this world (their own choice). Null when
   * the whole world has a rings rule, when they let nobody ring them, and for a guest.
   */
  elsewhere: Exclude<RingFrom, 'nobody'> | null;
}

/** The narrowest level that asks for membership: the world's members (a world or room rule), else the universe's. */
function membersOf(place: Place, kind: LimitKind, limit: Limit | undefined): string {
  if (limit !== 'members') return '';
  return place.world.rules[kind] === 'members' || place.room.rules[kind] === 'members' ? place.world.name : place.universe.name;
}

/** The rules in this room, or null when it has none. */
export async function houseRulesHere(userUuid: string | null, playUri: string): Promise<HouseRulesHere | null> {
  const place = (await placesAt([playUri])).get(playUri);
  if (!place) return null;
  const rules = effectiveRules(place);
  if (Object.keys(rules).length === 0) return null;

  // The level behind the quiet (the card's first line) names the admins; without a quiet, any level with a rule.
  const near = strictest(place.world.rules, place.room.rules);
  const setBy = (rules.rings === 'off' ? near.rings === 'off' : Object.keys(near).length > 0) ? 'world' : 'universe';

  let elsewhere: HouseRulesHere['elsewhere'] = null;
  if (rules.rings && !strictest(place.universe.rules, place.world.rules).rings && userUuid) {
    const account = await findAccount(userUuid);
    const ringFrom = account ? (await loadPeopleSettings(account.id)).ringFrom : 'nobody';
    if (ringFrom !== 'nobody') elsewhere = ringFrom;
  }

  const levels = (['universe', 'world', 'room'] as const).map((level) => ({ level, rules: place[level].rules }));
  const by = (kind: keyof HouseRules): PlaceLevel | null => ruleSource(kind, levels)?.level ?? null;

  return {
    roomName: place.room.name,
    worldName: place.world.name,
    universeName: place.universe.name,
    setBy,
    ringsBy: by('rings'),
    friendRequestsBy: by('friendRequests'),
    findByNameBy: by('findByName'),
    hideRoomNameBy: by('hideRoomName'),
    rings: rules.rings ?? null,
    ringsMembersOf: membersOf(place, 'rings', rules.rings),
    friendRequests: rules.friendRequests ?? null,
    friendRequestsMembersOf: membersOf(place, 'friendRequests', rules.friendRequests),
    findByNameOff: rules.findByName === 'off',
    hideRoomName: rules.hideRoomName === true,
    elsewhere,
  };
}

/** Whether `actorUuid` (a player or a guest) may ring someone who is in these rooms. */
export async function ringReach(actorUuid: string | null, playUris: string[]): Promise<'ok' | Limit> {
  const actor = actorUuid ? await findAccount(actorUuid) : null;
  return reach('rings', actor?.id ?? null, playUris);
}
