import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { Notification, Role } from '../lib/types';

export interface RecentNotifications {
  items: Notification[];
  unread: number;
}

export function useRecentNotifications(role: Role | null | undefined, userId: number | undefined, poll = false) {
  const base = role === 'organizer' ? '/organizer' : '/student';
  return useQuery({
    queryKey: ['notifications', 'recent', role, userId],
    queryFn: ({ signal }) => api<RecentNotifications>(`${base}/notifications?limit=100`, { signal }),
    enabled: (role === 'student' || role === 'organizer') && Number.isSafeInteger(userId),
    staleTime: 30_000,
    refetchInterval: poll ? 60_000 : false,
  });
}
