import { ruleSource } from '@/lib/house-rules-levels';
import type { HouseRules } from '@/lib/house-rules';

const levels = (universe: HouseRules, world: HouseRules, room: HouseRules) => [
  { level: 'universe' as const, rules: universe },
  { level: 'world' as const, rules: world },
  { level: 'room' as const, rules: room },
];

describe('which level a house rule comes from', () => {
  it('is nothing when no level sets it', () => {
    expect(ruleSource('rings', levels({}, {}, { friendRequests: 'off' }))).toBeUndefined();
  });

  it('is the widest level that turns it off, over any members rule', () => {
    expect(ruleSource('rings', levels({ rings: 'members' }, { rings: 'off' }, { rings: 'off' }))?.level).toBe('world');
    expect(ruleSource('rings', levels({ rings: 'members' }, {}, { rings: 'off' }))?.level).toBe('room');
  });

  it('for members is the world or room over the universe, and the world over its room', () => {
    expect(ruleSource('rings', levels({ rings: 'members' }, {}, {}))?.level).toBe('universe');
    expect(ruleSource('rings', levels({ rings: 'members' }, {}, { rings: 'members' }))?.level).toBe('room');
    expect(ruleSource('friendRequests', levels({}, { friendRequests: 'members' }, { friendRequests: 'members' }))?.level).toBe('world');
  });

  it('for a hidden name is the widest level', () => {
    expect(ruleSource('hideRoomName', levels({ hideRoomName: true }, { hideRoomName: true }, {}))?.level).toBe('universe');
  });
});
