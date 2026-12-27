import { publishLine, type OwnedArtifact } from '@/app/admin/components/your-artifacts';

/** What a row of Your artifacts says about who sees it (Publish round 2): the words of the game's window, never a version number. */
const row = (over: Partial<OwnedArtifact>): OwnedArtifact => ({ id: 'a', title: 'Summer meetup', kind: 'page', makerName: 'Scout', version: 5, openScope: 'link', updatedAt: '2026-12-08T09:40:00Z', ...over });

describe('publishLine', () => {
  it('says Just you for a private one', () => {
    expect(publishLine(row({ openScope: 'me' }))).toBe('Just you');
  });

  it('says nothing for one shared only with its chat', () => {
    expect(publishLine(row({ openScope: 'chat' }))).toBeNull();
  });

  it('says Every change goes live for an older page whose link shows every change', () => {
    expect(publishLine(row({ followsLatest: true, published: null }))).toBe('Every change goes live');
  });

  it('says Not published for a link nobody can open yet, or that was unpublished', () => {
    expect(publishLine(row({ published: null }))).toBe('Not published');
    expect(publishLine(row({ openScope: 'public' }))).toBe('Not published');
  });

  it('says Published, and Unpublished changes beside it when the latest is newer than what was published', () => {
    expect(publishLine(row({ published: { version: 5, at: '2026-12-08T09:12:00Z' } }))).toBe('Published');
    expect(publishLine(row({ published: { version: 3, at: '2026-12-08T09:12:00Z' } }))).toBe('Published · Unpublished changes');
  });
});
