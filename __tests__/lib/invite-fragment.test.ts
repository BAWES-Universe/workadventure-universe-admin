/** The token of an emailed invitation: handed on after the #, and taken out of anything sent to error reporting. */
import { loginDestination } from '@/lib/resume-path';
import { withoutCredentials } from '@/lib/sentry-credentials';
import { scrubKeyRequest, scrubPrivateAddress } from '@/lib/sentry-private';
import { cleanSentryRequest } from '@/lib/sentry-request';
import { withoutInviteToken } from '@/lib/sentry-scrub';

const token = 'q3Jr8vK1nB7yTzWm4cHs9dLp2aXe6fGu0oIiYyRrTt_';

describe('the invitation token in Orbit’s addresses', () => {
  it('reaches the page asked for from after the sign-in address’s #, and only when a page is asked for', () => {
    expect(loginDestination(`https://orbit.test/admin/login?redirect=%2Fadmin%2Finvitations%2Femail#t=${token}`, null)).toBe(
      `/admin/invitations/email#t=${token}`,
    );
    expect(loginDestination(`https://orbit.test/admin/login#t=${token}`, null)).toBe('/admin');
    expect(loginDestination(`https://orbit.test/admin/login?resume=1#t=${token}`, '/admin/profile')).toBe('/admin/profile');
  });

  it('is removed from what error reporting would send', () => {
    const event = {
      request: { url: `https://orbit.test/admin/login?redirect=x#t=${token}` },
      breadcrumbs: [{ data: { from: `/admin/invitations/email#t=${token}`, to: '/admin' } }],
    };
    const clean = withoutInviteToken(event);
    expect(JSON.stringify(clean)).not.toContain(token);
    expect(clean.breadcrumbs[0].data.to).toBe('/admin');
    expect(withoutInviteToken(event)).not.toBe(event);
    const plain = { request: { url: 'https://orbit.test/admin' } };
    expect(withoutInviteToken(plain)).toBe(plain);
  });

  it('is gone after everything the browser runs over an event, also when the SDK keeps live objects in it', () => {
    const live: Record<string, unknown> = {};
    live.self = live;
    const event = {
      message: `Failed at https://orbit.test/admin/invitations/email#t=${token}`,
      request: { url: `https://orbit.test/admin/login?redirect=x#t=${token}` },
      breadcrumbs: [{ data: { from: `/admin/invitations/email#t=${token}`, to: `/admin/login?next=%2Finvite%23t%3D${token}` } }],
      sdkProcessingMetadata: { live },
    };
    const sent = withoutCredentials(cleanSentryRequest(scrubKeyRequest(scrubPrivateAddress(withoutInviteToken(event)))));
    expect(JSON.stringify({ ...sent, sdkProcessingMetadata: undefined })).not.toContain(token);
  });
});
