import { privateTopic } from '@/lib/brick-friends/private';
// The bot server's copy of the lists is tested with the same sentences
import sentences from '../../fixtures/private-sentences.json';

describe('what a friend may not ask a draft about', () => {
  it('lets everyday questions through', () => {
    expect(sentences.ordinary.filter(text => privateTopic(text))).toEqual([]);
  });
  it.each(['address', 'money', 'health'] as const)('keeps every %s question private', topic => {
    expect(sentences[topic].filter(text => privateTopic(text) !== topic)).toEqual([]);
  });
});
