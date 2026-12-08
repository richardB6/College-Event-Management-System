import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../auth/AuthContext';
import { ToastProvider } from '../components/ui';
import { AdminEventsPage, AdminStudentDetailPage } from './AdminPages';

describe('admin student profile', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows legacy student details when the creation timestamp is missing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      student: {
        student_id: 121,
        usn: null,
        email: null,
        fname: 'Legacy',
        lname: 'Student',
        full_name: 'Legacy Student',
        year: 4,
        branch: 'CSE',
        department_code: 'CSE',
        department_name: 'Computer Science and Engineering',
        account_status: 'active',
        has_account: false,
        created_at: null,
      },
      club_memberships: [{ club_id: 7, club_name: 'Legacy Club', status: 'active', joined_at: null, designation: 'member' }],
      registrations: [{
        reg_id: 19,
        event_id: 4,
        event_name: 'Legacy Event',
        club_name: 'Legacy Club',
        registered_at: null,
        start_time: '10:00',
        end_date: '2099-06-15',
        end_time: '11:00',
        entry_fee: 0,
      }],
      waitlist_history: [{ action: 'joined', position: 1, created_at: null, event_name: 'Legacy Event', event_id: 4 }],
      activity: [{
        type: 'account.created',
        created_at: null,
        resource_type: 'student',
        resource_id: '121',
        details: null,
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/admin/students/121']}>
          <Routes>
            <Route path="/admin/students/:studentId" element={<AdminStudentDetailPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findAllByRole('heading', { name: 'Legacy Student' })).toHaveLength(2);
    expect(screen.getByText('Created: Not recorded')).toBeInTheDocument();
    expect(screen.getByText('account created')).toBeInTheDocument();
    expect(screen.getAllByText('Not recorded')).toHaveLength(3);
  });

  describe('admin event capacity editing', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('displays occupied seats and prevents a capacity below that count', async () => {
      const event = {
        event_id: 1,
        event_name: 'Campus Workshop',
        description: '',
        category: 'Workshop',
        organizer: 'Coding Club',
        organizer_id: null,
        event_date: '2099-06-15',
        start_time: '10:00',
        end_date: '2099-06-15',
        end_time: '11:00',
        timezone: 'Asia/Kolkata',
        location: 'Main Hall',
        club_id: 1,
        club_name: 'Coding Club',
        entry_fee: 0,
        capacity: 10,
        confirmed_count: 3,
        available_slots: 7,
        waitlist_count: 2,
        registration_opens_at: null,
        registration_closes_at: null,
        status: 'published',
        lifecycle_status: 'registration_open',
      };
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const path = String(input);
        const payload = path.endsWith('/auth/me')
          ? { user: { id: 99, role: 'admin', email: 'admin@gmail.com' } }
          : path.includes('/admin/events')
            ? { items: [event], page: 1, limit: 25, total: 1 }
            : path.includes('/admin/clubs')
              ? { items: [{ club_id: 1, club_name: 'Coding Club' }], page: 1, limit: 100, total: 1 }
              : path.endsWith('/admin/organizers')
                ? []
                : {};
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }));

      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AuthProvider><ToastProvider><AdminEventsPage /></ToastProvider></AuthProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );

      fireEvent.click(await screen.findByRole('button', { name: 'Edit Campus Workshop' }));
      const dialog = await screen.findByRole('dialog');
      const capacity = within(dialog).getByText('Maximum participants').closest('label')!.querySelector('input')!;
      expect(screen.getByText('3 seats are currently occupied.')).toBeInTheDocument();

      fireEvent.change(capacity, { target: { value: '2' } });
      expect(await screen.findByText('Capacity cannot be lower than 3 because 3 seats are already occupied.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();

      fireEvent.change(capacity, { target: { value: '3' } });
      await waitFor(() => expect(screen.queryByText(/Capacity cannot be lower/)).not.toBeInTheDocument());
      expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
    });
  });
});
