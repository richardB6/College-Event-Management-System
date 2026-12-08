import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAuth, AuthProvider } from './AuthContext';
import { api } from '../lib/api';

function SessionControls() {
  const { user, signIn, signOut } = useAuth();
  const registrations = useQuery({
    queryKey: ['student', user?.id, 'registrations'],
    queryFn: ({ signal }) => api('/student/registrations', { signal }),
    enabled: user?.role === 'student',
  });
  return <>
    <span>{user?.full_name ?? user?.email ?? 'Logged out'}</span>
    <span>{registrations.isLoading ? 'Loading registrations' : 'Registrations loaded'}</span>
    <button onClick={() => void signOut()}>Sign out</button>
    <button onClick={() => void signIn('/auth/student/login', { email: 'student-b@gmail.com', password: 'StudentBPass123' })}>Sign in Student B</button>
    <button onClick={() => void signIn('/auth/admin/login', { email: 'admin@gmail.com', password: 'AdminPass123' })}>Sign in administrator</button>
  </>;
}

describe('authentication cache isolation', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('cancels pending private requests and removes account data on logout', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['notifications', 'recent', 'student', 8], { items: ['private'] });
    queryClient.setQueryData(['public', 'clubs', 'student', 8], [{ club_id: 1, is_member: true }]);
    let registrationSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/student/registrations')) {
        registrationSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(new Response('[]', { status: 200 })), 100);
          registrationSignal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new DOMException('The request was aborted.', 'AbortError'));
          }, { once: true });
        });
      }
      if (path.endsWith('/auth/me')) {
        return Promise.resolve(new Response(JSON.stringify({
          user: { id: 8, role: 'student', full_name: 'Student A' },
        }), { status: 200 }));
      }
      if (path.endsWith('/auth/csrf')) {
        return Promise.resolve(new Response(JSON.stringify({ csrfToken: 'test-token' }), { status: 200 }));
      }
      if (path.endsWith('/auth/logout')) return Promise.resolve(new Response(null, { status: 204 }));
      if (path.endsWith('/auth/student/login')) {
        return Promise.resolve(new Response(JSON.stringify({
          user: { id: 9, role: 'student', full_name: 'Student B' },
        }), { status: 200 }));
      }
      if (path.endsWith('/auth/admin/login')) {
        return Promise.resolve(new Response(JSON.stringify({
          user: { id: 99, role: 'admin', email: 'admin@gmail.com' },
        }), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    }));

    render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider><SessionControls /></AuthProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Student A')).toBeInTheDocument();
    await waitFor(() => expect(registrationSignal).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByText('Logged out')).toBeInTheDocument();
    await waitFor(() => expect(registrationSignal?.aborted).toBe(true));
    expect(queryClient.getQueryData(['student', 8, 'registrations'])).toBeUndefined();
    expect(queryClient.getQueryData(['notifications', 'recent', 'student', 8])).toBeUndefined();
    expect(queryClient.getQueryData(['public', 'clubs', 'student', 8])).toBeUndefined();

    queryClient.setQueryData(['student', 9, 'registrations'], [{ event_id: 1 }]);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in Student B' }));
    expect(await screen.findByText('Student B')).toBeInTheDocument();
    expect(queryClient.getQueryData(['student', 9, 'registrations'])).toBeUndefined();

    queryClient.setQueryData(['admin', 'dashboard'], { students: 42 });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in administrator' }));
    expect(await screen.findByText('admin@gmail.com')).toBeInTheDocument();
    expect(queryClient.getQueryData(['admin', 'dashboard'])).toBeUndefined();
  });
});
