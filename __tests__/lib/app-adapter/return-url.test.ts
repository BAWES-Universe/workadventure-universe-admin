import { safeReturnUrl } from '@/lib/app-adapter/return-url';

describe('safeReturnUrl', () => {
  const before = process.env.CORS_ALLOWED_ORIGINS;
  afterEach(() => {
    if (before === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = before;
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
  const before = { admin: process.env.ADMIN_API_URL, cors: process.env.CORS_ALLOWED_ORIGINS };
  afterEach(() => {
    if (before.admin === undefined) delete process.env.ADMIN_API_URL;
    else process.env.ADMIN_API_URL = before.admin;
    if (before.cors === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = before.cors;
  });

  it('treats Orbit’s public address as this site, not the address the server listens on', () => {
    process.env.ADMIN_API_URL = 'https://orbit.example.test';
    delete process.env.CORS_ALLOWED_ORIGINS;
    const req = new Request('https://localhost:3333/api/me/apps/ready-made');
    expect(safeReturnUrl(req, 'https://orbit.example.test/admin/apps')).toBe('https://orbit.example.test/admin/apps');
    expect(safeReturnUrl(req, 'https://evil.test/x')).toBe('https://orbit.example.test/admin/apps');
  });
});
