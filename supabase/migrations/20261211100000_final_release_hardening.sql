-- Migration: 20261211100000_final_release_hardening.sql
-- Purpose:
--   1. Backfill any remaining legacy 'proposed'/'pending' settlements -> 'confirmed'
--      to complete Splitwise instant-parity ledger consistency.
--   2. Add `get_user_group_net_balances()` RPC returning per-group net balance for
--      the active caller's groups (fixes HomePage 0-arg `get_group_balances()` call).
--   3. Add `get_counterparty_summary(UUID)` RPC so ledgers with deleted or
--      shared-group counterparties render sanitized metadata instead of dropping balances.
--   4. Guard `respond_to_expense_approval` so instant `'confirmed'` expenses cannot be
--      reverted or disputed after confirmation.
--   5. Enhance `search_discoverable_profiles(TEXT)` to strip leading `@` and match both
--      username prefixes and display names cleanly (prefix-bounded, max 15 results).
--   6. Enforce <= 10 native push tokens per user in `upsert_native_push_token` and
--      trim whitespace on `category`/`notes` in `create_expense_with_records`.

BEGIN;

-- =============================================================================
-- 1. BACKFILL ANY REMAINING PROPOSED/PENDING SETTLEMENTS TO CONFIRMED
-- =============================================================================
UPDATE public.settlements
SET status = 'confirmed',
    confirmed_at = COALESCE(confirmed_at, pg_catalog.now()),
    updated_at = pg_catalog.now()
WHERE status IN ('proposed', 'pending');

-- =============================================================================
-- 2. USER GROUP NET BALANCES RPC (1 CALL FOR HOME PAGE GROUP BALANCES)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.get_user_group_net_balances()
RETURNS TABLE (
  group_id UUID,
  net_paise BIGINT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT
    g.id AS group_id,
    COALESCE(pg_catalog.sum(b.net_paise), 0)::BIGINT AS net_paise
  FROM public.groups AS g
  INNER JOIN public.group_members AS gm
    ON gm.group_id = g.id
   AND gm.user_id = auth.uid()
   AND gm.removed_at IS NULL
  LEFT JOIN LATERAL public.get_group_balances_internal(g.id) AS b ON TRUE
  WHERE auth.uid() IS NOT NULL
    AND public.is_active_account()
    AND g.archived_at IS NULL
  GROUP BY g.id;
$function$;

REVOKE ALL ON FUNCTION public.get_user_group_net_balances() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_user_group_net_balances() TO authenticated;

-- =============================================================================
-- 3. SANITIZED COUNTERPARTY SUMMARY RPC (SUPPORTS DELETED USERS IN LEDGER)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.get_counterparty_summary(p_user_id UUID)
RETURNS TABLE (
  id UUID,
  username TEXT,
  display_name TEXT,
  avatar_url TEXT,
  bio TEXT,
  upi_id TEXT,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
  SELECT
    profile.id,
    CASE WHEN profile.deleted_at IS NOT NULL THEN 'deleted' ELSE profile.username END AS username,
    CASE WHEN profile.deleted_at IS NOT NULL THEN '[Deleted User]' ELSE profile.display_name END AS display_name,
    CASE WHEN profile.deleted_at IS NOT NULL THEN NULL::TEXT ELSE profile.avatar_url END AS avatar_url,
    CASE
      WHEN profile.deleted_at IS NOT NULL THEN NULL::TEXT
      WHEN profile.id = auth.uid() OR public.are_friends(auth.uid(), profile.id) THEN profile.bio
      ELSE NULL::TEXT
    END AS bio,
    CASE
      WHEN profile.deleted_at IS NOT NULL THEN NULL::TEXT
      WHEN profile.id = auth.uid() OR public.are_friends(auth.uid(), profile.id) THEN profile.upi_id
      ELSE NULL::TEXT
    END AS upi_id,
    profile.created_at,
    profile.updated_at,
    profile.deleted_at
  FROM public.profiles AS profile
  WHERE auth.uid() IS NOT NULL
    AND public.is_active_account()
    AND profile.id = p_user_id
    AND (
      profile.id = auth.uid()
      OR public.are_friends(auth.uid(), profile.id)
      OR EXISTS (
        SELECT 1
        FROM public.group_members AS gm_self
        JOIN public.group_members AS gm_other
          ON gm_other.group_id = gm_self.group_id
        WHERE gm_self.user_id = auth.uid()
          AND gm_self.removed_at IS NULL
          AND gm_other.user_id = profile.id
      )
      OR EXISTS (
        SELECT 1
        FROM public.expenses AS e
        WHERE (e.creator_id = profile.id AND public.can_access_expense(auth.uid(), e.id))
           OR EXISTS (
             SELECT 1
             FROM public.expense_payers AS ep
             WHERE ep.expense_id = e.id
               AND ep.user_id = profile.id
               AND public.can_access_expense(auth.uid(), e.id)
           )
           OR EXISTS (
             SELECT 1
             FROM public.expense_shares AS es
             WHERE es.expense_id = e.id
               AND es.user_id = profile.id
               AND public.can_access_expense(auth.uid(), e.id)
           )
      )
      OR EXISTS (
        SELECT 1
        FROM public.settlements AS s
        WHERE (s.payer_id = auth.uid() AND s.recipient_id = profile.id)
           OR (s.recipient_id = auth.uid() AND s.payer_id = profile.id)
      )
    );
$function$;

REVOKE ALL ON FUNCTION public.get_counterparty_summary(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_counterparty_summary(UUID) TO authenticated;

-- =============================================================================
-- 4. PROTECT CONFIRMED EXPENSES FROM RETROACTIVE DISPUTE / DOWNGRADE
-- =============================================================================
CREATE OR REPLACE FUNCTION public.respond_to_expense_approval(
  p_expense_id UUID,
  p_action TEXT,
  p_dispute_reason TEXT DEFAULT NULL,
  p_dispute_category TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_approval public.expense_approvals%ROWTYPE;
  v_expense public.expenses%ROWTYPE;
  v_all_approved BOOLEAN := FALSE;
  v_new_status public.expense_status;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF p_action NOT IN ('approve', 'dispute') THEN
    RAISE EXCEPTION 'Invalid approval action. Must be approve or dispute' USING ERRCODE = '22023';
  END IF;

  IF p_action = 'dispute' THEN
    IF p_dispute_reason IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_dispute_reason)) < 3 THEN
      RAISE EXCEPTION 'A valid dispute reason is required' USING ERRCODE = '22023';
    END IF;
    IF pg_catalog.char_length(p_dispute_reason) > 500
      OR (p_dispute_category IS NOT NULL AND pg_catalog.char_length(p_dispute_category) > 100) THEN
      RAISE EXCEPTION 'Dispute details exceed maximum allowed length' USING ERRCODE = '22023';
    END IF;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_expense_id::TEXT, 0));

  SELECT * INTO v_approval
  FROM public.expense_approvals
  WHERE expense_id = p_expense_id AND user_id = v_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'You are not a required participant for this expense approval'
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_expense
  FROM public.expenses
  WHERE id = p_expense_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_expense.status IN ('confirmed', 'active') THEN
    RAISE EXCEPTION 'Confirmed expenses cannot be approved or disputed'
      USING ERRCODE = '22023';
  END IF;

  IF v_expense.status IN ('deleted', 'voided', 'cancelled') THEN
    RAISE EXCEPTION 'Cannot approve or dispute an inactive or deleted expense'
      USING ERRCODE = '22023';
  END IF;

  IF p_action = 'approve' THEN
    UPDATE public.expense_approvals
    SET
      status = 'approved',
      dispute_reason = NULL,
      dispute_category = NULL,
      responded_at = NOW(),
      updated_at = NOW()
    WHERE id = v_approval.id;

    SELECT NOT EXISTS (
      SELECT 1 FROM public.expense_approvals
      WHERE expense_id = p_expense_id AND status <> 'approved'
    ) INTO v_all_approved;

    IF v_all_approved THEN
      v_new_status := 'confirmed';
      UPDATE public.expenses
      SET status = 'confirmed', updated_at = NOW()
      WHERE id = p_expense_id;
    ELSE
      v_new_status := 'pending_approval';
      UPDATE public.expenses
      SET status = 'pending_approval', updated_at = NOW()
      WHERE id = p_expense_id;
    END IF;

  ELSIF p_action = 'dispute' THEN
    UPDATE public.expense_approvals
    SET
      status = 'disputed',
      dispute_reason = NULLIF(pg_catalog.btrim(p_dispute_reason), ''),
      dispute_category = NULLIF(pg_catalog.btrim(p_dispute_category), ''),
      responded_at = NOW(),
      updated_at = NOW()
    WHERE id = v_approval.id;

    v_new_status := 'disputed';
    UPDATE public.expenses
    SET status = 'disputed', updated_at = NOW()
    WHERE id = p_expense_id;
  END IF;

  INSERT INTO public.expense_history (
    expense_id, changed_by, change_type, previous_data, new_data, changed_at
  ) VALUES (
    p_expense_id,
    v_user_id,
    'approval_' || p_action,
    pg_catalog.jsonb_build_object(
      'previous_approval_status', v_approval.status,
      'previous_expense_status', v_expense.status
    ),
    pg_catalog.jsonb_build_object(
      'new_approval_status', CASE WHEN p_action = 'approve' THEN 'approved' ELSE 'disputed' END,
      'new_expense_status', v_new_status,
      'dispute_reason', p_dispute_reason,
      'dispute_category', p_dispute_category
    ),
    NOW()
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'expense_id', p_expense_id,
    'action', p_action,
    'expense_status', v_new_status,
    'all_approved', v_all_approved
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.respond_to_expense_approval(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.respond_to_expense_approval(UUID, TEXT, TEXT, TEXT) TO authenticated;

-- =============================================================================
-- 5. SPLITWISE-STYLE FRIEND SEARCH (SUPPORT @HANDLE + DISPLAY NAME LOOKUP)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.search_discoverable_profiles(p_prefix TEXT)
RETURNS TABLE(
  id UUID,
  username TEXT,
  display_name TEXT,
  avatar_url TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_prefix TEXT;
  v_escaped TEXT;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  v_prefix := pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.btrim(COALESCE(p_prefix, '')), '^@+', ''));
  IF pg_catalog.char_length(v_prefix) < 2 OR pg_catalog.char_length(v_prefix) > 60 THEN
    RAISE EXCEPTION 'Search prefix must be between 2 and 60 characters' USING ERRCODE = '22023';
  END IF;

  v_escaped := pg_catalog.regexp_replace(v_prefix, '([\\_%])', '\\\1', 'g');

  RETURN QUERY
  SELECT
    p.id,
    p.username,
    p.display_name,
    p.avatar_url
  FROM public.profiles AS p
  WHERE p.deleted_at IS NULL
    AND p.id <> v_user_id
    AND (
      p.username ILIKE (v_escaped || '%') ESCAPE '\'
      OR p.display_name ILIKE ('%' || v_escaped || '%') ESCAPE '\'
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.friend_requests AS fr
      WHERE fr.status = 'blocked'
        AND (
          (fr.sender_id = v_user_id AND fr.receiver_id = p.id)
          OR (fr.receiver_id = v_user_id AND fr.sender_id = p.id)
        )
    )
  ORDER BY
    CASE
      WHEN p.username ILIKE (v_escaped || '%') ESCAPE '\' THEN 0
      WHEN p.display_name ILIKE (v_escaped || '%') ESCAPE '\' THEN 1
      ELSE 2
    END,
    p.username ASC
  LIMIT 15;
END;
$function$;

REVOKE ALL ON FUNCTION public.search_discoverable_profiles(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.search_discoverable_profiles(TEXT) TO authenticated;

-- =============================================================================
-- 6. NATIVE PUSH TOKEN CAP (MAX 10 DEVICES PER USER)
-- =============================================================================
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

  DELETE FROM public.native_push_tokens
  WHERE user_id = v_user_id
    AND id NOT IN (
      SELECT t.id
      FROM public.native_push_tokens AS t
      WHERE t.user_id = v_user_id
      ORDER BY t.last_used_at DESC, t.created_at DESC
      LIMIT 10
    );

  RETURN v_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.upsert_native_push_token(TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_native_push_token(TEXT, TEXT, TEXT) TO authenticated;

-- =============================================================================
-- 7. TRIM CATEGORY AND NOTES IN CREATE_EXPENSE_WITH_RECORDS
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
  v_category := NULLIF(pg_catalog.btrim(COALESCE(NULLIF(p_expense->>'category', 'null'), '')), '');
  v_notes := NULLIF(pg_catalog.btrim(COALESCE(NULLIF(p_expense->>'notes', 'null'), '')), '');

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

NOTIFY pgrst, 'reload schema';

COMMIT;
