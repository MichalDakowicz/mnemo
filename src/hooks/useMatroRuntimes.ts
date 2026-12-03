import { useQuery } from '@tanstack/react-query';

import { useAuth } from '@/features/auth/AuthProvider';
import type { MatroRuntimeRow } from '@/lib/matroRuntime';
import { supabase } from '@/lib/supabase';

const NONE: MatroRuntimeRow[] = [];

/**
 * Lengths the user's live Matro links sent with their libraries (RLS: own, unrevoked links only).
 * Empty on any error, e.g. before the minutes column exists: TMDB's runtime then stands.
 */
export function useMatroRuntimes(): MatroRuntimeRow[] {
  const { user } = useAuth();
  const query = useQuery({
    queryKey: ['app-link-library', user?.id, 'minutes'],
    enabled: !!user,
    staleTime: 5 * 60 * 1000,
    // shortcut: PostgREST's row cap (1000 by default) bounds this; page it if a Matro library outgrows that
    queryFn: async (): Promise<MatroRuntimeRow[]> => {
      const { data, error } = await supabase.from('app_link_library').select('tmdb_id, type, minutes').not('minutes', 'is', null);
      if (error) throw error;
      return data as MatroRuntimeRow[];
    },
    retry: false,
  });
  return query.data ?? NONE;
}
