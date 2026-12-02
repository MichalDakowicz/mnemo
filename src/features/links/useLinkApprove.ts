import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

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
  const queryClient = useQueryClient();
  // A malformed URL code is an error, not something to trim into a different code.
  const fromUrl = normalizeLinkCode(urlCode);
  const [input, setInput] = useState(fromUrl ?? '');
  const [state, setState] = useState<State>(() => {
    if (urlCode && !fromUrl) return { phase: 'error', kind: 'invalid_code' };
    return fromUrl ? { phase: 'checking' } : { phase: 'idle' };
  });
  const code = normalizeLinkCode(input);

  const preview = async (c: string) => {
    const { data, error } = await supabase.rpc('link_preview', { p_code: c });
    if (error) {
      setState({ phase: 'error', kind: linkErrorKind(error) });
      return;
    }
    setState({ phase: 'preview', code: c, preview: toLinkPreview(data as Parameters<typeof toLinkPreview>[0]) });
  };

  // The URL's code is previewed on arrival (state starts as 'checking'); read-only, binds nothing.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a one-off fetch on arrival; state is set after the await
    if (fromUrl) void preview(fromUrl);
  }, [fromUrl]);

  const check = () => {
    if (!code || state.phase === 'checking' || state.phase === 'approving') return;
    setState({ phase: 'checking' });
    void preview(code);
  };

  const approve = async () => {
    if (state.phase !== 'preview') return;
    const { code: c, preview: shown } = state;
    setState({ phase: 'approving', code: c, preview: shown });
    const { data, error } = await supabase.rpc('link_approve', { p_code: c });
    if (error) {
      setState({ phase: 'error', kind: linkErrorKind(error) });
      return;
    }
    const r = data as { app: string; label: string | null; server_url: string | null };
    for (const s of [0, ...CLAIM_POLL_SECONDS]) {
      setTimeout(() => void queryClient.invalidateQueries({ queryKey: ['app-links'] }), s * 1000);
    }
    setState({ phase: 'done', approved: { app: r.app, label: r.label, serverUrl: r.server_url } });
  };

  return {
    input,
    // Editing the code drops any preview: what is approved is always what was shown.
    setInput: (raw: string) => {
      setInput(formatLinkCodeInput(raw));
      if (state.phase === 'error' || state.phase === 'preview') setState({ phase: 'idle' });
    },
    code,
    state,
    check,
    approve: () => void approve(),
  };
}
