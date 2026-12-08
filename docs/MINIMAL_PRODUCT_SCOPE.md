# Fall Split — Minimal Core Product Specification & Architecture

## 1. Executive Scope Statement

Fall Split is a **minimal, fast, Apple-grade shared expense ledger Progressive Web App & Capacitor mobile app designed for personal and friend group use**. Every workflow, route, and database entity exists solely to answer three questions cleanly and accurately:

1. **Who owes whom?** (Exact integer-paise bilateral and group balances)
2. **How do we split this bill?** (Equal, Exact amounts, Percentages, or Shares, with single or multiple payers)
3. **How do we settle up?** (1-tap instant settlements with optional UPI deep-link / QR convenience)

---

## 2. Canonical Navigation & Route Map

- **Bottom Tab Bar (5 focused slots, hidden on full-screen composer/edit flows):**
  - `Home` (`/`) — Net owed/owing summary, friend & group balance lists, recent confirmed expenses
  - `Friends` (`/friends`) — `@username` discovery, pending requests, co-splitter suggestions, QR invite + scanner
  - `+` (`/expenses/new`) — Single-screen fast expense composer
  - `Groups` (`/groups`) — Active/archived group directories + `/groups/new` creation
  - `Account` (`/profile`) — Profile & UPI ID editing, Light/Dark/System theme, Web/Native Push controls, JSON export, Privacy/Terms/Support, Sign out, Account deletion

- **Secondary & Push Routes:**
  - `/friends/:userId` — Bilateral ledger, 1-tap `SettleUpSheet` + UPI QR, payment nudge (`send_payment_reminder`), filtered shared expenses + CSV, unfriend
  - `/groups/:groupId` — Group balance hero, `simplifyDebts` suggested settlements (deep-linking to `/friends/:id?settle=1&amount=...&groupId=...`), member admin/nudge controls, category filter + CSV
  - `/expenses/:expenseId`, `/expenses/:expenseId/edit` — Expense breakdown, Split Again, owner edit/delete
  - `/activity`, `/notifications`, `/invite/:token`, `/privacy`, `/terms`, `/support`, `/login`, `/register`, `/forgot-password`, `/reset-password`, `/verify-email`, `/auth/callback`, `*` (`NotFoundPage`)

---

## 3. Core Architecture & Boundaries

- **Modular Frontend (`src/app/*`, `src/features/*`, `src/lib/*`, `src/components/ui/*`):** Clean feature-sliced modules with single safe-area header inset (`.page-header`), centered `640px` shell & bottom nav, and reactive `profileLoading` state preventing premature profile errors during signup/OAuth resolution.
- **Database Cleanup Migration (`20261214000000_minimal_core_schema_cleanup.sql`):** Removes off-app guest contacts/expenses, phonebook hash matching, itemized line-item splits, receipt attachments, expense comments/history, recurring schedules, and bulk deletes while updating all surviving RPCs and triggers (`handle_new_user`, `enforce_invitation_token_integrity`, `get_or_create_invite_token`, `get_invitation_preview`, `accept_invitation`, `update_expense_with_records`, `delete_expense`, `delete_account`) cleanly.

---

## 4. Explicitly Excluded Scope

To keep the UI crisp and the financial ledger auditable:
- No guest/off-app shadow contacts or WhatsApp claim links
- No device phonebook contact hashing/importing
- No itemized OCR/receipt parsing or tax/tip split editors
- No uploaded receipt image storage
- No recurring automated bills, comment threads, analytics charts, or IndexedDB offline queues
- No legacy `/people` or `/settlements` multi-step pending settlement screens
