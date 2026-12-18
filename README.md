# Fall Split

[![CI](https://github.com/prathammalkan/Fall-Split/actions/workflows/ci.yml/badge.svg)](https://github.com/prathammalkan/Fall-Split/actions/workflows/ci.yml)
[![Live Production](https://img.shields.io/badge/Live-Vercel-000000?style=flat-square&logo=vercel)](https://fall-split.vercel.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)
[![Security Policy](https://img.shields.io/badge/Security-Policy-green.svg?style=flat-square)](./SECURITY.md)

> Production expense-splitting platform for Web (PWA), Android, and iOS built with React, TypeScript, Vite, Tailwind CSS, Capacitor, and Supabase PostgreSQL with currency-safe integer splitting, offline queueing, Web Push notifications, and strict Row-Level Security.

**Live Production:** https://fall-split.vercel.app

---

## Try the split engine locally

A ₹1,000.01 bill split equally among Asha, Dev, and Ira comes out to **₹333.34 + ₹333.34 + ₹333.33**. Fall Split allocates the two remaining paise to the first two participants rather than rounding each share independently.

Run this example and a 50/50 rounding-tie check against the real split engine:

```bash
npm ci
npm test -- src/lib/split-demo.test.ts
```

Run from the repository root with Node.js 22.22.2 or newer. The tests use synthetic participants and do not need Supabase, credentials, or a running app.

---

## Motive

Splitting group trips, roommate bills, and friend IOUs commonly suffers from floating-point rounding drift (`0.1 + 0.2 !== 0.3`), spotty mobile connectivity during travel, and fragile client-only permission checks. **Fall Split** solves this with exact integer minor-unit / INR splitting logic, atomic PostgreSQL RPCs, multi-device PWA + Capacitor Android/iOS delivery, and offline-resilient queueing.

---

## What It Contains

* **Application Routes & Features (`src/app/`, `src/features/`):**
  * **Authentication & Onboarding:** Email/password, Magic Link, Google OAuth PKCE (`/login`, `/register`, `/forgot-password`, `/reset-password`, `/verify-email`, `/auth/callback`), client-side rate limiting, safe redirect checks, and deactivated-account enforcement.
  * **Groups & Friends:** Multi-member groups (`/groups`, `/groups/new`, `/groups/:groupId`), friends & instant 1-tap settlement (`/friends`, `/friends/:userId`), contacts matching, QR/invite token onboarding (`/invite/:token`).
  * **Expenses & Balances:** Split composer (`/expenses/new`, `/expenses/:expenseId`, `/expenses/:expenseId/edit`) supporting equal, exact, percentage, shares, and itemized splits plus activity feed (`/activity`), alerts (`/notifications`), profile (`/profile`), and legal surfaces (`/privacy`, `/terms`, `/support`).
* **Domain & Security Modules (`src/lib/`):** `money.ts`, `splits.ts`, `balances.ts`, `deviceDb.ts` (IndexedDB storage), `offlineSyncQueue.ts` (offline mutation outbox), `rateLimiter.ts`, `safeRedirect.ts`, `inviteUrl.ts`, `pageCache.ts`, `accountDeletion.ts`, `pushNotifications.ts`, `platform/`.
* **Native Mobile & PWA (`android/`, `ios/`, `src/sw.ts`):** Capacitor Android & iOS native projects (adaptive monochrome launcher icons, night-theme styles, backup rules), deep-link navigator, native splash/status-bar sync, and Workbox `injectManifest` service worker.
* **Backend (`supabase/`):** Versioned SQL migrations, RLS policies, atomic RPCs (`create_group_with_owner`, `create_expense_with_records`), private `receipts` bucket cleanup, and Deno Edge Functions (`delete-account`, `send-web-push`).

---

## Core Use Cases

1. **Shared Group Bills & Trip Settlement:** Create groups, invite friends via URL/QR, record uneven or itemized splits with exact paisa/rupee conservation, and compute simplified settlement balances.
2. **Friend-to-Friend IOUs & Payment Reminders:** Track direct balances with individual contacts and record 1-tap settlements or Web Push alerts.
3. **Offline Travel Usage:** Log and view cached balances offline with Workbox service worker shell caching and resilient sync workflows.
4. **Full DPDP / User Sovereignty:** Trigger complete identity anonymization, private storage receipt deletion, and auth account deletion (`delete-account` Edge Function).

---

## How It Works — Procedures & Workflows

### 1. Atomic Group & Expense Creation Procedure
1. Authenticated client validates inputs via React Hook Form + Zod and exact integer money helpers (`money.ts`, `splits.ts`).
2. Mutations invoke PostgreSQL RPCs (`create_group_with_owner`, `create_expense_with_records`) protected by `auth.uid()` Row-Level Security so split totals and membership permissions remain invariant server-side.

### 2. Auth, Rate-Limit & Edge Function Security Procedure
1. Sign-in and resend actions pass local persistent cooldown/rate-limit checks (`rateLimiter.ts`), safe same-origin redirect validation (`safeRedirect.ts`), and deactivated-account detection (`get_profile_for_user` RPC).
2. Both Supabase Edge Functions (`delete-account` and `send-web-push`) deploy with `--no-verify-jwt` and explicitly verify caller ES256/HS256 JWTs or shared `PUSH_WEBHOOK_SECRET` secrets inside hardened Deno handlers with SSRF validation.

### 3. Build, Test & Verification Commands

```bash
git clone https://github.com/prathammalkan/Fall-Split.git
cd Fall-Split
npm ci
cp .env.example .env.local
```

```bash
npm run dev         # Start local Vite dev server
npm run lint        # ESLint strict check (--max-warnings 0)
npm run typecheck   # TypeScript check (tsc --noEmit)
npm test            # Vitest unit & security suite
npm run test:e2e    # Playwright desktop + mobile E2E suite
npm run build       # Production client + Service Worker build
```

---

## Environment Guidance

- Keep browser-safe keys strictly prefixed with `VITE_` (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_APP_URL`, optional `VITE_VAPID_PUBLIC_KEY`).
- Never expose `SUPABASE_SERVICE_ROLE_KEY`, `VAPID_PRIVATE_JWK`, or `PUSH_WEBHOOK_SECRET` to browser bundles or Git; store them exclusively in Supabase Edge Function secrets or `.env.local`.

---

## Supabase & Edge Functions

Use the linked Supabase project for deployment (`supabase/migrations/` manages schema, RLS, triggers, and RPCs cleanly through `supabase_migrations.schema_migrations`):

```bash
npx supabase login
npx supabase link --project-ref <verified-existing-project-ref>
npm run db:migration:list
npm run db:migrate
```

Deploy both Supabase Edge Functions cleanly:
- `delete-account`: Anonymizes identity/notes, deletes objects in the private `receipts` bucket, and removes the `auth.users` account.
- `send-web-push`: Delivers Web Push notifications via VAPID (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_JWK`, `VAPID_SUBJECT`, `PUSH_WEBHOOK_SECRET`) with SSRF allowlist validation.

See [`docs/SECURITY.md`](docs/SECURITY.md), [`docs/ENVIRONMENT.md`](docs/ENVIRONMENT.md), [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md), and [`docs/THIRD_PARTY_NOTICES.md`](docs/THIRD_PARTY_NOTICES.md) for operational references.

---

## Security & License

* Disclosure Policy: [SECURITY.md](./SECURITY.md)
* License: [MIT](./LICENSE)
