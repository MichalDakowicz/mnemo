import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'mnemo:oauth-attempt';
const TTL_MS = 10 * 60_000;

// Linking and WebBrowser can deliver the same callback together. Keep the read and
// removal of an attempt or its linked code together, including during sign-in retries.
let pending: Promise<unknown> = Promise.resolve();
export function withOAuthStorage<T>(run: () => Promise<T>): Promise<T> {
  const result = pending.then(run);
  pending = result.catch(() => {});
  return result;
}

async function readAttempt(): Promise<{ attempt?: string; expiresAt?: number } | null> {
  const raw = await AsyncStorage.getItem(KEY);
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function rememberOAuthAttempt(attempt: string) {
  return withOAuthStorage(() => AsyncStorage.setItem(KEY, JSON.stringify({ attempt, expiresAt: Date.now() + TTL_MS })));
}

export function clearOAuthAttempt(attempt?: string) {
  return withOAuthStorage(async () => {
    if (attempt === undefined || (await readAttempt())?.attempt === attempt) await AsyncStorage.removeItem(KEY);
  });
}

export function claimOAuthAttempt(attempt: string) {
  return withOAuthStorage(async () => {
    const stored = await readAttempt();
    if (stored?.attempt !== attempt) return false;
    await AsyncStorage.removeItem(KEY);
    const remaining = typeof stored.expiresAt === 'number' ? stored.expiresAt - Date.now() : 0;
    return remaining > 0 && remaining <= TTL_MS + 1000;
  });
}
