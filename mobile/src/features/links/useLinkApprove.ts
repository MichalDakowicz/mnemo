import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import { useAuth } from '@/features/auth/AuthProvider';
import { formatLinkCodeInput, linkErrorKind, normalizeLinkCode, toLinkPreview, type LinkErrorKind, type LinkPreview } from '@/lib/appLink';
import { supabase } from '@/lib/supabase';

export type Approved = { app: string; label: string | null; serverUrl: string | null };

type State =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'preview'; code: string; preview: LinkPreview }
  | { phase: 'approving'; code: string; preview: LinkPreview }
  | { phase: 'done'; approved: Approved }
  | { phase: 'error'; kind: LinkErrorKind };

// Matro claims the link a moment after approval; the linked-apps list is refetched a few times meanwhile.
const CLAIM_POLL_SECONDS = [2, 5, 10, 20];

/**
 * The /link page. Two steps, both explicit: `check` previews the code (read-only) and shows who is asking
 * for what; only `approve` binds the link. The code from the URL is previewed on arrival, never approved.
 */
export function useLinkApprove(urlCode: string | null) {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const queryClient = useQueryClient();
  // A malformed URL code is an error, shown as given, never trimmed into a different code.
  const fromUrl = normalizeLinkCode(urlCode);
  const [input, setInput] = useState(fromUrl ?? formatLinkCodeInput(urlCode ?? ''));
  const [state, setState] = useState<State>(() => {
    if (urlCode && !fromUrl) return { phase: 'error', kind: 'invalid_code' };
    return fromUrl ? { phase: 'checking' } : { phase: 'idle' };
  });
  const code = normalizeLinkCode(input);
  // Every check and every edit takes a new sequence number; a preview answers only if it is still the latest
  // and matches the current code. Timers live alongside it so unmount and sign-out clear both together.
  const tracker = useRef({ seq: 0, code, timers: [] as ReturnType<typeof setTimeout>[] });

  const clearTimers = (bag: { timers: ReturnType<typeof setTimeout>[] }) => {
    bag.timers.splice(0).forEach(clearTimeout);
  };

  useEffect(() => {
    tracker.current.code = code;
  }, [code]);

  // Clear pending claim-refetch timers and ignore in-flight requests on unmount or sign-out.
  useEffect(() => {
    const bag = tracker.current;
    return () => {
      bag.seq++;
      clearTimers(bag);
    };
  }, [userId]);

  const preview = async (c: string, id: number) => {
    const { data, error } = await supabase.rpc('link_preview', { p_code: c });
    if (id !== tracker.current.seq || c !== tracker.current.code) return;
    if (error) {
      setState({ phase: 'error', kind: linkErrorKind(error) });
      return;
    }
    setState({ phase: 'preview', code: c, preview: toLinkPreview(data as Parameters<typeof toLinkPreview>[0]) });
  };

  // The URL's code is previewed on arrival (state starts as 'checking'); read-only, binds nothing.
  useEffect(() => {
    if (!fromUrl) return;
    const bag = tracker.current;
    const id = ++bag.seq;
    void preview(fromUrl, id);
    return () => {
      bag.seq++;
    };
  }, [fromUrl]);

  const check = () => {
    if (!code || state.phase === 'checking' || state.phase === 'approving') return;
    setState({ phase: 'checking' });
    void preview(code, ++tracker.current.seq);
  };

  // A second tap in the same frame still sees phase 'preview'; this ref stops it sending a second approve.
  const approving = useRef(false);
  const approve = async () => {
    if (approving.current || state.phase !== 'preview' || state.code !== code) return;
    const { code: c, preview: shown } = state;
    const id = ++tracker.current.seq;
    setState({ phase: 'approving', code: c, preview: shown });
    approving.current = true;
    let reply;
    try {
      reply = await supabase.rpc('link_approve', { p_code: c });
    } finally {
      approving.current = false;
    }
    const { data, error } = reply;
    if (id !== tracker.current.seq) return;
    if (error) {
      setState({ phase: 'error', kind: linkErrorKind(error) });
      return;
    }
    const r = data as { app: string; label: string | null; server_url: string | null };
    clearTimers(tracker.current);
    void queryClient.invalidateQueries({ queryKey: ['app-links'] });
    tracker.current.timers = CLAIM_POLL_SECONDS.map((s) =>
      setTimeout(() => void queryClient.invalidateQueries({ queryKey: ['app-links'] }), s * 1000),
    );
    setState({ phase: 'done', approved: { app: r.app, label: r.label, serverUrl: r.server_url } });
  };

  return {
    input,
    // Editing the code drops any preview and discards a check still in flight: what is approved is what was shown.
    setInput: (raw: string) => {
      if (state.phase === 'approving' || state.phase === 'done') return;
      const next = formatLinkCodeInput(raw);
      tracker.current.seq++;
      tracker.current.code = normalizeLinkCode(next);
      setInput(next);
      // Longer than any code (an overlong paste) stays invalid instead of being shortened.
      setState(next.replace(/-/g, '').length > 8 ? { phase: 'error', kind: 'invalid_code' } : { phase: 'idle' });
    },
    code,
    state,
    /** Approve is offered only for the exact code that was previewed. */
    canApprove: state.phase === 'preview' && state.code === code,
    check,
    approve: () => void approve(),
  };
}
