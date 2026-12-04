-- Migration: 20261206120000_bug_fixes_and_grants.sql
-- Security, Web Push, Recurring Expense Resilience, and Complete Account Deletion Fixes:
--   1. Restore authenticated table privileges on notification_preferences & push_subscriptions
--      (protected by RLS policies notification_prefs_own / push_subs_own + active_account_required).
--   2. Add SECURITY DEFINER RPCs upsert_push_subscription and delete_push_subscription so
--      shared-device browser push re-registration reclaims the endpoint cleanly for auth.uid().
--   3. Isolate per-rule errors inside process_due_recurring_expenses() so one invalidated
--      recurring rule pauses cleanly without aborting other valid recurring expenses.
--   4. Extend delete_account() to also clear idempotency_records and uploaded receipt_url paths.

BEGIN;

-- =============================================================================
-- 1. NOTIFICATION PREFERENCES & PUSH SUBSCRIPTIONS GRANTS
-- =============================================================================
GRANT SELECT ON TABLE public.notification_preferences TO authenticated;
GRANT INSERT (
  user_id,
  push_enabled,
  expense_notifications,
  settlement_notifications,
  friend_notifications,
  reminder_enabled,
  updated_at
) ON TABLE public.notification_preferences TO authenticated;
GRANT UPDATE (
  push_enabled,
  expense_notifications,
  settlement_notifications,
  friend_notifications,
  reminder_enabled,
  updated_at
) ON TABLE public.notification_preferences TO authenticated;

GRANT SELECT, DELETE ON TABLE public.push_subscriptions TO authenticated;

-- =============================================================================
-- 2. PUSH SUBSCRIPTION RPCS (SHARED-DEVICE ENDPOINT SAFE)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.upsert_push_subscription(
  p_endpoint TEXT,
  p_p256dh TEXT,
  p_auth TEXT,
  p_user_agent TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_endpoint TEXT;
  v_p256dh TEXT;
  v_auth TEXT;
  v_user_agent TEXT;
  v_sub_id UUID;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  v_endpoint := pg_catalog.btrim(COALESCE(p_endpoint, ''));
  v_p256dh := pg_catalog.btrim(COALESCE(p_p256dh, ''));
  v_auth := pg_catalog.btrim(COALESCE(p_auth, ''));
  v_user_agent := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_user_agent, '')), 512), '');

  IF pg_catalog.char_length(v_endpoint) NOT BETWEEN 10 AND 2048
    OR v_endpoint !~ '^https://'
    OR pg_catalog.char_length(v_p256dh) NOT BETWEEN 8 AND 512
    OR pg_catalog.char_length(v_auth) NOT BETWEEN 8 AND 512 THEN
    RAISE EXCEPTION 'Push subscription payload is invalid' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.push_subscriptions (
    user_id,
    endpoint,
    p256dh,
    auth,
    user_agent,
    last_used_at
  ) VALUES (
    v_user_id,
    v_endpoint,
    v_p256dh,
    v_auth,
    v_user_agent,
    pg_catalog.now()
  )
  ON CONFLICT (endpoint) DO UPDATE
  SET user_id = EXCLUDED.user_id,
      p256dh = EXCLUDED.p256dh,
      auth = EXCLUDED.auth,
      user_agent = EXCLUDED.user_agent,
      last_used_at = pg_catalog.now()
  RETURNING id INTO v_sub_id;

  RETURN v_sub_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.upsert_push_subscription(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_push_subscription(TEXT, TEXT, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_push_subscription(p_endpoint TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_endpoint TEXT := pg_catalog.btrim(COALESCE(p_endpoint, ''));
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF v_endpoint = '' THEN
    RETURN;
  END IF;

  DELETE FROM public.push_subscriptions
  WHERE user_id = v_user_id
    AND endpoint = v_endpoint;
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_push_subscription(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_push_subscription(TEXT) TO authenticated;

-- =============================================================================
-- 3. ISOLATE PER-RULE ERRORS IN PROCESS_DUE_RECURRING_EXPENSES
-- =============================================================================
CREATE OR REPLACE FUNCTION public.process_due_recurring_expenses()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_rule public.recurring_expenses%ROWTYPE;
  v_run_date DATE;
  v_rule_runs INTEGER;
  v_created_count INTEGER := 0;
  v_rule_created_count INTEGER;
  v_currency TEXT;
  v_client_mutation_id TEXT;
  v_already_exists BOOLEAN;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  FOR v_rule IN
    SELECT *
    FROM public.recurring_expenses AS r
    WHERE r.creator_id = v_user_id
      AND r.active = TRUE
      AND r.next_run_date <= CURRENT_DATE
    ORDER BY r.next_run_date, r.id
    FOR UPDATE
  LOOP
    v_currency := 'INR';
    IF v_rule.group_id IS NOT NULL THEN
      SELECT g.currency
      INTO v_currency
      FROM public.groups AS g
      WHERE g.id = v_rule.group_id;

      v_currency := COALESCE(v_currency, 'INR');
    END IF;

    v_run_date := v_rule.next_run_date;
    v_rule_runs := 0;
    v_rule_created_count := 0;

    BEGIN
      WHILE v_run_date <= CURRENT_DATE AND v_rule_runs < 12 LOOP
        v_client_mutation_id := 'recurring:' || v_rule.id::TEXT || ':' || v_run_date::TEXT;

        SELECT EXISTS (
          SELECT 1
          FROM public.expenses AS e
          WHERE e.idempotency_key = v_client_mutation_id
        ) INTO v_already_exists;

        PERFORM public.create_expense_with_records(
          pg_catalog.jsonb_build_object(
            'creator_id', v_user_id,
            'idempotency_key', v_client_mutation_id,
            'client_mutation_id', v_client_mutation_id,
            'title', v_rule.title,
            'amount_paise', v_rule.amount_paise,
            'currency', v_currency,
            'split_method', v_rule.split_method::TEXT,
            'group_id', v_rule.group_id,
            'expense_date', v_run_date::TEXT,
            'category', v_rule.category,
            'notes', v_rule.notes
          ),
          v_rule.payers_json,
          v_rule.shares_json
        );

        IF NOT v_already_exists THEN
          v_rule_created_count := v_rule_created_count + 1;
        END IF;

        v_run_date := CASE v_rule.frequency
          WHEN 'weekly'   THEN (v_run_date + INTERVAL '7 days')::DATE
          WHEN 'biweekly' THEN (v_run_date + INTERVAL '14 days')::DATE
          WHEN 'monthly'  THEN (v_run_date + INTERVAL '1 month')::DATE
          WHEN 'yearly'   THEN (v_run_date + INTERVAL '1 year')::DATE
        END;

        v_rule_runs := v_rule_runs + 1;
      END LOOP;

      IF v_rule_runs > 0 THEN
        UPDATE public.recurring_expenses
        SET next_run_date = v_run_date,
            last_run_at = pg_catalog.now(),
            updated_at = pg_catalog.now()
        WHERE id = v_rule.id;
      END IF;

      v_created_count := v_created_count + v_rule_created_count;
    EXCEPTION
      WHEN SQLSTATE '42501' OR SQLSTATE '23514' OR SQLSTATE '22023' THEN
        -- Pause an invalidated rule (e.g. a participant deleted their account, left the group,
        -- or unfriended the creator) so other valid recurring expenses still process cleanly.
        UPDATE public.recurring_expenses
        SET active = FALSE,
            updated_at = pg_catalog.now()
        WHERE id = v_rule.id;
    END;
  END LOOP;

  RETURN v_created_count;
END;
$function$;

REVOKE ALL ON FUNCTION public.process_due_recurring_expenses() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.process_due_recurring_expenses() TO authenticated;

-- =============================================================================
-- 4. HARDEN DELETE_ACCOUNT TO PURGE IDEMPOTENCY RECORDS & RECEIPT REFERENCES
-- =============================================================================
CREATE OR REPLACE FUNCTION public.delete_account()
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_profile_id UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;
  IF NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active account required' USING ERRCODE = '42501';
  END IF;

  UPDATE public.group_members
  SET removed_at = pg_catalog.now()
  WHERE user_id = v_user_id
    AND removed_at IS NULL;

  UPDATE public.friend_requests
  SET status = 'cancelled', updated_at = pg_catalog.now()
  WHERE (sender_id = v_user_id OR receiver_id = v_user_id)
    AND status = 'pending';

  UPDATE public.invitation_tokens
  SET revoked_at = pg_catalog.now()
  WHERE creator_id = v_user_id
    AND revoked_at IS NULL;

  UPDATE public.settlements
  SET status = 'cancelled', cancelled_at = pg_catalog.now()
  WHERE payer_id = v_user_id
    AND status IN ('proposed', 'pending');

  DELETE FROM public.push_subscriptions
  WHERE user_id = v_user_id;

  DELETE FROM public.notifications
  WHERE user_id = v_user_id;

  DELETE FROM public.notification_preferences
  WHERE user_id = v_user_id;

  DELETE FROM public.recurring_expenses
  WHERE creator_id = v_user_id;

  DELETE FROM public.guest_expenses
  WHERE owner_id = v_user_id;

  DELETE FROM public.guest_contacts
  WHERE owner_id = v_user_id;

  DELETE FROM public.idempotency_records
  WHERE user_id = v_user_id;

  UPDATE public.expenses
  SET receipt_url = NULL,
      updated_at = pg_catalog.now()
  WHERE creator_id = v_user_id
    AND receipt_url IS NOT NULL;

  WITH removed_approvals AS (
    DELETE FROM public.expense_approvals
    WHERE user_id = v_user_id
      AND status = 'pending'
    RETURNING expense_id
  )
  UPDATE public.expenses AS e
  SET status = CASE
      WHEN EXISTS (
        SELECT 1 FROM public.expense_approvals AS ea
        WHERE ea.expense_id = e.id AND ea.status = 'approved'
      ) THEN 'confirmed'::public.expense_status
      ELSE 'cancelled'::public.expense_status
    END,
    updated_at = pg_catalog.now()
  WHERE e.id IN (SELECT DISTINCT expense_id FROM removed_approvals)
    AND e.status = 'pending_approval'
    AND NOT EXISTS (
      SELECT 1 FROM public.expense_approvals AS ea
      WHERE ea.expense_id = e.id
        AND ea.status <> 'approved'
    );

  UPDATE public.profiles
  SET
    deleted_at = pg_catalog.now(),
    display_name = '[Deleted User]',
    username = 'deleted_' || pg_catalog.substring(pg_catalog.replace(v_user_id::TEXT, '-', ''), 1, 22),
    avatar_url = NULL,
    bio = NULL,
    upi_id = NULL,
    updated_at = pg_catalog.now()
  WHERE id = v_user_id
    AND deleted_at IS NULL
  RETURNING id INTO v_profile_id;

  IF v_profile_id IS NULL THEN
    RAISE EXCEPTION 'Account profile not found or already deactivated' USING ERRCODE = 'P0002';
  END IF;

  RETURN pg_catalog.json_build_object('success', TRUE);
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_account() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_account() TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
