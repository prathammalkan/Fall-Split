import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddExpensePage } from './AddExpensePage';
import { CacheKey, clearAllCaches, writeCache } from '../../lib/pageCache';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  user: { id: 'current-user' },
  profile: {
    id: 'current-user',
    username: 'current',
    display_name: 'Current User',
    avatar_url: null,
  } as {
    id: string;
    username: string;
    display_name: string;
    avatar_url: null;
  } | null,
}));

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: mocks.user, profile: mocks.profile }),
}));

vi.mock('../../lib/supabase', () => ({
  supabase: { from: mocks.from },
  db: { rpc: mocks.rpc },
}));

function failingBuilder(singleResult = false) {
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'is']) {
    builder[method] = vi.fn(() => builder);
  }
  builder.single = vi.fn().mockResolvedValue({ data: null, error: new Error('group read failed') });
  builder.then = (resolve: (value: unknown) => unknown) =>
    Promise.resolve({ data: [], error: null }).then(resolve);
  if (singleResult) {
    builder.then = undefined;
  }
  return builder;
}

function emptySuccessBuilder() {
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'or', 'eq', 'in', 'is']) {
    builder[method] = vi.fn(() => builder);
  }
  builder.then = (resolve: (value: unknown) => unknown) =>
    Promise.resolve({ data: [], error: null }).then(resolve);
  return builder;
}

function makeFriendProfiles(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    id: `friend-${idx + 1}`,
    username: `friend${idx + 1}`,
    display_name: `Friend ${idx + 1}`,
    avatar_url: null,
  }));
}

function mockFriendsResponse(friends: ReturnType<typeof makeFriendProfiles>) {
  mocks.from.mockImplementation((table: string) => {
    const builder: Record<string, unknown> = {};
    for (const method of ['select', 'or', 'eq', 'in', 'is']) {
      builder[method] = vi.fn(() => builder);
    }
    if (table === 'friend_requests') {
      builder.then = (resolve: (value: unknown) => unknown) =>
        Promise.resolve({
          data: friends.map((f) => ({ sender_id: 'current-user', receiver_id: f.id })),
          error: null,
        }).then(resolve);
      return builder;
    }
    if (table === 'discoverable_profiles') {
      builder.then = (resolve: (value: unknown) => unknown) =>
        Promise.resolve({ data: friends, error: null }).then(resolve);
      return builder;
    }
    builder.then = (resolve: (value: unknown) => unknown) =>
      Promise.resolve({ data: [], error: null }).then(resolve);
    return builder;
  });
}

describe('AddExpensePage participant loading', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAllCaches();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    mocks.profile = {
      id: 'current-user',
      username: 'current',
      display_name: 'Current User',
      avatar_url: null,
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows a retryable read error and blocks continuing when group lookup fails', async () => {
    mocks.from.mockImplementation((table: string) =>
      table === 'groups' ? failingBuilder(true) : failingBuilder()
    );
    render(
      <MemoryRouter initialEntries={['/expenses/new?groupId=group-1']}>
        <Routes>
          <Route path="/expenses/new" element={<AddExpensePage />} />
        </Routes>
      </MemoryRouter>
    );

    expect(
      await screen.findByText('Group members could not be loaded. Check access and try again.')
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Next: Split' }).hasAttribute('disabled')).toBe(true);
  });

  it('shows a retryable profile error instead of leaving contacts loading forever', async () => {
    mocks.profile = null;
    render(
      <MemoryRouter initialEntries={['/expenses/new']}>
        <Routes>
          <Route path="/expenses/new" element={<AddExpensePage />} />
        </Routes>
      </MemoryRouter>
    );

    expect(
      await screen.findByText('Your profile could not be loaded. Refresh the page or try again.')
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Next: Split' }).hasAttribute('disabled')).toBe(true);
  });

  it('renders pre-submission confirmation dialog before executing expense save', async () => {
    mocks.from.mockImplementation(() => emptySuccessBuilder());

    const userEvent = (await import('@testing-library/user-event')).default.setup();

    render(
      <MemoryRouter initialEntries={['/expenses/new']}>
        <Routes>
          <Route path="/expenses/new" element={<AddExpensePage />} />
        </Routes>
      </MemoryRouter>
    );

    // Wait for contacts to load
    const amountInput = await screen.findByPlaceholderText('0.00');
    await userEvent.type(amountInput, '100');
    await userEvent.type(screen.getByPlaceholderText(/Dinner, taxi/i), 'Team Pizza');

    // Click Next: Split
    await userEvent.click(screen.getByRole('button', { name: 'Next: Split' }));

    // On split screen, click Save expense
    const saveBtn = await screen.findByRole('button', { name: 'Save expense' });
    await userEvent.click(saveBtn);

    // Confirm dialog is rendered
    const confirmDialog = await screen.findByRole('dialog', { name: 'Confirm expense submission' });
    expect(confirmDialog).toBeTruthy();
    expect(screen.getAllByText('Team Pizza').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: 'Confirm & Submit' })).toBeTruthy();
  });

  it('evaluates math expressions, quick chips, and supports 1-tap Save Equal Split with net impact preview', async () => {
    mockFriendsResponse(makeFriendProfiles(1));
    const userEvent = (await import('@testing-library/user-event')).default.setup();

    render(
      <MemoryRouter initialEntries={['/expenses/new']}>
        <Routes>
          <Route path="/expenses/new" element={<AddExpensePage />} />
        </Routes>
      </MemoryRouter>
    );

    const amountInput = await screen.findByPlaceholderText('0.00');
    await userEvent.type(amountInput, '450+150');
    expect(await screen.findByText('= ₹600.00')).toBeTruthy();
    expect(screen.getByText('You lent ₹300.00')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: '+₹100' }));
    expect(screen.getByText('You lent ₹350.00')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Dinner' }));
    await userEvent.click(screen.getByRole('button', { name: /Save Equal Split/i }));

    const confirmDialog = await screen.findByRole('dialog', { name: 'Confirm expense submission' });
    expect(confirmDialog).toBeTruthy();
    expect(screen.getAllByText('₹700.00').length).toBeGreaterThanOrEqual(1);
  });

  it('defaults to self-only when friend list has more than 4 friends and falls back to offline cache', async () => {
    const friends = makeFriendProfiles(6);
    writeCache('current-user', CacheKey.friendsList, {
      friends: friends.map((profile) => ({ profile, friendRequestId: 'fr', netPaise: 0 })),
      pending: [],
    });
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);

    render(
      <MemoryRouter initialEntries={['/expenses/new']}>
        <Routes>
          <Route path="/expenses/new" element={<AddExpensePage />} />
        </Routes>
      </MemoryRouter>
    );

    expect(await screen.findByText(/Offline mode — showing cached contacts/i)).toBeTruthy();
    expect(screen.getByText('Participants (1)')).toBeTruthy();
    expect(screen.getByPlaceholderText('Filter friends…')).toBeTruthy();
  });

  it('computes itemized split with discount, GST %, and tip and sends item_type payloads', async () => {
    const friends = makeFriendProfiles(1);
    mockFriendsResponse(friends);
    mocks.rpc.mockResolvedValue({ data: 'itemized-exp-1', error: null });
    const userEvent = (await import('@testing-library/user-event')).default.setup();

    render(
      <MemoryRouter initialEntries={['/expenses/new']}>
        <Routes>
          <Route path="/expenses/new" element={<AddExpensePage />} />
        </Routes>
      </MemoryRouter>
    );

    const amountInput = await screen.findByPlaceholderText('0.00');
    await userEvent.type(amountInput, '100');
    await userEvent.type(screen.getByPlaceholderText(/Dinner, taxi/i), 'Bistro Night');
    await userEvent.click(screen.getByRole('button', { name: 'Next: Split' }));

    await userEvent.click(screen.getByRole('button', { name: 'By items' }));

    await userEvent.type(screen.getByPlaceholderText('Item 1'), 'Pizza');
    const unitPriceInput = screen.getByLabelText(/Unit price for/i);
    await userEvent.type(unitPriceInput, '100');
    await userEvent.click(screen.getByRole('button', { name: 'All' }));

    // Apply ₹20 discount, 18% GST, ₹10 tip -> discounted 80 + 14.40 tax + 10 tip = 104.40
    fireEvent.change(screen.getByLabelText('Discount (₹)'), { target: { value: '20' } });
    fireEvent.change(screen.getByLabelText(/Tax \/ GST/i), { target: { value: '18' } });
    fireEvent.change(screen.getByLabelText(/Tip \/ Service Charge/i), { target: { value: '10' } });

    expect((await screen.findAllByText('₹104.40')).length).toBeGreaterThanOrEqual(2);

    await userEvent.click(screen.getByRole('button', { name: 'Save expense' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm & Submit' }));

    await waitFor(() =>
      expect(mocks.rpc).toHaveBeenCalledWith(
        'create_itemized_expense_with_records',
        expect.objectContaining({
          p_expense: expect.objectContaining({
            amount_paise: 10440,
            split_method: 'itemized',
          }),
          p_items: expect.arrayContaining([
            expect.objectContaining({ item_type: 'item', total_paise: 10000 }),
            expect.objectContaining({ item_type: 'discount', total_paise: -2000 }),
            expect.objectContaining({ item_type: 'tax', total_paise: 1440 }),
            expect.objectContaining({ item_type: 'tip', total_paise: 1000 }),
          ]),
        })
      )
    );
  });
});
