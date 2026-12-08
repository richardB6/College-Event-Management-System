import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, refreshCsrfToken } from '../lib/api';
import type { AuthUser } from '../lib/types';

interface AuthContextValue {
  user: AuthUser | null;
  isLoading: boolean;
  signIn: (path: string, payload: Record<string, string | number>) => Promise<AuthUser>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const authQuery = useQuery({
    queryKey: ['auth'],
    queryFn: ({ signal }) => api<{ user: AuthUser | null }>('/auth/me', { signal }),
    retry: false,
    staleTime: 30_000,
  });

  const signIn = useCallback(async (path: string, payload: Record<string, string | number>) => {
    const result = await api<{ user: AuthUser }>(path, { method: 'POST', body: JSON.stringify(payload) });
    const accountData = (query: { queryKey: readonly unknown[] }) => query.queryKey[0] !== 'auth';
    await queryClient.cancelQueries({ predicate: accountData });
    queryClient.removeQueries({ predicate: accountData });
    queryClient.setQueryData(['auth'], { user: result.user });
    await refreshCsrfToken();
    return result.user;
  }, [queryClient]);

  const signOut = useCallback(async () => {
    await api<void>('/auth/logout', { method: 'POST' });
    const accountData = (query: { queryKey: readonly unknown[] }) => query.queryKey[0] !== 'auth';
    await queryClient.cancelQueries({ predicate: accountData });
    queryClient.removeQueries({ predicate: accountData });
    queryClient.setQueryData(['auth'], { user: null });
    await refreshCsrfToken();
  }, [queryClient]);

  const value = useMemo<AuthContextValue>(() => ({
    user: authQuery.data?.user ?? null,
    isLoading: authQuery.isLoading,
    signIn,
    signOut,
  }), [authQuery.data?.user, authQuery.isLoading, signIn, signOut]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within AuthProvider.');
  return context;
}
