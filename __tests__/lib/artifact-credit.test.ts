import { artifactCredit, brickCalled } from '@/lib/artifact-labels';

describe('the credit says the Brick is a Brick', () => {
  it('puts "Brick" after the Brick’s name, with or without a person', () => {
    expect(artifactCredit({ makerName: 'Midas', byName: 'Khalid' })).toBe('Khalid with Midas Brick');
    expect(artifactCredit({ makerName: 'Midas', byName: null })).toBe('Midas Brick');
  });

  it('never says it twice for a name that already does', () => {
    for (const name of ['Brick', 'Big Boss Brick', 'BigBossBrick', 'Brick Master', 'Lego Bricks', 'بريك', 'بريك ميداس', 'Midas Brick', 'MyBrick 2', 'A deleted Brick']) {
      expect(brickCalled(name)).toBe(name);
    }
  });

  it('adds it where "brick" is only part of another word', () => {
    expect(brickCalled('Brickell')).toBe('Brickell Brick');
    expect(brickCalled('Kubrick')).toBe('Kubrick Brick');
    expect(brickCalled('Goldbrick')).toBe('Goldbrick Brick');
  });

  it('adds nothing to an empty name', () => {
    expect(brickCalled('  ')).toBe('');
  });
});
