import { useQuery } from '@tanstack/react-query';

import { useAuth } from '@/features/auth/AuthProvider';
import { matroAppUrl, matroWebUrl, pickMatroLink, type LinkLibraryEntry } from '@/lib/appLink';
import { supabase } from '@/lib/supabase';
import type { MediaType } from '@/types/movie';

import { useAppLinks } from './useAppLinks';

/**
 * Where "Watch in Matro" goes for this title, or null (no live Matro link holds it, or the link tables
 * are not there yet). Asks only about the user's live Matro links, by link_id (the table's leading key).
 */
export function useMatroTitleLink(type: MediaType, tmdbId: number) {
  const { user } = useAuth();
  const { links } = useAppLinks();
  const linkIds = links.filter((l) => l.app === 'matro').map((l) => l.id);
  const held = useQuery({
    queryKey: ['app-link-library', user?.id, type, tmdbId, linkIds.join(',')],
    enabled: !!user && linkIds.length > 0,
    queryFn: async (): Promise<LinkLibraryEntry[]> => {
      const { data, error } = await supabase
        .from('app_link_library')
        .select('link_id, tmdb_id, type')
        .in('link_id', linkIds)
        .eq('tmdb_id', tmdbId)
        .eq('type', type);
      if (error) throw error;
      return (data as { link_id: string; tmdb_id: number; type: MediaType }[]).map((r) => ({ linkId: r.link_id, tmdbId: r.tmdb_id, type: r.type }));
    },
  });

  const link = pickMatroLink(links, held.data ?? [], tmdbId, type);
  const webUrl = link ? matroWebUrl(link.serverUrl, type, tmdbId) : null;
  return webUrl ? { webUrl, appUrl: matroAppUrl(type, tmdbId) } : null;
}
