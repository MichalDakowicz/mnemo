import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Linking from 'expo-linking';

import { decodeLinkReturn, encodeLinkReturn, normalizeLinkCode } from '@/lib/appLink';

const KEY = 'mnemo:link-code';

/**
 * Google sign-in leaves the app (and Android may restart it on return). Before it starts, keep a validated
 * code from the current `mnemo://link?code=` URL for this attempt only; any other sign-in clears it.
 */
export async function rememberLinkCode() {
  try {
    const url = Linking.getLinkingURL();
    const parsed = url ? Linking.parse(url) : null;
    const raw = parsed?.path === 'link' ? parsed.queryParams?.code : null;
    const code = typeof raw === 'string' ? normalizeLinkCode(raw) : null;
    if (code) await AsyncStorage.setItem(KEY, encodeLinkReturn(code, Date.now()));
    else await AsyncStorage.removeItem(KEY);
  } catch {
    // storage unavailable: they land on the library and can reopen the link
  }
}

export async function forgetLinkCode() {
  try {
    await AsyncStorage.removeItem(KEY);
  } catch {
    // storage unavailable
  }
}

/** The remembered code if still fresh and valid; always clears it. */
export async function takeLinkCode(): Promise<string | null> {
  try {
    const code = decodeLinkReturn(await AsyncStorage.getItem(KEY), Date.now());
    await AsyncStorage.removeItem(KEY);
    return code;
  } catch {
    return null;
  }
}
