import { safeReturnUrl } from '@/lib/app-adapter/return-url';

// ownOrigin reads NEXT_PUBLIC_API_URL first, then ADMIN_API_URL (a developer's .env.local can set either): each case sets or deletes both, and both are put back after
const putBack = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

describe('safeReturnUrl', () => {
  const before = { cors: process.env.CORS_ALLOWED_ORIGINS, admin: process.env.ADMIN_API_URL, publicApi: process.env.NEXT_PUBLIC_API_URL };
  beforeEach(() => {
    delete process.env.ADMIN_API_URL;
    delete process.env.NEXT_PUBLIC_API_URL;
  });
  afterEach(() => {
    putBack('CORS_ALLOWED_ORIGINS', before.cors);
    putBack('ADMIN_API_URL', before.admin);
    putBack('NEXT_PUBLIC_API_URL', before.publicApi);
  });
  const req = new Request('http://localhost:3000/api/me/apps/ready-made');

  it('allows an origin from a list written with spaces after the commas', () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://play.example.test, https://other.example.test ,';
    expect(safeReturnUrl(req, 'https://other.example.test/x')).toBe('https://other.example.test/x');
    expect(safeReturnUrl(req, 'https://play.example.test/y')).toBe('https://play.example.test/y');
  });

  it('never sends the person to an origin that is not listed, and falls back to the first listed origin trimmed', () => {
    process.env.CORS_ALLOWED_ORIGINS = ' https://play.example.test , https://other.example.test';
    expect(safeReturnUrl(req, 'https://evil.test/x')).toBe('https://play.example.test/admin/apps');
  });

  it('falls back to this site when nothing is listed', () => {
    delete process.env.CORS_ALLOWED_ORIGINS;
    expect(safeReturnUrl(req, 'https://evil.test/x')).toBe('http://localhost:3000/admin/apps');
  });
});

describe('safeReturnUrl behind the proxy', () => {
  const before = { admin: process.env.ADMIN_API_URL, publicApi: process.env.NEXT_PUBLIC_API_URL, cors: process.env.CORS_ALLOWED_ORIGINS };
  afterEach(() => {
    putBack('ADMIN_API_URL', before.admin);
    putBack('NEXT_PUBLIC_API_URL', before.publicApi);
    putBack('CORS_ALLOWED_ORIGINS', before.cors);
  });

  it('treats Orbit’s public address as this site, not the address the server listens on', () => {
    delete process.env.NEXT_PUBLIC_API_URL;
    process.env.ADMIN_API_URL = 'https://orbit.example.test';
    delete process.env.CORS_ALLOWED_ORIGINS;
    const req = new Request('https://localhost:3333/api/me/apps/ready-made');
    // An opener that differs from the fallback ('/admin/apps'), so the test fails if the opener is rejected and replaced by the fallback
    const opener = 'https://orbit.example.test/admin/bots/b1?tab=apps';
    expect(safeReturnUrl(req, opener)).toBe(opener);
    expect(safeReturnUrl(req, 'https://evil.test/x')).toBe('https://orbit.example.test/admin/apps');
  });
});
