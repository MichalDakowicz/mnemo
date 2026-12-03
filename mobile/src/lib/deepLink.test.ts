import { describe, expect, it } from 'vitest';

import { linkCodeFromUrl, parseAuthCallbackUrl } from './deepLink';

describe('linkCodeFromUrl', () => {
  it('reads the custom-scheme host form and the path forms', () => {
    expect(linkCodeFromUrl('mnemo://link?code=abcd-2345')).toBe('ABCD-2345');
    expect(linkCodeFromUrl('mnemo://LINK?code=abcd-2345')).toBe('ABCD-2345');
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

describe('parseAuthCallbackUrl', () => {
  it('reads the attempt and code in hostname and path forms', () => {
    expect(parseAuthCallbackUrl('mnemo://auth-callback?attempt=nonce&code=abc-123')).toEqual({ attempt: 'nonce', code: 'abc-123', error: null });
    expect(parseAuthCallbackUrl('mnemo:///auth-callback?code=abc-123==&attempt=nonce')?.code).toBe('abc-123==');
    expect(parseAuthCallbackUrl('exp://192.168.1.2:8081/--/auth-callback?code=abc-123')?.attempt).toBeNull();
    expect(parseAuthCallbackUrl('mnemo://auth-callback#attempt=nonce')?.attempt).toBeNull();
  });

  it('distinguishes callback errors from non-callback URLs', () => {
    expect(parseAuthCallbackUrl('mnemo://auth-callback?attempt=nonce&error=access_denied&error_description=User+cancelled')).toEqual({
      attempt: 'nonce',
      code: null,
      error: 'User cancelled',
    });
    expect(parseAuthCallbackUrl('mnemo://auth-callback?attempt=nonce#error=server_error')).toEqual({ attempt: 'nonce', code: null, error: 'server_error' });
    expect(parseAuthCallbackUrl('mnemo://auth-callback')).toEqual({ attempt: null, code: null, error: null });
    expect(parseAuthCallbackUrl('mnemo://link?code=ABCD-2345')).toBeNull();
    expect(parseAuthCallbackUrl(null)).toBeNull();
  });
});
