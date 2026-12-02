import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { useAuth } from '@/features/auth/AuthProvider';
import { toAppLink, type AppLink, type AppLinkRow } from '@/lib/appLink';
import { supabase } from '@/lib/supabase';

const COLUMNS = 'id, app, label, server_url, created_at, last_used_at, revoked_at';

/**
 * The signed-in user's live app links (RLS: own rows only). Shared by Settings and the title page.
 * Always refetched on mount and on focus: a link appears the moment Matro claims it, outside this app.
 */
export function useAppLinks() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const queryKey = ['app-links', user?.id] as const;

  const query = useQuery({
    queryKey,
    enabled: !!user,
    staleTime: 0,
    refetchOnWindowFocus: true,
    queryFn: async (): Promise<AppLink[]> => {
      const { data, error } = await supabase
        .from('app_links')
        .select(COLUMNS)
        .is('revoked_at', null)
        .order('created_at', { ascending: false });
      if (error) throw error;
      return (data as AppLinkRow[]).map(toAppLink);
    },
  });

  const revoke = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from('app_links').update({ revoked_at: new Date().toISOString() }).eq('id', id);
      if (error) throw error;
    },
    onSuccess: async (_data, id) => {
      // A list fetch that started before the revoke would put the row back when it lands: cancel it first.
      await queryClient.cancelQueries({ queryKey: ['app-links'] });
      queryClient.setQueryData<AppLink[]>(queryKey, (old) => old?.filter((l) => l.id !== id));
      void queryClient.invalidateQueries({ queryKey: ['app-links'] });
      void queryClient.invalidateQueries({ queryKey: ['app-link-library'] });
    },
  });

  return {
    links: query.data ?? [],
    loading: query.isLoading,
    error: query.error,
    revoke: (id: string) => revoke.mutateAsync(id),
    revoking: revoke.isPending,
  };
}
