# Fall Split

Fall Split is a modern expense-splitting Progressive Web App for shared bills, group balances, settlements, and activity tracking.

## What it does

- Track shared expenses and split them across participants
- Support multiple split methods and currency-safe money logic
- Maintain per-person balances and settlement flows
- Allow group and friend-based sharing with invitation flows
- Support offline queueing and synchronization for resilient usage
- Run as a PWA with installable mobile-friendly UX

## Stack

- React + TypeScript
- Vite
- Tailwind CSS
- Supabase Auth + PostgreSQL
- Workbox/PWA support
- Vitest for unit tests

## Local setup

1. Copy `.env.example` to `.env.local`.
2. Fill in the browser-safe values:
   - `VITE_SUPABASE_URL`
   - `VITE_SUPABASE_ANON_KEY`
   - `VITE_APP_URL`
   - Optional notification and monitoring keys
3. Install dependencies:

```bash
npm install
```

4. Start the app:

```bash
npm run dev
```

## Available scripts

```bash
npm test
npm run typecheck
npm run build
npm run lint
npm run dev
```

## Environment guidance

- Keep all browser-exposed variables prefixed with `VITE_`.
- Keep server-only values such as `SUPABASE_SERVICE_ROLE_KEY` outside the browser bundle.
- Never commit `.env.local` or other live credentials.

## Security and operations

- Review the Supabase security configuration in the database migrations and Edge Functions before production deployment.
- Keep any service-role or admin credentials in Supabase secrets or a secure deployment environment only.
- See [`docs/SECURITY.md`](docs/SECURITY.md), [`docs/ENVIRONMENT.md`](docs/ENVIRONMENT.md), and [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) for project-specific configuration guidance.
- Setup, testing, PWA, database, backup/recovery, and release documentation lives under [`docs/`](docs/).
- User-facing Privacy, Terms, and Support pages are available in the app at `/privacy`, `/terms`, and `/support`; these remain drafts until the bracketed operator details and legal review are complete.
- Third-party production dependency licenses are summarized in [`docs/THIRD_PARTY_NOTICES.md`](docs/THIRD_PARTY_NOTICES.md). Fall Split itself has no project-level license declared yet.

## Supabase & Edge Functions

Use the linked Supabase project for the deployment (`supabase/migrations/` manages all schema, RLS, triggers, and RPCs cleanly through `supabase_migrations.schema_migrations`). Before any remote migration, link and verify the target project:

```bash
npx supabase login
npx supabase link --project-ref <verified-existing-project-ref>
npm run db:migration:list
npm run db:migrate
```

Configure the Auth Site URL to your deployed app origin and allow the app's `/auth/callback` and `/reset-password` redirects. Configure email verification, password recovery, and production SMTP before accepting real users.

Deploy both Supabase Edge Functions with `--no-verify-jwt` (each function explicitly verifies caller ES256/HS256 JWTs or webhook secrets server-side using Supabase Admin credentials):

- `delete-account`: Anonymizes identity/notes, cleans up storage objects in the private `receipts` bucket, and deletes the `auth.users` account.
- `send-web-push`: Delivers OS Web Push alerts via VAPID (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_JWK`, `VAPID_SUBJECT`, `PUSH_WEBHOOK_SECRET`) with strict SSRF validation.

The browser build needs only `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_APP_URL`, and optionally `VITE_VAPID_PUBLIC_KEY` (public push key); keep `SUPABASE_SERVICE_ROLE_KEY`, `VAPID_PRIVATE_JWK`, and `PUSH_WEBHOOK_SECRET` strictly server-side in Supabase secrets and `.env.local` only.

## Notes

Operational database helper scripts live under `scripts/` (`local-db-guard.mjs` protects local-only resets/flushes). All legacy schema repair snapshots were consolidated into versioned migrations under `supabase/migrations/`.
