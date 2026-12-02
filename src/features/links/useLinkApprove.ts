import { useState } from 'react';

import { useQueryClient } from '@tanstack/react-query';

import { formatLinkCodeInput, linkErrorKind, normalizeLinkCode, type LinkErrorKind } from '@/lib/appLink';
import { supabase } from '@/lib/supabase';

export type Approved = { app: string; label: string | null; serverUrl: string | null };

type State =
  | { phase: 'idle' }
  | { phase: 'busy' }
  | { phase: 'done'; approved: Approved }
  | { phase: 'error'; kind: LinkErrorKind };

/** The /link page: the code (from the URL or typed) and the one approve call. Never approves on its own. */
export function useLinkApprove(initialCode: string | null) {
  const queryClient = useQueryClient();
  const [input, setInput] = useState(() => formatLinkCodeInput(initialCode ?? ''));
  const [state, setState] = useState<State>({ phase: 'idle' });
  const code = normalizeLinkCode(input);

  const approve = async () => {
    if (!code || state.phase === 'busy') return;
    setState({ phase: 'busy' });
    const { data, error } = await supabase.rpc('link_approve', { p_code: code });
    if (error) {
      setState({ phase: 'error', kind: linkErrorKind(error) });
      return;
    }
    const r = data as { app: string; label: string | null; server_url: string | null };
    void queryClient.invalidateQueries({ queryKey: ['app-links'] });
    setState({ phase: 'done', approved: { app: r.app, label: r.label, serverUrl: r.server_url } });
  };

  return {
    input,
    setInput: (raw: string) => {
      setInput(formatLinkCodeInput(raw));
      if (state.phase === 'error') setState({ phase: 'idle' });
    },
    code,
    state,
    approve,
  };
}
