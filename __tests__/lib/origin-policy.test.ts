import { ownOrigin } from '@/lib/origin-policy';

// ownOrigin reads NEXT_PUBLIC_API_URL first, then ADMIN_API_URL: both are controlled here and put back after
const before = { publicApi: process.env.NEXT_PUBLIC_API_URL, admin: process.env.ADMIN_API_URL };
const putBack = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

describe('ownOrigin', () => {
  const req = new Request('https://localhost:3333/api/anything');
  beforeEach(() => {
    delete process.env.NEXT_PUBLIC_API_URL;
    delete process.env.ADMIN_API_URL;
  });
  afterEach(() => {
    putBack('NEXT_PUBLIC_API_URL', before.publicApi);
    putBack('ADMIN_API_URL', before.admin);
  });

  it('uses the first configured address, and the second when the first is not set', () => {
    process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example.test/path';
    process.env.ADMIN_API_URL = 'https://other.example.test';
    expect(ownOrigin(req)).toBe('https://orbit.example.test');
    delete process.env.NEXT_PUBLIC_API_URL;
    expect(ownOrigin(req)).toBe('https://other.example.test');
  });

  it('does not let an address that is not http(s) hide a valid one after it', () => {
    process.env.NEXT_PUBLIC_API_URL = 'not an address';
    process.env.ADMIN_API_URL = 'https://orbit.example.test';
    expect(ownOrigin(req)).toBe('https://orbit.example.test');
    process.env.NEXT_PUBLIC_API_URL = 'ftp://files.example.test';
    expect(ownOrigin(req)).toBe('https://orbit.example.test');
  });

  it('falls back to the request origin only when nothing usable is configured', () => {
    expect(ownOrigin(req)).toBe('https://localhost:3333');
    process.env.NEXT_PUBLIC_API_URL = 'nope';
    process.env.ADMIN_API_URL = 'also nope';
    expect(ownOrigin(req)).toBe('https://localhost:3333');
  });
});
