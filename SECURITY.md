# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **Fall Split**, please report it privately rather than opening a public GitHub issue:

- Use GitHub **Private Vulnerability Reporting** under the **Security** tab of `prathammalkan/Fall-Split`, or
- Email **malkanpratham@gmail.com** with reproduction steps, impacted route/function, and potential impact.

## Scope & Safeguards

- Browser bundles may only reference public `VITE_*` variables (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_APP_URL`, `VITE_VAPID_PUBLIC_KEY`).
- Privileged secrets (`SUPABASE_SERVICE_ROLE_KEY`, `VAPID_PRIVATE_JWK`, `PUSH_WEBHOOK_SECRET`) must remain strictly server-side in Supabase Edge Function secrets.
- Database tables, storage buckets (`receipts`), and RPCs (`create_group_with_owner`, `create_expense_with_records`) enforce strict PostgreSQL RLS and caller verification.
