-- Migration: 20261210100000_splitwise_instant_parity_and_native_push.sql
-- Purpose:
--   1. Splitwise instant parity (`A2`):
--      - `create_expense_with_records` & `update_expense_with_records` confirm expenses
--        immediately (`status = 'confirmed'`) so balances update in real time without blocking
--        on participant approval, while still notifying participants immediately.
--      - `propose_settlement` & new `record_instant_settlement` record settlements directly
--        with `status = 'confirmed'` (keeping balance-debt bounds and idempotency intact).
--   2. Backfill existing `pending_approval` expenses -> `confirmed` cleanly so simplified UI
--      displays consistent confirmed balances without stuck pending items.
--   3. Native push notification token registry (`native_push_tokens`) for Android FCM & iOS APNs
--      plus `upsert_native_push_token`, `delete_native_push_token`, and `delete_account` cleanup.

BEGIN;

-- =============================================================================
-- 1. BACKFILL PENDING EXPENSES -> CONFIRMED FOR INSTANT LEDGER CONSISTENCY
-- =============================================================================
UPDATE public.expense_approvals
SET status = 'approved',
    responded_at = COALESCE(responded_at, pg_catalog.now()),
    updated_at = pg_catalog.now()
WHERE status = 'pending';

UPDATE public.expenses
SET status = 'confirmed',
    updated_at = pg_catalog.now()
WHERE status = 'pending_approval';

-- =============================================================================
-- 2. NOTIFICATION TRIGGERS FOR INSTANT EXPENSE & INSTANT SETTLEMENT INSERTS
-- =============================================================================
CREATE OR REPLACE FUNCTION public.notify_on_expense_approval_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_expense_title TEXT;
  v_expense_amount_paise BIGINT;
  v_currency TEXT;
  v_group_id UUID;
  v_creator_id UUID;
  v_expense_status public.expense_status;
  v_creator_name TEXT;
  v_paid_paise BIGINT := 0;
  v_share_paise BIGINT := 0;
  v_net_paise BIGINT := 0;
  v_direction TEXT;
  v_body TEXT;
BEGIN
  IF NEW.status NOT IN ('pending', 'approved') THEN
    RETURN NEW;
  END IF;

  SELECT e.title, e.amount_paise, e.currency, e.group_id, e.creator_id, e.status
  INTO v_expense_title, v_expense_amount_paise, v_currency, v_group_id, v_creator_id, v_expense_status
  FROM public.expenses AS e
  WHERE e.id = NEW.expense_id
    AND e.status NOT IN ('deleted', 'voided', 'cancelled');

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  SELECT creator.display_name
  INTO v_creator_name
  FROM public.profiles AS creator
  WHERE creator.id = v_creator_id
    AND creator.deleted_at IS NULL;

  v_creator_name := COALESCE(NULLIF(pg_catalog.btrim(v_creator_name), ''), 'Someone');
  v_expense_title := COALESCE(NULLIF(pg_catalog.btrim(v_expense_title), ''), 'New expense');

  SELECT COALESCE(pg_catalog.sum(ep.amount_paise), 0)
  INTO v_paid_paise
  FROM public.expense_payers AS ep
  WHERE ep.expense_id = NEW.expense_id
    AND ep.user_id = NEW.user_id;

  SELECT COALESCE(pg_catalog.sum(es.amount_paise), 0)
  INTO v_share_paise
  FROM public.expense_shares AS es
  WHERE es.expense_id = NEW.expense_id
    AND es.user_id = NEW.user_id;

  v_net_paise := v_paid_paise - v_share_paise;
  v_direction := CASE
    WHEN v_net_paise > 0 THEN 'income'
    WHEN v_net_paise < 0 THEN 'outcome'
    ELSE 'neutral'
  END;

  IF v_net_paise > 0 THEN
    v_body := v_expense_title || ' • You lent +' || public.format_paise_display(v_currency, v_net_paise)
      || ' (Total ' || public.format_paise_display(v_currency, v_expense_amount_paise) || ')';
  ELSIF v_net_paise < 0 THEN
    v_body := v_expense_title || ' • You owe -' || public.format_paise_display(v_currency, v_net_paise)
      || ' (Total ' || public.format_paise_display(v_currency, v_expense_amount_paise) || ')';
  ELSE
    v_body := v_expense_title || ' • Total ' || public.format_paise_display(v_currency, v_expense_amount_paise);
  END IF;

  PERFORM public.insert_user_notification(
    NEW.user_id,
    'expense_added'::public.notification_type,
    v_creator_name || ' added an expense',
    v_body,
    pg_catalog.jsonb_build_object(
      'expense_id', NEW.expense_id,
      'group_id', v_group_id,
      'sender_id', v_creator_id,
      'amount_paise', v_expense_amount_paise,
      'net_paise', v_net_paise,
      'direction', v_direction
    )
  );

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.notify_on_expense_approval_insert() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.notify_on_settlement_event()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_target_user_id UUID;
  v_actor_id UUID;
  v_notification_type public.notification_type;
  v_actor_name TEXT;
  v_formatted_amount TEXT;
  v_title TEXT;
  v_body TEXT;
  v_event TEXT;
  v_direction TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'confirmed' THEN
      v_actor_id := COALESCE(auth.uid(), NEW.payer_id);
      v_target_user_id := CASE WHEN v_actor_id = NEW.payer_id THEN NEW.recipient_id ELSE NEW.payer_id END;
      v_notification_type := 'settlement_confirmed'::public.notification_type;
      v_event := 'settlement_confirmed';
      v_direction := CASE WHEN v_target_user_id = NEW.recipient_id THEN 'income' ELSE 'outcome' END;
    ELSIF NEW.status IN ('proposed', 'pending') THEN
      v_target_user_id := NEW.recipient_id;
      v_actor_id := NEW.payer_id;
      v_notification_type := 'settlement_proposed'::public.notification_type;
      v_event := 'settlement_proposed';
      v_direction := 'income';
    ELSE
      RETURN NEW;
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.status IS NOT DISTINCT FROM NEW.status
      OR NEW.status NOT IN ('confirmed', 'rejected', 'cancelled') THEN
      RETURN NEW;
    END IF;

    IF NEW.status = 'cancelled' THEN
      IF OLD.status NOT IN ('proposed', 'pending') THEN
        RETURN NEW;
      END IF;
      v_target_user_id := NEW.recipient_id;
      v_actor_id := NEW.payer_id;
      v_notification_type := 'settlement_rejected'::public.notification_type;
      v_event := 'settlement_cancelled';
      v_direction := 'neutral';
    ELSE
      v_target_user_id := NEW.payer_id;
      v_actor_id := NEW.recipient_id;
      v_notification_type := CASE NEW.status
        WHEN 'confirmed' THEN 'settlement_confirmed'::public.notification_type
        ELSE 'settlement_rejected'::public.notification_type
      END;
      v_event := 'settlement_' || NEW.status::TEXT;
      v_direction := CASE WHEN NEW.status = 'confirmed' THEN 'outcome' ELSE 'neutral' END;
    END IF;
  ELSE
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles AS recipient
    WHERE recipient.id = v_target_user_id
      AND recipient.deleted_at IS NULL
  ) THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.notification_preferences AS np
    WHERE np.user_id = v_target_user_id
      AND np.settlement_notifications = FALSE
  ) THEN
    RETURN NEW;
  END IF;

  SELECT actor.display_name
  INTO v_actor_name
  FROM public.profiles AS actor
  WHERE actor.id = v_actor_id
    AND actor.deleted_at IS NULL;

  v_actor_name := COALESCE(NULLIF(pg_catalog.btrim(v_actor_name), ''), 'Someone');
  v_formatted_amount := public.format_paise_display(NEW.currency, NEW.amount_paise);

  IF v_event = 'settlement_proposed' THEN
    v_title := pg_catalog.left(v_actor_name || ' proposed a settlement', 100);
    v_body := pg_catalog.left('Income +' || v_formatted_amount || ' — tap to confirm', 300);
  ELSIF v_event = 'settlement_confirmed' THEN
    v_title := pg_catalog.left(v_actor_name || ' recorded a settlement', 100);
    v_body := pg_catalog.left(v_formatted_amount || ' settled up', 300);
  ELSIF v_event = 'settlement_cancelled' THEN
    v_title := pg_catalog.left(v_actor_name || ' cancelled a settlement', 100);
    v_body := pg_catalog.left(v_formatted_amount || ' settlement was cancelled', 300);
  ELSE
    v_title := pg_catalog.left(v_actor_name || ' declined your settlement', 100);
    v_body := pg_catalog.left(v_formatted_amount || ' settlement was declined', 300);
  END IF;

  PERFORM public.insert_user_notification(
    v_target_user_id,
    v_notification_type,
    v_title,
    v_body,
    pg_catalog.jsonb_build_object(
      'event', v_event,
      'sender_id', v_actor_id,
      'friend_id', v_actor_id,
      'settlement_id', NEW.id,
      'group_id', NEW.group_id,
      'amount_paise', NEW.amount_paise,
      'direction', v_direction
    )
  );

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.notify_on_settlement_event() FROM PUBLIC, anon, authenticated;

-- =============================================================================
-- 3. INSTANT EXPENSE CREATION & UPDATE (NO BLOCKING APPROVAL STEP)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.create_expense_with_records(
  p_expense JSONB,
  p_payers JSONB,
  p_shares JSONB
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_creator_id UUID;
  v_idempotency_key TEXT;
  v_title TEXT;
  v_amount_paise BIGINT;
  v_currency TEXT;
  v_split_method public.split_method;
  v_group_id UUID;
  v_group public.groups%ROWTYPE;
  v_expense_date DATE;
  v_category TEXT;
  v_notes TEXT;
  v_expense public.expenses%ROWTYPE;
  v_expense_id UUID;
  v_payer_count BIGINT;
  v_payer_user_count BIGINT;
  v_payer_distinct_user_count BIGINT;
  v_payer_amount_count BIGINT;
  v_payer_total NUMERIC;
  v_share_count BIGINT;
  v_share_user_count BIGINT;
  v_share_distinct_user_count BIGINT;
  v_share_amount_count BIGINT;
  v_share_total NUMERIC;
  v_persisted_payer_count BIGINT;
  v_persisted_payer_total NUMERIC;
  v_persisted_share_count BIGINT;
  v_persisted_share_total NUMERIC;
  v_restore_voided BOOLEAN := FALSE;
  v_initial_status public.expense_status := 'confirmed'::public.expense_status;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.jsonb_typeof(p_expense) IS DISTINCT FROM 'object'
    OR pg_catalog.jsonb_typeof(p_payers) IS DISTINCT FROM 'array'
    OR pg_catalog.jsonb_typeof(p_shares) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Expense, payer, and share payloads have invalid shapes' USING ERRCODE = '22023';
  END IF;

  v_creator_id := (p_expense->>'creator_id')::UUID;
  v_idempotency_key := pg_catalog.btrim(p_expense->>'idempotency_key');
  v_title := pg_catalog.btrim(p_expense->>'title');
  v_amount_paise := (p_expense->>'amount_paise')::BIGINT;
  v_currency := p_expense->>'currency';
  v_split_method := (p_expense->>'split_method')::public.split_method;
  v_group_id := NULLIF(p_expense->>'group_id', '')::UUID;
  v_expense_date := (p_expense->>'expense_date')::DATE;
  v_category := NULLIF(p_expense->>'category', 'null');
  v_notes := NULLIF(p_expense->>'notes', 'null');

  IF v_creator_id IS NULL OR v_creator_id <> v_user_id THEN
    RAISE EXCEPTION 'Expense creator must be the authenticated user' USING ERRCODE = '42501';
  END IF;
  IF v_idempotency_key IS NULL OR pg_catalog.char_length(v_idempotency_key) NOT BETWEEN 16 AND 128 THEN
    RAISE EXCEPTION 'A valid expense idempotency key is required' USING ERRCODE = '22023';
  END IF;
  IF v_title IS NULL OR pg_catalog.char_length(v_title) NOT BETWEEN 1 AND 120
    OR v_amount_paise IS NULL OR v_amount_paise <= 0 OR v_amount_paise > 100000000000
    OR (v_notes IS NOT NULL AND pg_catalog.char_length(v_notes) > 500)
    OR (v_category IS NOT NULL AND pg_catalog.char_length(v_category) > 50)
    OR v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$'
    OR v_split_method IS NULL OR v_expense_date IS NULL THEN
    RAISE EXCEPTION 'Expense details are invalid' USING ERRCODE = '22023';
  END IF;
  IF v_group_id IS NOT NULL THEN
    SELECT * INTO v_group
    FROM public.groups AS g
    WHERE g.id = v_group_id;

    IF NOT FOUND OR v_group.archived_at IS NOT NULL THEN
      RAISE EXCEPTION 'Expenses cannot be added to an archived or missing group' USING ERRCODE = '22023';
    END IF;
    IF NOT public.is_group_member(v_user_id, v_group_id) THEN
      RAISE EXCEPTION 'Active group membership required to create this expense' USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT
    pg_catalog.count(*),
    pg_catalog.count(payer."userId"),
    pg_catalog.count(DISTINCT payer."userId"),
    pg_catalog.count(payer."amountPaise"),
    COALESCE(pg_catalog.sum(payer."amountPaise"), 0)
  INTO v_payer_count, v_payer_user_count, v_payer_distinct_user_count, v_payer_amount_count, v_payer_total
  FROM pg_catalog.jsonb_to_recordset(p_payers) AS payer("userId" UUID, "amountPaise" BIGINT);

  SELECT
    pg_catalog.count(*),
    pg_catalog.count(share."userId"),
    pg_catalog.count(DISTINCT share."userId"),
    pg_catalog.count(share."amountPaise"),
    COALESCE(pg_catalog.sum(share."amountPaise"), 0)
  INTO v_share_count, v_share_user_count, v_share_distinct_user_count, v_share_amount_count, v_share_total
  FROM pg_catalog.jsonb_to_recordset(p_shares) AS share("userId" UUID, "amountPaise" BIGINT);

  IF v_share_count > 100 OR v_payer_count > 50 THEN
    RAISE EXCEPTION 'Participant count exceeds maximum allowed limits' USING ERRCODE = '22023';
  END IF;

  IF v_payer_count = 0 OR v_payer_user_count <> v_payer_count
    OR v_payer_distinct_user_count <> v_payer_count
    OR v_payer_amount_count <> v_payer_count OR v_payer_total <> v_amount_paise
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.jsonb_to_recordset(p_payers) AS payer("amountPaise" BIGINT)
      WHERE payer."amountPaise" <= 0
    ) THEN
    RAISE EXCEPTION 'Payer contributions must be unique, positive, and equal the expense total'
      USING ERRCODE = '23514';
  END IF;

  IF v_share_count = 0 OR v_share_user_count <> v_share_count
    OR v_share_distinct_user_count <> v_share_count
    OR v_share_amount_count <> v_share_count OR v_share_total <> v_amount_paise
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.jsonb_to_recordset(p_shares) AS share("amountPaise" BIGINT)
      WHERE share."amountPaise" < 0
    ) THEN
    RAISE EXCEPTION 'Participant shares must be unique, non-negative, and equal the expense total'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    WITH participants AS (
      SELECT payer."userId" AS user_id
      FROM pg_catalog.jsonb_to_recordset(p_payers) AS payer("userId" UUID)
      UNION
      SELECT share."userId" AS user_id
      FROM pg_catalog.jsonb_to_recordset(p_shares) AS share("userId" UUID)
    )
    SELECT 1
    FROM participants AS p
    LEFT JOIN public.profiles AS prof ON prof.id = p.user_id
    WHERE prof.id IS NULL
      OR prof.deleted_at IS NOT NULL
      OR (
        v_group_id IS NOT NULL AND NOT EXISTS (
          SELECT 1
          FROM public.group_members AS gm
          WHERE gm.group_id = v_group_id
            AND gm.user_id = p.user_id
            AND gm.removed_at IS NULL
        )
      )
      OR (
        v_group_id IS NULL
        AND p.user_id <> v_user_id
        AND NOT public.are_friends(v_user_id, p.user_id)
      )
  ) THEN
    RAISE EXCEPTION 'All expense payers and participants must be active group members or accepted friends'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_idempotency_key, 0));

  SELECT *
  INTO v_expense
  FROM public.expenses
  WHERE idempotency_key = v_idempotency_key
  FOR UPDATE;

  IF FOUND THEN
    IF v_expense.creator_id <> v_creator_id
      OR v_expense.title IS DISTINCT FROM v_title
      OR v_expense.amount_paise IS DISTINCT FROM v_amount_paise
      OR v_expense.currency IS DISTINCT FROM v_currency
      OR v_expense.split_method IS DISTINCT FROM v_split_method
      OR v_expense.group_id IS DISTINCT FROM v_group_id
      OR v_expense.expense_date IS DISTINCT FROM v_expense_date
      OR v_expense.category IS DISTINCT FROM v_category
      OR v_expense.notes IS DISTINCT FROM v_notes THEN
      RAISE EXCEPTION 'Expense idempotency key was already used for different details'
        USING ERRCODE = '22023';
    END IF;

    IF v_expense.status = 'voided' AND v_expense.void_reason = 'Payers/shares insert failed' THEN
      v_restore_voided := TRUE;
    ELSIF v_expense.status IN ('deleted', 'voided', 'cancelled') THEN
      RAISE EXCEPTION 'Expense exists in a non-active state and requires manual reconciliation'
        USING ERRCODE = '22023';
    END IF;

    v_expense_id := v_expense.id;
  ELSE
    INSERT INTO public.expenses (
      title, amount_paise, currency, split_method, group_id, creator_id,
      expense_date, category, notes, idempotency_key, status
    )
    VALUES (
      v_title, v_amount_paise, v_currency, v_split_method, v_group_id, v_creator_id,
      v_expense_date, v_category, v_notes, v_idempotency_key, v_initial_status
    )
    RETURNING id INTO v_expense_id;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.expense_payers AS existing
    LEFT JOIN pg_catalog.jsonb_to_recordset(p_payers)
      AS expected("userId" UUID, "amountPaise" BIGINT)
      ON expected."userId" = existing.user_id
    WHERE existing.expense_id = v_expense_id
      AND (expected."userId" IS NULL OR expected."amountPaise" IS DISTINCT FROM existing.amount_paise)
  ) THEN
    RAISE EXCEPTION 'Existing payer records conflict with the retry payload' USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.expense_payers (expense_id, user_id, amount_paise)
  SELECT v_expense_id, expected."userId", expected."amountPaise"
  FROM pg_catalog.jsonb_to_recordset(p_payers) AS expected("userId" UUID, "amountPaise" BIGINT)
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.expense_payers AS existing
    WHERE existing.expense_id = v_expense_id
      AND existing.user_id = expected."userId"
  );

  IF EXISTS (
    SELECT 1
    FROM public.expense_shares AS existing
    LEFT JOIN pg_catalog.jsonb_to_recordset(p_shares)
      AS expected("userId" UUID, "amountPaise" BIGINT)
      ON expected."userId" = existing.user_id
    WHERE existing.expense_id = v_expense_id
      AND (expected."userId" IS NULL OR expected."amountPaise" IS DISTINCT FROM existing.amount_paise)
  ) THEN
    RAISE EXCEPTION 'Existing participant-share records conflict with the retry payload'
      USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.expense_shares (expense_id, user_id, amount_paise, percentage, share_weight)
  SELECT
    v_expense_id,
    expected."userId",
    expected."amountPaise",
    expected.percentage,
    expected."shareWeight"
  FROM pg_catalog.jsonb_to_recordset(p_shares) AS expected(
    "userId" UUID,
    "amountPaise" BIGINT,
    percentage NUMERIC,
    "shareWeight" NUMERIC
  )
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.expense_shares AS existing
    WHERE existing.expense_id = v_expense_id
      AND existing.user_id = expected."userId"
  );

  -- Record auto-approved participant records so trigger notifies participants cleanly without pending gate.
  INSERT INTO public.expense_approvals (expense_id, user_id, status, responded_at)
  SELECT v_expense_id, expected."userId", 'approved', pg_catalog.now()
  FROM pg_catalog.jsonb_to_recordset(p_shares) AS expected("userId" UUID)
  WHERE expected."userId" <> v_creator_id
    AND NOT EXISTS (
      SELECT 1
      FROM public.expense_approvals AS existing
      WHERE existing.expense_id = v_expense_id
        AND existing.user_id = expected."userId"
    );

  SELECT pg_catalog.count(*), COALESCE(pg_catalog.sum(amount_paise), 0)
  INTO v_persisted_payer_count, v_persisted_payer_total
  FROM public.expense_payers
  WHERE expense_id = v_expense_id;

  SELECT pg_catalog.count(*), COALESCE(pg_catalog.sum(amount_paise), 0)
  INTO v_persisted_share_count, v_persisted_share_total
  FROM public.expense_shares
  WHERE expense_id = v_expense_id;

  IF v_persisted_payer_count <> v_payer_count
    OR v_persisted_payer_total <> v_amount_paise
    OR v_persisted_share_count <> v_share_count
    OR v_persisted_share_total <> v_amount_paise THEN
    RAISE EXCEPTION 'Persisted payer and participant records do not reconcile with the expense total'
      USING ERRCODE = '23514';
  END IF;

  IF v_restore_voided THEN
    UPDATE public.expenses
    SET status = v_initial_status, voided_at = NULL, voided_by = NULL, void_reason = NULL
    WHERE id = v_expense_id;
  END IF;

  RETURN v_expense_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.create_expense_with_records(JSONB, JSONB, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_expense_with_records(JSONB, JSONB, JSONB) TO authenticated;

-- =============================================================================
-- 4. INSTANT SPLITWISE-PARITY SETTLEMENTS (RECORD PAID OR RECEIVED IN 1 STEP)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.record_instant_settlement(
  p_other_user_id UUID,
  p_amount_paise BIGINT,
  p_idempotency_key TEXT,
  p_direction TEXT DEFAULT 'paid',
  p_group_id UUID DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_caller_id UUID := auth.uid();
  v_payer_id UUID;
  v_recipient_id UUID;
  v_net_paise BIGINT;
  v_settlement_id UUID;
  v_existing public.settlements%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_currency TEXT := 'INR';
  v_idempotency_key TEXT;
BEGIN
  IF v_caller_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active account required' USING ERRCODE = '42501';
  END IF;

  IF p_other_user_id IS NULL OR p_other_user_id = v_caller_id THEN
    RAISE EXCEPTION 'Invalid settlement counterparty' USING ERRCODE = '22023';
  END IF;

  IF p_direction NOT IN ('paid', 'received') THEN
    RAISE EXCEPTION 'Settlement direction must be paid or received' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles AS prof
    WHERE prof.id = p_other_user_id
      AND prof.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Settlement counterparty account is inactive or unavailable' USING ERRCODE = '42501';
  END IF;

  IF p_amount_paise IS NULL OR p_amount_paise <= 0 OR p_amount_paise > 100000000000 THEN
    RAISE EXCEPTION 'Settlement amount must be positive' USING ERRCODE = '22023';
  END IF;

  v_idempotency_key := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  IF pg_catalog.char_length(v_idempotency_key) NOT BETWEEN 16 AND 128 THEN
    RAISE EXCEPTION 'A valid idempotency key is required' USING ERRCODE = '22023';
  END IF;

  IF p_direction = 'paid' THEN
    v_payer_id := v_caller_id;
    v_recipient_id := p_other_user_id;
  ELSE
    v_payer_id := p_other_user_id;
    v_recipient_id := v_caller_id;
  END IF;

  IF p_group_id IS NOT NULL THEN
    SELECT *
    INTO v_group
    FROM public.groups AS g
    WHERE g.id = p_group_id;

    IF NOT FOUND OR v_group.archived_at IS NOT NULL THEN
      RAISE EXCEPTION 'Group not found or archived' USING ERRCODE = '22023';
    END IF;

    IF NOT public.is_group_member(v_payer_id, p_group_id)
      OR NOT public.is_group_member(v_recipient_id, p_group_id) THEN
      RAISE EXCEPTION 'Both parties must be active members of this group' USING ERRCODE = '42501';
    END IF;

    v_currency := COALESCE(NULLIF(v_group.currency, ''), 'INR');
  END IF;

  SELECT * INTO v_existing
  FROM public.settlements
  WHERE idempotency_key = v_idempotency_key;
  IF FOUND THEN
    IF v_existing.payer_id = v_payer_id
      AND v_existing.recipient_id = v_recipient_id
      AND v_existing.amount_paise = p_amount_paise
      AND v_existing.group_id IS NOT DISTINCT FROM p_group_id THEN
      RETURN v_existing.id;
    END IF;
    RAISE EXCEPTION 'Idempotency key was already used for another settlement'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    LEAST(v_payer_id::TEXT, v_recipient_id::TEXT) || ':' ||
    GREATEST(v_payer_id::TEXT, v_recipient_id::TEXT), 0
  ));

  SELECT * INTO v_existing
  FROM public.settlements
  WHERE idempotency_key = v_idempotency_key;
  IF FOUND THEN
    IF v_existing.payer_id = v_payer_id
      AND v_existing.recipient_id = v_recipient_id
      AND v_existing.amount_paise = p_amount_paise
      AND v_existing.group_id IS NOT DISTINCT FROM p_group_id THEN
      RETURN v_existing.id;
    END IF;
    RAISE EXCEPTION 'Idempotency key was already used for another settlement'
      USING ERRCODE = '22023';
  END IF;

  IF p_group_id IS NOT NULL THEN
    SELECT net_paise INTO v_net_paise
    FROM public.get_group_balances(p_group_id)
    WHERE other_user_id = p_other_user_id;
  ELSE
    SELECT net_paise INTO v_net_paise
    FROM public.get_friend_balances()
    WHERE other_user_id = p_other_user_id;
  END IF;

  IF p_direction = 'paid' THEN
    IF COALESCE(v_net_paise, 0) >= 0 OR p_amount_paise > -v_net_paise THEN
      RAISE EXCEPTION 'Settlement amount exceeds the outstanding debt'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    IF COALESCE(v_net_paise, 0) <= 0 OR p_amount_paise > v_net_paise THEN
      RAISE EXCEPTION 'Settlement amount exceeds what this friend owes you'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  INSERT INTO public.settlements (
    payer_id, recipient_id, amount_paise, currency, group_id, idempotency_key, status, confirmed_at
  )
  VALUES (
    v_payer_id, v_recipient_id, p_amount_paise, v_currency, p_group_id, v_idempotency_key, 'confirmed', pg_catalog.now()
  )
  RETURNING id INTO v_settlement_id;

  RETURN v_settlement_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.record_instant_settlement(UUID, BIGINT, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_instant_settlement(UUID, BIGINT, TEXT, TEXT, UUID) TO authenticated;

-- Keep propose_settlement compatible while recording instant confirmed settlement
CREATE OR REPLACE FUNCTION public.propose_settlement(
  p_recipient_id UUID,
  p_amount_paise BIGINT,
  p_idempotency_key TEXT,
  p_group_id UUID DEFAULT NULL
)
RETURNS UUID
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
  SELECT public.record_instant_settlement(
    p_recipient_id,
    p_amount_paise,
    p_idempotency_key,
    'paid',
    p_group_id
  );
$function$;

REVOKE ALL ON FUNCTION public.propose_settlement(UUID, BIGINT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.propose_settlement(UUID, BIGINT, TEXT, UUID) TO authenticated;

-- =============================================================================
-- 5. NATIVE PUSH TOKENS (ANDROID FCM & IOS APNS)
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.native_push_tokens (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
  token TEXT NOT NULL CHECK (char_length(token) BETWEEN 16 AND 1024),
  device_label TEXT,
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT unique_native_push_platform_token UNIQUE (platform, token)
);

CREATE INDEX IF NOT EXISTS idx_native_push_tokens_user_id
  ON public.native_push_tokens (user_id);

ALTER TABLE public.native_push_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "active_account_required" ON public.native_push_tokens;
CREATE POLICY "active_account_required"
  ON public.native_push_tokens
  AS RESTRICTIVE
  FOR ALL
  TO authenticated
  USING (public.is_active_account())
  WITH CHECK (public.is_active_account());

DROP POLICY IF EXISTS "native_push_tokens_own" ON public.native_push_tokens;
CREATE POLICY "native_push_tokens_own"
  ON public.native_push_tokens
  FOR ALL
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

REVOKE ALL ON TABLE public.native_push_tokens FROM PUBLIC, anon;
GRANT SELECT, DELETE ON TABLE public.native_push_tokens TO authenticated;

CREATE OR REPLACE FUNCTION public.upsert_native_push_token(
  p_platform TEXT,
  p_token TEXT,
  p_device_label TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_platform TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_platform, '')));
  v_token TEXT := pg_catalog.btrim(COALESCE(p_token, ''));
  v_label TEXT := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_device_label, '')), 120), '');
  v_id UUID;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;
  IF v_platform NOT IN ('android', 'ios') OR pg_catalog.char_length(v_token) NOT BETWEEN 16 AND 1024 THEN
    RAISE EXCEPTION 'Invalid native push device token' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.native_push_tokens (user_id, platform, token, device_label, last_used_at)
  VALUES (v_user_id, v_platform, v_token, v_label, pg_catalog.now())
  ON CONFLICT (platform, token) DO UPDATE
  SET user_id = EXCLUDED.user_id,
      device_label = EXCLUDED.device_label,
      last_used_at = pg_catalog.now()
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.upsert_native_push_token(TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_native_push_token(TEXT, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_native_push_token(
  p_platform TEXT,
  p_token TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.native_push_tokens
  WHERE user_id = v_user_id
    AND platform = pg_catalog.lower(pg_catalog.btrim(COALESCE(p_platform, '')))
    AND token = pg_catalog.btrim(COALESCE(p_token, ''));
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_native_push_token(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_native_push_token(TEXT, TEXT) TO authenticated;

-- =============================================================================
-- 6. UPDATE_EXPENSE_WITH_RECORDS & DELETE_ACCOUNT CLEANUP
-- =============================================================================
CREATE OR REPLACE FUNCTION public.update_expense_with_records(
  p_expense_id UUID,
  p_expected_updated_at TIMESTAMPTZ,
  p_title TEXT,
  p_amount_paise BIGINT,
  p_expense_date DATE,
  p_notes TEXT,
  p_category TEXT,
  p_split_method TEXT DEFAULT NULL,
  p_payers JSONB DEFAULT NULL,
  p_shares JSONB DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_expense public.expenses%ROWTYPE;
  v_payer_count BIGINT;
  v_payer_total NUMERIC;
  v_share_count BIGINT;
  v_share_total NUMERIC;
  v_other_participant_count BIGINT;
  v_pair_key TEXT;
  v_new_status public.expense_status;
  v_material_change BOOLEAN;
  v_replace_splits BOOLEAN := FALSE;
  v_new_split_method public.split_method;
  v_new_payer_count BIGINT;
  v_new_payer_user_count BIGINT;
  v_new_payer_distinct_user_count BIGINT;
  v_new_payer_amount_count BIGINT;
  v_new_payer_total NUMERIC;
  v_new_share_count BIGINT;
  v_new_share_user_count BIGINT;
  v_new_share_distinct_user_count BIGINT;
  v_new_share_amount_count BIGINT;
  v_new_share_total NUMERIC;
  v_persisted_payer_count BIGINT;
  v_persisted_payer_total NUMERIC;
  v_persisted_share_count BIGINT;
  v_persisted_share_total NUMERIC;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF p_expense_id IS NULL OR p_expected_updated_at IS NULL
    OR p_title IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_title)) NOT BETWEEN 1 AND 120
    OR p_amount_paise IS NULL OR p_amount_paise <= 0 OR p_amount_paise > 100000000000
    OR p_expense_date IS NULL
    OR (p_notes IS NOT NULL AND pg_catalog.char_length(p_notes) > 500)
    OR (p_category IS NOT NULL AND pg_catalog.char_length(p_category) > 80) THEN
    RAISE EXCEPTION 'Expense details are invalid' USING ERRCODE = '22023';
  END IF;

  IF (p_payers IS NULL) IS DISTINCT FROM (p_shares IS NULL) THEN
    RAISE EXCEPTION 'Both payers and shares must be provided together when updating splits'
      USING ERRCODE = '22023';
  END IF;

  v_replace_splits := (p_payers IS NOT NULL AND p_shares IS NOT NULL);

  SELECT * INTO v_expense
  FROM public.expenses AS expense
  WHERE expense.id = p_expense_id;

  IF NOT FOUND OR v_expense.creator_id <> v_user_id THEN
    RAISE EXCEPTION 'Active expense creator required' USING ERRCODE = '42501';
  END IF;

  IF v_expense.group_id IS NOT NULL THEN
    IF NOT public.is_group_member(v_user_id, v_expense.group_id) THEN
      RAISE EXCEPTION 'Active group membership required to edit this expense' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.groups AS g
      WHERE g.id = v_expense.group_id AND g.archived_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'Cannot edit an expense in an archived group' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF v_expense.status NOT IN ('active', 'confirmed', 'pending_approval', 'disputed') THEN
    RAISE EXCEPTION 'Cannot edit an inactive or deleted expense' USING ERRCODE = '22023';
  END IF;

  IF v_expense.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'Expense changed since it was opened; reload and retry'
      USING ERRCODE = '40001';
  END IF;

  IF NOT v_replace_splits THEN
    IF p_split_method IS NOT NULL THEN
      BEGIN
        IF NULLIF(pg_catalog.btrim(p_split_method), '')::public.split_method IS DISTINCT FROM v_expense.split_method THEN
          RAISE EXCEPTION 'Payers and shares are required when changing the split method'
            USING ERRCODE = '22023';
        END IF;
      EXCEPTION
        WHEN invalid_text_representation THEN
          RAISE EXCEPTION 'Invalid split method' USING ERRCODE = '22023';
      END;
    END IF;

    IF p_amount_paise <> v_expense.amount_paise AND v_expense.split_method <> 'equal' THEN
      RAISE EXCEPTION 'Only equal-split amounts can be recalculated automatically'
        USING ERRCODE = '22023';
    END IF;

    IF p_amount_paise <> v_expense.amount_paise AND EXISTS (
      SELECT 1 FROM public.expense_items AS item WHERE item.expense_id = p_expense_id
    ) THEN
      RAISE EXCEPTION 'Itemized expense amounts must be edited with their line allocations'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    BEGIN
      v_new_split_method := COALESCE(
        NULLIF(pg_catalog.btrim(p_split_method), ''),
        v_expense.split_method::TEXT
      )::public.split_method;
    EXCEPTION
      WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'Invalid split method' USING ERRCODE = '22023';
    END;

    IF v_new_split_method = 'itemized' OR EXISTS (
      SELECT 1 FROM public.expense_items AS item WHERE item.expense_id = p_expense_id
    ) THEN
      RAISE EXCEPTION 'Itemized expense splits must be edited with their line allocations'
        USING ERRCODE = '22023';
    END IF;

    IF pg_catalog.jsonb_typeof(p_payers) IS DISTINCT FROM 'array'
      OR pg_catalog.jsonb_typeof(p_shares) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Payer and share payloads have invalid shapes' USING ERRCODE = '22023';
    END IF;

    SELECT
      pg_catalog.count(*),
      pg_catalog.count(payer."userId"),
      pg_catalog.count(DISTINCT payer."userId"),
      pg_catalog.count(payer."amountPaise"),
      COALESCE(pg_catalog.sum(payer."amountPaise"), 0)
    INTO
      v_new_payer_count,
      v_new_payer_user_count,
      v_new_payer_distinct_user_count,
      v_new_payer_amount_count,
      v_new_payer_total
    FROM pg_catalog.jsonb_to_recordset(p_payers) AS payer("userId" UUID, "amountPaise" BIGINT);

    SELECT
      pg_catalog.count(*),
      pg_catalog.count(share."userId"),
      pg_catalog.count(DISTINCT share."userId"),
      pg_catalog.count(share."amountPaise"),
      COALESCE(pg_catalog.sum(share."amountPaise"), 0)
    INTO
      v_new_share_count,
      v_new_share_user_count,
      v_new_share_distinct_user_count,
      v_new_share_amount_count,
      v_new_share_total
    FROM pg_catalog.jsonb_to_recordset(p_shares) AS share("userId" UUID, "amountPaise" BIGINT);

    IF v_new_share_count > 100 OR v_new_payer_count > 50 THEN
      RAISE EXCEPTION 'Participant count exceeds maximum allowed limits' USING ERRCODE = '22023';
    END IF;

    IF v_new_payer_count = 0 OR v_new_payer_user_count <> v_new_payer_count
      OR v_new_payer_distinct_user_count <> v_new_payer_count
      OR v_new_payer_amount_count <> v_new_payer_count
      OR v_new_payer_total <> p_amount_paise
      OR EXISTS (
        SELECT 1
        FROM pg_catalog.jsonb_to_recordset(p_payers) AS payer("amountPaise" BIGINT)
        WHERE payer."amountPaise" <= 0
      ) THEN
      RAISE EXCEPTION 'Payer contributions must be unique, positive, and equal the expense total'
        USING ERRCODE = '23514';
    END IF;

    IF v_new_share_count = 0 OR v_new_share_user_count <> v_new_share_count
      OR v_new_share_distinct_user_count <> v_new_share_count
      OR v_new_share_amount_count <> v_new_share_count
      OR v_new_share_total <> p_amount_paise
      OR EXISTS (
        SELECT 1
        FROM pg_catalog.jsonb_to_recordset(p_shares) AS share("amountPaise" BIGINT, percentage NUMERIC)
        WHERE share."amountPaise" < 0
          OR (share.percentage IS NOT NULL AND (share.percentage < 0 OR share.percentage > 100))
      ) THEN
      RAISE EXCEPTION 'Participant shares must be unique, non-negative, and equal the expense total'
        USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
      WITH participants AS (
        SELECT payer."userId" AS user_id
        FROM pg_catalog.jsonb_to_recordset(p_payers) AS payer("userId" UUID)
        UNION
        SELECT share."userId" AS user_id
        FROM pg_catalog.jsonb_to_recordset(p_shares) AS share("userId" UUID)
      )
      SELECT 1
      FROM participants AS p
      LEFT JOIN public.profiles AS prof ON prof.id = p.user_id
      WHERE prof.id IS NULL
        OR prof.deleted_at IS NOT NULL
        OR (
          v_expense.group_id IS NOT NULL AND NOT EXISTS (
            SELECT 1
            FROM public.group_members AS gm
            WHERE gm.group_id = v_expense.group_id
              AND gm.user_id = p.user_id
              AND gm.removed_at IS NULL
          )
        )
        OR (
          v_expense.group_id IS NULL
          AND p.user_id <> v_user_id
          AND NOT public.are_friends(v_user_id, p.user_id)
        )
    ) THEN
      RAISE EXCEPTION 'All expense payers and participants must be active group members or accepted friends'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT pg_catalog.count(*), COALESCE(pg_catalog.sum(payer.amount_paise), 0)
  INTO v_payer_count, v_payer_total
  FROM public.expense_payers AS payer
  WHERE payer.expense_id = p_expense_id;

  SELECT
    pg_catalog.count(*),
    COALESCE(pg_catalog.sum(share.amount_paise), 0),
    COALESCE(pg_catalog.count(CASE WHEN share.user_id <> v_expense.creator_id THEN 1 END), 0)
  INTO v_share_count, v_share_total, v_other_participant_count
  FROM public.expense_shares AS share
  WHERE share.expense_id = p_expense_id;

  IF v_payer_count = 0 OR v_share_count = 0
    OR v_payer_total <> v_expense.amount_paise
    OR v_share_total <> v_expense.amount_paise THEN
    RAISE EXCEPTION 'Existing expense payer and share totals do not reconcile'
      USING ERRCODE = '23514';
  END IF;

  IF NOT v_replace_splits AND p_amount_paise <> v_expense.amount_paise AND p_amount_paise < v_payer_count THEN
    RAISE EXCEPTION 'Updated total is too small to retain every payer'
      USING ERRCODE = '23514';
  END IF;

  FOR v_pair_key IN
    SELECT DISTINCT pair_key
    FROM (
      SELECT
        LEAST(payer.user_id::TEXT, share.user_id::TEXT) || ':' ||
        GREATEST(payer.user_id::TEXT, share.user_id::TEXT) AS pair_key
      FROM public.expense_payers AS payer
      CROSS JOIN public.expense_shares AS share
      WHERE payer.expense_id = p_expense_id
        AND share.expense_id = p_expense_id
        AND payer.user_id <> share.user_id
      UNION
      SELECT
        LEAST(new_payer."userId"::TEXT, new_share."userId"::TEXT) || ':' ||
        GREATEST(new_payer."userId"::TEXT, new_share."userId"::TEXT) AS pair_key
      FROM pg_catalog.jsonb_to_recordset(COALESCE(p_payers, '[]'::jsonb)) AS new_payer("userId" UUID)
      CROSS JOIN pg_catalog.jsonb_to_recordset(COALESCE(p_shares, '[]'::jsonb)) AS new_share("userId" UUID)
      WHERE v_replace_splits
        AND new_payer."userId" <> new_share."userId"
    ) AS all_pairs
    ORDER BY pair_key
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_pair_key, 0));
  END LOOP;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_expense_id::TEXT, 0));

  SELECT * INTO v_expense
  FROM public.expenses AS expense
  WHERE expense.id = p_expense_id
  FOR UPDATE;

  IF NOT FOUND OR v_expense.creator_id <> v_user_id THEN
    RAISE EXCEPTION 'Active expense creator required' USING ERRCODE = '42501';
  END IF;

  IF v_expense.group_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.groups AS g
    WHERE g.id = v_expense.group_id AND g.archived_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Cannot edit an expense in an archived group' USING ERRCODE = '22023';
  END IF;

  IF v_expense.status NOT IN ('active', 'confirmed', 'pending_approval', 'disputed') THEN
    RAISE EXCEPTION 'Cannot edit an inactive or deleted expense' USING ERRCODE = '22023';
  END IF;

  IF v_expense.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'Expense changed since it was opened; reload and retry'
      USING ERRCODE = '40001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.settlements AS s
    JOIN (
      SELECT payer.user_id AS payer_id, share.user_id AS share_id
      FROM public.expense_payers AS payer
      CROSS JOIN public.expense_shares AS share
      WHERE payer.expense_id = p_expense_id
        AND share.expense_id = p_expense_id
        AND payer.user_id <> share.user_id
      UNION
      SELECT new_payer."userId" AS payer_id, new_share."userId" AS share_id
      FROM pg_catalog.jsonb_to_recordset(COALESCE(p_payers, '[]'::jsonb)) AS new_payer("userId" UUID)
      CROSS JOIN pg_catalog.jsonb_to_recordset(COALESCE(p_shares, '[]'::jsonb)) AS new_share("userId" UUID)
      WHERE v_replace_splits
        AND new_payer."userId" <> new_share."userId"
    ) AS pairs
      ON (
        (s.payer_id = pairs.share_id AND s.recipient_id = pairs.payer_id) OR
        (s.payer_id = pairs.payer_id AND s.recipient_id = pairs.share_id)
      )
    WHERE (s.group_id IS NOT DISTINCT FROM v_expense.group_id)
      AND (
        s.status IN ('proposed', 'pending')
        OR (
          s.status = 'confirmed'
          AND v_expense.status IN ('active', 'confirmed')
          AND (s.confirmed_at IS NULL OR s.confirmed_at >= v_expense.created_at)
        )
      )
  ) THEN
    RAISE EXCEPTION 'Cannot edit expense while a related settlement is pending or confirmed'
      USING ERRCODE = '22023';
  END IF;

  IF v_replace_splits THEN
    DELETE FROM public.expense_payers WHERE expense_id = p_expense_id;
    INSERT INTO public.expense_payers (expense_id, user_id, amount_paise)
    SELECT p_expense_id, expected."userId", expected."amountPaise"
    FROM pg_catalog.jsonb_to_recordset(p_payers) AS expected("userId" UUID, "amountPaise" BIGINT);

    DELETE FROM public.expense_shares WHERE expense_id = p_expense_id;
    INSERT INTO public.expense_shares (expense_id, user_id, amount_paise, percentage, share_weight)
    SELECT
      p_expense_id,
      expected."userId",
      expected."amountPaise",
      expected.percentage,
      expected."shareWeight"
    FROM pg_catalog.jsonb_to_recordset(p_shares) AS expected(
      "userId" UUID,
      "amountPaise" BIGINT,
      percentage NUMERIC,
      "shareWeight" NUMERIC
    );

    SELECT pg_catalog.count(*), COALESCE(pg_catalog.sum(amount_paise), 0)
    INTO v_persisted_payer_count, v_persisted_payer_total
    FROM public.expense_payers
    WHERE expense_id = p_expense_id;

    SELECT
      pg_catalog.count(*),
      COALESCE(pg_catalog.sum(amount_paise), 0),
      COALESCE(pg_catalog.count(CASE WHEN user_id <> v_expense.creator_id THEN 1 END), 0)
    INTO v_persisted_share_count, v_persisted_share_total, v_other_participant_count
    FROM public.expense_shares
    WHERE expense_id = p_expense_id;

    IF v_persisted_payer_count <> v_new_payer_count
      OR v_persisted_payer_total <> p_amount_paise
      OR v_persisted_share_count <> v_new_share_count
      OR v_persisted_share_total <> p_amount_paise THEN
      RAISE EXCEPTION 'Persisted payer and participant records do not reconcile with the expense total'
        USING ERRCODE = '23514';
    END IF;

    DELETE FROM public.expense_approvals
    WHERE expense_id = p_expense_id
      AND user_id NOT IN (
        SELECT share.user_id
        FROM public.expense_shares AS share
        WHERE share.expense_id = p_expense_id
          AND share.user_id <> v_expense.creator_id
      );

    v_material_change := TRUE;
  ELSE
    v_new_split_method := v_expense.split_method;

    IF p_amount_paise <> v_expense.amount_paise THEN
      WITH participants AS (
        SELECT
          share.id,
          pg_catalog.row_number() OVER (ORDER BY share.user_id) AS position,
          pg_catalog.count(*) OVER () AS participant_count
        FROM public.expense_shares AS share
        WHERE share.expense_id = p_expense_id
      )
      UPDATE public.expense_shares AS share
      SET amount_paise = (p_amount_paise / participants.participant_count)
        + CASE WHEN participants.position <= p_amount_paise % participants.participant_count THEN 1 ELSE 0 END,
        percentage = NULL,
        share_weight = NULL
      FROM participants
      WHERE share.id = participants.id;

      WITH raw_amounts AS (
        SELECT
          payer.id,
          payer.user_id,
          payer.amount_paise::NUMERIC * (p_amount_paise - v_payer_count)::NUMERIC
            / v_expense.amount_paise::NUMERIC AS exact_amount
        FROM public.expense_payers AS payer
        WHERE payer.expense_id = p_expense_id
      ),
      base_amounts AS (
        SELECT
          raw_amounts.id,
          raw_amounts.user_id,
          pg_catalog.floor(raw_amounts.exact_amount)::BIGINT AS base_amount,
          raw_amounts.exact_amount - pg_catalog.floor(raw_amounts.exact_amount) AS remainder
        FROM raw_amounts
      ),
      ranked_amounts AS (
        SELECT
          base_amounts.id,
          base_amounts.base_amount,
          pg_catalog.row_number() OVER (
            ORDER BY base_amounts.remainder DESC, base_amounts.user_id
          ) AS remainder_rank,
          pg_catalog.sum(base_amounts.base_amount) OVER () AS base_total
        FROM base_amounts
      )
      UPDATE public.expense_payers AS payer
      SET amount_paise = 1 + ranked_amounts.base_amount
        + CASE WHEN ranked_amounts.remainder_rank <= p_amount_paise - v_payer_count - ranked_amounts.base_total THEN 1 ELSE 0 END
      FROM ranked_amounts
      WHERE payer.id = ranked_amounts.id;
    END IF;

    v_material_change :=
      p_amount_paise <> v_expense.amount_paise
      OR pg_catalog.btrim(p_title) IS DISTINCT FROM v_expense.title;
  END IF;

  -- Keep instant confirmed balance integrity on edits
  v_new_status := 'confirmed'::public.expense_status;
  IF v_other_participant_count = 0 THEN
    DELETE FROM public.expense_approvals WHERE expense_id = p_expense_id;
  ELSE
    INSERT INTO public.expense_approvals (expense_id, user_id, status, responded_at)
    SELECT p_expense_id, share.user_id, 'approved', pg_catalog.now()
    FROM public.expense_shares AS share
    WHERE share.expense_id = p_expense_id
      AND share.user_id <> v_expense.creator_id
    ON CONFLICT (expense_id, user_id) DO UPDATE
    SET status = 'approved',
        dispute_reason = NULL,
        dispute_category = NULL,
        responded_at = COALESCE(public.expense_approvals.responded_at, NOW()),
        updated_at = NOW();
  END IF;

  UPDATE public.expenses AS expense
  SET title = pg_catalog.btrim(p_title),
      amount_paise = p_amount_paise,
      expense_date = p_expense_date,
      notes = NULLIF(pg_catalog.btrim(p_notes), ''),
      category = NULLIF(pg_catalog.btrim(p_category), ''),
      split_method = v_new_split_method,
      status = v_new_status,
      updated_at = NOW()
  WHERE expense.id = p_expense_id;

  INSERT INTO public.expense_history (
    expense_id, changed_by, change_type, previous_data, new_data, changed_at
  ) VALUES (
    p_expense_id,
    v_user_id,
    'edited',
    pg_catalog.jsonb_build_object(
      'previous_amount_paise', v_expense.amount_paise,
      'previous_title', v_expense.title,
      'previous_split_method', v_expense.split_method,
      'previous_status', v_expense.status
    ),
    pg_catalog.jsonb_build_object(
      'new_amount_paise', p_amount_paise,
      'new_title', pg_catalog.btrim(p_title),
      'new_split_method', v_new_split_method,
      'new_status', v_new_status
    ),
    NOW()
  );

  RETURN p_expense_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.update_expense_with_records(
  UUID, TIMESTAMPTZ, TEXT, BIGINT, DATE, TEXT, TEXT, TEXT, JSONB, JSONB
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_expense_with_records(
  UUID, TIMESTAMPTZ, TEXT, BIGINT, DATE, TEXT, TEXT, TEXT, JSONB, JSONB
) TO authenticated;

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

  DELETE FROM public.native_push_tokens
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
