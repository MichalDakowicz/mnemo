import { describe, expect, it } from 'vitest';

import { linkCodeFromUrl, oauthCodeFromUrl } from './deepLink';

describe('linkCodeFromUrl', () => {
  it('reads the custom-scheme host form and the path forms', () => {
    expect(linkCodeFromUrl('mnemo://link?code=abcd-2345')).toBe('ABCD-2345');
    expect(linkCodeFromUrl('mnemo://link/?code=ABCD2345')).toBe('ABCD-2345');
    expect(linkCodeFromUrl('mnemo:///link?code=ABCD-2345')).toBe('ABCD-2345');
    expect(linkCodeFromUrl('https://log-mnemo.web.app/link?code=ABCD-2345')).toBe('ABCD-2345');
    expect(linkCodeFromUrl('exp://192.168.1.2:8081/--/link?code=ABCD-2345&x=1#frag')).toBe('ABCD-2345');
    expect(linkCodeFromUrl('mnemo://link?code=ABCD%2D2345')).toBe('ABCD-2345');
  });
  it('rejects other routes and invalid codes', () => {
    expect(linkCodeFromUrl('mnemo://settings?code=ABCD-2345')).toBeNull();
    expect(linkCodeFromUrl('mnemo://link?code=ABCD-2345-XYZ')).toBeNull();
    expect(linkCodeFromUrl('mnemo://link')).toBeNull();
    expect(linkCodeFromUrl('not a url')).toBeNull();
    expect(linkCodeFromUrl(null)).toBeNull();
  });
});

describe('oauthCodeFromUrl', () => {
  it('reads the auth-callback code', () => {
    expect(oauthCodeFromUrl('mnemo://auth-callback?code=abc-123')).toBe('abc-123');
    expect(oauthCodeFromUrl('mnemo://auth-callback')).toBeNull();
    expect(oauthCodeFromUrl('mnemo://link?code=abc')).toBeNull();
  });
});
