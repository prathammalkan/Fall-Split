-- Migration: 20261207120000_notification_prefs_upsert_grant.sql
-- Allow PostgREST .upsert(..., { onConflict: 'user_id' }) on public.notification_preferences:
-- PostgREST generates INSERT ... ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id, ...,
-- which requires column-level UPDATE privilege on user_id (still strictly enforced by RLS
-- WITH CHECK (user_id = (SELECT auth.uid())) on notification_prefs_own + active_account_required).

BEGIN;

GRANT UPDATE (user_id) ON TABLE public.notification_preferences TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
