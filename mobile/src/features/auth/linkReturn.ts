import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Linking from 'expo-linking';

import { decodeLinkReturn, encodeLinkReturn } from '@/lib/appLink';
import { linkCodeFromUrl } from '@/lib/deepLink';

import { withOAuthStorage } from './oauthAttempt';

const KEY = 'mnemo:link-code';
let ignoredLinkUrl: string | null = null;

function clearLinkUrl(expectedCode?: string) {
  const url = Linking.getLinkingURL();
  const code = linkCodeFromUrl(url);
  if (!code || (expectedCode !== undefined && code !== expectedCode)) return;
  Linking.clearInitialURL();
  // On web the address remains available even after clearing Expo's native cache.
  ignoredLinkUrl = Linking.getLinkingURL() === url ? url : null;
}

/**
 * Google sign-in leaves the app (and Android may restart it on return). Before it starts, keep a validated
 * code from the current `mnemo://link?code=` URL (host or path form) for this attempt only; any other sign-in clears it.
 */
export async function rememberLinkCode(attempt: string) {
  const url = Linking.getLinkingURL();
  const code = url === ignoredLinkUrl ? null : linkCodeFromUrl(url);
  if (url !== ignoredLinkUrl) ignoredLinkUrl = null;
  try {
    await withOAuthStorage(() => code
      ? AsyncStorage.setItem(KEY, encodeLinkReturn(code, Date.now(), attempt))
      : AsyncStorage.removeItem(KEY));
  } catch {
    // storage unavailable: they land on the library and can reopen the link
  }
}

export async function forgetLinkCode(attempt?: string) {
  if (attempt === undefined) clearLinkUrl();
  try {
    await withOAuthStorage(async () => {
      if (attempt !== undefined && !decodeLinkReturn(await AsyncStorage.getItem(KEY), Date.now(), attempt)) return;
      await AsyncStorage.removeItem(KEY);
    });
  } catch {
    // storage unavailable
  }
}

/** Takes the still-valid link code for this OAuth attempt. */
export async function takeLinkCode(attempt: string): Promise<string | null> {
  try {
    return await withOAuthStorage(async () => {
      const code = decodeLinkReturn(await AsyncStorage.getItem(KEY), Date.now(), attempt);
      if (code) {
        clearLinkUrl(code);
        await AsyncStorage.removeItem(KEY);
      }
      return code;
    });
  } catch {
    return null;
  }
}
