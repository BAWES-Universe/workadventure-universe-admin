import { otherSite } from '@/components/artifact-frame';

describe('what the stopped-page screen offers to open', () => {
  const own = 'https://files.example/page/index.html';

  it('is the front page of the site, with nothing of the address the page tried', () => {
    expect(otherSite('https://name:secret@other.example/path?typed=words#more', own)).toEqual({ name: 'other.example', address: 'https://other.example/' });
  });

  it('is nothing for an address that is no website, or the host of the page itself', () => {
    expect(otherSite('data:text/html,x', own)).toBeNull();
    expect(otherSite('https://files.example/another', own)).toBeNull();
  });
});
