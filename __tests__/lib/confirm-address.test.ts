import { confirmAddressUrl } from '@/lib/confirm-address';

const link = (origin: string) => `${origin}/flows/-/default/authentication/?next=%2Fif%2Fflow%2Fverify-email%2F`;

describe('confirmAddressUrl', () => {
  const before = process.env.OIDC_ISSUER;
  afterAll(() => {
    if (before === undefined) delete process.env.OIDC_ISSUER;
    else process.env.OIDC_ISSUER = before;
  });

  const given = (issuer: string | undefined) => {
    if (issuer === undefined) delete process.env.OIDC_ISSUER;
    else process.env.OIDC_ISSUER = issuer;
    return confirmAddressUrl();
  };

  it.each([
    ['https://auth.example.test/application/o/universe/', 'https://auth.example.test'],
    ['https://auth.example.test/application/o/universe', 'https://auth.example.test'],
    ['http://localhost:9000/application/o/another-app/', 'http://localhost:9000'],
  ])('points at the sign-in address of %s', (issuer, origin) => {
    expect(given(issuer)).toBe(link(origin));
  });

  it.each([
    undefined,
    '',
    'not an address',
    'auth.example.test/application/o/universe/',
    'https://auth.example.test',
    'https://auth.example.test/application/o/',
    'https://auth.example.test/application/o/universe/extra',
    'https://auth.example.test/realms/universe',
    'https://auth.example.test/sso/application/o/universe/',
    'ftp://auth.example.test/application/o/universe/',
  ])('offers nothing for %s', (issuer) => {
    expect(given(issuer)).toBeNull();
  });
});
