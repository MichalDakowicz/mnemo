import { QueryClient, focusManager } from '@tanstack/react-query';
import { AppState } from 'react-native';

// Foregrounding the app counts as window focus, so queries with refetchOnWindowFocus refresh on return
// (a Matro link claimed while Mnemo was in the background).
AppState.addEventListener('change', (state) => focusManager.setFocused(state === 'active'));

export const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 60_000 } },
});
