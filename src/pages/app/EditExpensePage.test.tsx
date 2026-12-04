import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EditExpensePage } from './EditExpensePage';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  dbFrom: vi.fn(),
  storageFrom: vi.fn(),
  user: { id: 'owner-user' },
}));

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: mocks.user }),
}));

vi.mock('../../lib/supabase', () => ({
  supabase: { from: mocks.from, storage: { from: mocks.storageFrom } },
  db: { rpc: mocks.rpc, from: mocks.dbFrom },
}));

vi.mock('../../lib/receiptImage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/receiptImage')>();
  return {
    ...actual,
    compressReceiptImage: vi.fn().mockResolvedValue({
      blob: new Blob(['webp'], { type: 'image/webp' }),
      contentType: 'image/webp',
      extension: 'webp',
    }),
  };
});

const expense = {
  id: 'expense-1',
  title: 'Dinner',
  amount_paise: 1000,
  expense_date: '2026-10-20',
  notes: null,
  category: null,
  split_method: 'equal',
  creator_id: 'owner-user',
  status: 'active',
  updated_at: '2026-10-21T10:00:00.000000+00:00',
  expense_payers: [{ user_id: 'owner-user', amount_paise: 1000 }],
  expense_shares: [
    { user_id: 'owner-user', amount_paise: 500, percentage: null, share_weight: null },
    { user_id: 'friend-user', amount_paise: 500, percentage: null, share_weight: null },
  ],
};

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/expenses/expense-1/edit']}>
      <Routes>
        <Route path="/expenses/:expenseId/edit" element={<EditExpensePage />} />
        <Route path="/expenses/:expenseId" element={<p>Expense saved</p>} />
      </Routes>
    </MemoryRouter>
  );
}

describe('EditExpensePage atomic updates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockImplementation(() => {
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn(() => builder);
      builder.in = vi.fn(() => builder);
      builder.single = vi.fn().mockResolvedValue({ data: expense, error: null });
      return builder;
    });
  });

  it('saves header, payer, and share changes through the single atomic RPC', async () => {
    mocks.rpc.mockResolvedValue({ data: 'expense-1', error: null });
    renderPage();

    fireEvent.change(await screen.findByDisplayValue('10.00'), { target: { value: '12.00' } });
    fireEvent.change(screen.getByDisplayValue('Dinner'), { target: { value: 'Updated dinner' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(mocks.rpc).toHaveBeenCalledWith('update_expense_with_records', {
        p_expense_id: 'expense-1',
        p_expected_updated_at: expense.updated_at,
        p_title: 'Updated dinner',
        p_amount_paise: 1200,
        p_expense_date: '2026-10-20',
        p_notes: null,
        p_category: null,
      })
    );
    expect(mocks.dbFrom).not.toHaveBeenCalled();
    expect(await screen.findByText('Expense saved')).toBeTruthy();
  });

  it('keeps the editor open and reports stale-write conflicts without partial updates', async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: '40001', message: 'stale write' },
    });
    renderPage();

    fireEvent.change(await screen.findByDisplayValue('Dinner'), {
      target: { value: 'Updated dinner' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(await screen.findByText(/This expense changed while you were editing it/)).toBeTruthy();
    expect(screen.queryByText('Expense saved')).toBeNull();
    expect(mocks.dbFrom).not.toHaveBeenCalled();
  });

  it('displays approval requirement notice when editing an expense with other participants', async () => {
    renderPage();

    expect(await screen.findByDisplayValue('Dinner')).toBeTruthy();
    expect(
      screen.getByText(
        /Approval Requirement: Saving changes will reset this expense to pending approval/i
      )
    ).toBeTruthy();
  });

  it('supports arithmetic expressions and displays exact floor+remainder equal-split preview', async () => {
    const threeWayExpense = {
      ...expense,
      expense_shares: [
        { user_id: 'owner-user', amount_paise: 334, percentage: null, share_weight: null },
        { user_id: 'friend-1', amount_paise: 333, percentage: null, share_weight: null },
        { user_id: 'friend-2', amount_paise: 333, percentage: null, share_weight: null },
      ],
    };
    mocks.from.mockImplementation(() => {
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn(() => builder);
      builder.in = vi.fn(() => builder);
      builder.single = vi.fn().mockResolvedValue({ data: threeWayExpense, error: null });
      return builder;
    });
    mocks.rpc.mockResolvedValue({ data: 'expense-1', error: null });

    renderPage();

    const amountInput = await screen.findByDisplayValue('10.00');
    fireEvent.change(amountInput, { target: { value: '80+20' } });

    expect(await screen.findByText('= ₹100.00')).toBeTruthy();
    expect(screen.getByText(/₹33\.33–₹33\.34 each \(1 gets ₹33\.34\)/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(mocks.rpc).toHaveBeenCalledWith(
        'update_expense_with_records',
        expect.objectContaining({ p_amount_paise: 10000 })
      )
    );
  });

  it('warns clearly on multi-payer edits and enforces upper bound of 100_000_000_000 paise', async () => {
    const multiPayerExpense = {
      ...expense,
      expense_payers: [
        { user_id: 'owner-user', amount_paise: 600 },
        { user_id: 'friend-user', amount_paise: 400 },
      ],
    };
    mocks.from.mockImplementation(() => {
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn(() => builder);
      builder.in = vi.fn(() => builder);
      builder.single = vi.fn().mockResolvedValue({ data: multiPayerExpense, error: null });
      return builder;
    });

    renderPage();

    const amountInput = await screen.findByDisplayValue('10.00');
    expect(screen.getByText(/Multi-payer expense \(2 payers\)/i)).toBeTruthy();

    fireEvent.change(amountInput, { target: { value: '20.00' } });
    expect(
      screen.getByText(
        /changing the total will proportionally rescale all 2 payers' contributions/i
      )
    ).toBeTruthy();

    fireEvent.change(amountInput, { target: { value: '1000000000.01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(
      (await screen.findAllByText(/Amount exceeds maximum allowed limit/i)).length
    ).toBeGreaterThanOrEqual(1);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('edits multi-payer contributions and unequal shares when Edit payers & split is modified', async () => {
    const profileExpense = {
      ...expense,
      expense_payers: [
        {
          user_id: 'owner-user',
          amount_paise: 1000,
          profile: { id: 'owner-user', display_name: 'Owner Alice', avatar_url: null },
        },
      ],
      expense_shares: [
        {
          user_id: 'owner-user',
          amount_paise: 500,
          percentage: null,
          share_weight: null,
          profile: { id: 'owner-user', display_name: 'Owner Alice', avatar_url: null },
        },
        {
          user_id: 'friend-user',
          amount_paise: 500,
          percentage: null,
          share_weight: null,
          profile: { id: 'friend-user', display_name: 'Friend Bob', avatar_url: null },
        },
      ],
    };
    mocks.from.mockImplementation(() => {
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn(() => builder);
      builder.in = vi.fn(() => builder);
      builder.single = vi.fn().mockResolvedValue({ data: profileExpense, error: null });
      return builder;
    });
    mocks.rpc.mockResolvedValue({ data: 'expense-1', error: null });

    renderPage();

    fireEvent.change(await screen.findByDisplayValue('10.00'), { target: { value: '20.00' } });
    fireEvent.click(screen.getByRole('button', { name: /Edit payers & split/i }));

    // Add Friend Bob as second payer (₹15.00 + ₹5.00 = ₹20.00)
    fireEvent.click(screen.getByRole('button', { name: 'Toggle payer Friend Bob' }));
    fireEvent.change(screen.getByLabelText('Payer amount for Owner Alice'), {
      target: { value: '15.00' },
    });
    fireEvent.change(screen.getByLabelText('Payer amount for Friend Bob'), {
      target: { value: '5.00' },
    });

    // Switch split method to Custom (unequal) and set ₹12.00 / ₹8.00
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    fireEvent.change(screen.getByLabelText('Share amount for Owner Alice'), {
      target: { value: '12.00' },
    });
    fireEvent.change(screen.getByLabelText('Share amount for Friend Bob'), {
      target: { value: '8.00' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(mocks.rpc).toHaveBeenCalledWith('update_expense_with_records', {
        p_expense_id: 'expense-1',
        p_expected_updated_at: profileExpense.updated_at,
        p_title: 'Dinner',
        p_amount_paise: 2000,
        p_expense_date: '2026-10-20',
        p_notes: null,
        p_category: null,
        p_split_method: 'unequal',
        p_payers: [
          { userId: 'owner-user', amountPaise: 1500 },
          { userId: 'friend-user', amountPaise: 500 },
        ],
        p_shares: [
          { userId: 'owner-user', amountPaise: 1200, percentage: null, shareWeight: null },
          { userId: 'friend-user', amountPaise: 800, percentage: null, shareWeight: null },
        ],
      })
    );
    expect(await screen.findByText('Expense saved')).toBeTruthy();
  });

  it('validates percentage share sums and saves percentage metadata when split is edited', async () => {
    mocks.rpc.mockResolvedValue({ data: 'expense-1', error: null });
    renderPage();

    await screen.findByDisplayValue('10.00');
    fireEvent.click(screen.getByRole('button', { name: /Edit payers & split/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Percentages' }));

    const saveBtn = screen.getByRole('button', { name: 'Save changes' });
    // Percentages initially undefined -> invalid, Save disabled
    expect(saveBtn.hasAttribute('disabled')).toBe(true);

    fireEvent.change(screen.getByLabelText('Percentage for You'), { target: { value: '60' } });
    fireEvent.change(screen.getByLabelText('Percentage for friend-user'), {
      target: { value: '40' },
    });

    expect(saveBtn.hasAttribute('disabled')).toBe(false);
    fireEvent.click(saveBtn);

    await waitFor(() =>
      expect(mocks.rpc).toHaveBeenCalledWith(
        'update_expense_with_records',
        expect.objectContaining({
          p_split_method: 'percentage',
          p_shares: [
            { userId: 'owner-user', amountPaise: 600, percentage: 60, shareWeight: null },
            { userId: 'friend-user', amountPaise: 400, percentage: 40, shareWeight: null },
          ],
        })
      )
    );
  });

  it('auto-fills remaining percentage and supports attaching/detaching receipt photos', async () => {
    const uploadMock = vi.fn().mockResolvedValue({ error: null });
    const removeMock = vi.fn().mockResolvedValue({ error: null });
    const createSignedUrlMock = vi
      .fn()
      .mockResolvedValue({ data: { signedUrl: 'https://signed.example/r.webp' }, error: null });
    mocks.storageFrom.mockReturnValue({
      upload: uploadMock,
      remove: removeMock,
      createSignedUrl: createSignedUrlMock,
    });

    const withReceipt = { ...expense, receipt_url: 'owner-user/expense-1.webp' };
    mocks.from.mockImplementation(() => {
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn(() => builder);
      builder.in = vi.fn(() => builder);
      builder.single = vi.fn().mockResolvedValue({ data: withReceipt, error: null });
      return builder;
    });
    mocks.rpc.mockResolvedValue({ data: 'expense-1', error: null });

    const { unmount } = renderPage();
    expect(await screen.findByText('Receipt photo attached')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Edit payers & split/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Percentages' }));
    fireEvent.change(screen.getByLabelText('Percentage for You'), { target: { value: '35' } });
    fireEvent.click(screen.getByRole('button', { name: /Auto-fill remaining \(65\.0%\)/i }));
    expect((screen.getByLabelText('Percentage for friend-user') as HTMLInputElement).value).toBe(
      '65'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Remove receipt' }));
    expect(screen.getByText(/Receipt photo will be removed when you save/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(mocks.rpc).toHaveBeenCalledWith('detach_expense_receipt', {
        p_expense_id: 'expense-1',
      })
    );
    expect(removeMock).toHaveBeenCalledWith(['owner-user/expense-1.webp']);
    unmount();

    mocks.rpc.mockClear().mockResolvedValue({ data: 'expense-1', error: null });
    renderPage();
    await screen.findByDisplayValue('Dinner');
    const fileInput = screen.getByLabelText('Receipt photo') as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: { files: [new File(['png'], 'new-receipt.png', { type: 'image/png' })] },
    });
    expect(await screen.findByText('new-receipt.png')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(mocks.rpc).toHaveBeenCalledWith('attach_expense_receipt', {
        p_expense_id: 'expense-1',
        p_receipt_path: 'owner-user/expense-1.webp',
      })
    );
    expect(uploadMock).toHaveBeenCalledWith(
      'owner-user/expense-1.webp',
      expect.any(Blob),
      expect.objectContaining({ contentType: 'image/webp', upsert: true })
    );
  });
});
