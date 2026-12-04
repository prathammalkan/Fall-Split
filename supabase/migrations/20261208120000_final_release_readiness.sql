-- Migration: 20261208120000_final_release_readiness.sql
-- Final Release Readiness & Security Hardening:
--   1. SSRF, port, userinfo, and per-user endpoint cap (10) hardening in upsert_push_subscription.
--   2. Revoke direct authenticated UPDATE privileges & policy on public.expenses.
--   3. Group settlements in propose_settlement & respond_to_settlement, plus shared
--      compute_expense_pair_allocations helper and get_group_member_balances RPC.
--   4. Group & friend management RPCs: update_group_details, add_friend_to_group,
--      set_group_member_role, remove_group_member, delete_group, hardened leave_group,
--      send_friend_request, unfriend, and archived/blocked checks in accept_invitation,
--      create_expense_with_records, and update_expense_with_records.
--   5. Recurring expense bounds & update_recurring_expense, detach_expense_receipt,
--      search_discoverable_profiles, and tightened profiles_connected_select RLS.
--   6. profiles bio/upi_id length CHECK constraints, notification_preferences
--      enforcement in triggers/add_expense_comment/send_payment_reminder (24h cooldown),
--      and comment status/rate guards.

BEGIN;

-- =============================================================================
-- 1. WEB PUSH SUBSCRIPTION SSRF & ENDPOINT CAP HARDENING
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
  v_authority TEXT;
  v_host TEXT;
  v_port TEXT;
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

  -- Reject embedded userinfo (user:pass@host) and non-443 ports
  IF v_endpoint ~ '^https://[^/@]*@' THEN
    RAISE EXCEPTION 'Push endpoint URL cannot contain embedded credentials' USING ERRCODE = '22023';
  END IF;

  v_authority := pg_catalog.split_part(
    pg_catalog.split_part(
      pg_catalog.split_part(pg_catalog.substr(v_endpoint, 9), '/', 1),
      '?',
      1
    ),
    '#',
    1
  );

  IF v_authority = '' OR v_authority ~ '@' THEN
    RAISE EXCEPTION 'Push endpoint authority is invalid' USING ERRCODE = '22023';
  END IF;

  -- Reject bracketed IPv6 literals ([::1], [fe80:...], [fc..]/[fd..], [::ffff:...], etc.)
  IF v_authority ~ '^\[' THEN
    RAISE EXCEPTION 'Push endpoint host cannot be an IPv6 literal' USING ERRCODE = '22023';
  END IF;

  IF v_endpoint ~ '^https://[^/:]+:[0-9]+' THEN
    v_port := pg_catalog.split_part(v_authority, ':', 2);
    IF v_port <> '443' OR v_authority !~ '^[^:]+:443$' THEN
      RAISE EXCEPTION 'Push endpoint must use default HTTPS port 443' USING ERRCODE = '22023';
    END IF;
    v_host := pg_catalog.split_part(v_authority, ':', 1);
  ELSIF v_authority ~ ':' THEN
    RAISE EXCEPTION 'Push endpoint authority is invalid' USING ERRCODE = '22023';
  ELSE
    v_host := v_authority;
  END IF;

  v_host := pg_catalog.lower(pg_catalog.regexp_replace(v_host, '\.+$', ''));

  IF v_host = ''
    OR v_host !~ '\.'
    OR v_host = 'localhost'
    OR v_host ~ '\.(local|internal|localhost)$'
    OR v_host ~ '^(127|10|0)\.'
    OR v_host ~ '^192\.168\.'
    OR v_host ~ '^169\.254\.'
    OR v_host ~ '^172\.(1[6-9]|2[0-9]|3[0-1])\.'
    OR v_host ~ '^100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\.'
    OR v_host ~ '^[0-9.]+$' THEN
    RAISE EXCEPTION 'Push endpoint host is not allowed' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('push_sub:' || v_user_id::TEXT, 0)
  );

  -- Cap active push endpoints per user to 10 by pruning oldest rows beyond 9 before upsert
  DELETE FROM public.push_subscriptions
  WHERE user_id = v_user_id
    AND endpoint <> v_endpoint
    AND id NOT IN (
      SELECT ps.id
      FROM public.push_subscriptions AS ps
      WHERE ps.user_id = v_user_id
        AND ps.endpoint <> v_endpoint
      ORDER BY ps.last_used_at DESC NULLS LAST, ps.created_at DESC, ps.id DESC
      LIMIT 9
    );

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

-- =============================================================================
-- 2. REVOKE DIRECT UPDATE ON PUBLIC.EXPENSES
-- =============================================================================
REVOKE UPDATE ON TABLE public.expenses FROM authenticated;
DROP POLICY IF EXISTS "expenses_creator_update" ON public.expenses;

-- =============================================================================
-- 3. SHARED EXPENSE ALLOCATION HELPER & GROUP MEMBER BALANCES
-- =============================================================================
CREATE OR REPLACE FUNCTION public.compute_expense_pair_allocations(
  p_expense_id UUID
)
RETURNS TABLE(
  expense_id UUID,
  group_id UUID,
  payer_id UUID,
  participant_id UUID,
  amount_paise BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_expense RECORD;
  v_payer_ids UUID[];
  v_payer_amounts BIGINT[];
  v_participant_ids UUID[];
  v_participant_shares BIGINT[];
  v_base BIGINT[][];
  v_remainders NUMERIC[][];
  v_selected BOOLEAN[][];
  v_row_remaining INTEGER[];
  v_column_remaining INTEGER[];
  v_parent INTEGER[];
  v_queue INTEGER[];
  v_node_count INTEGER;
  v_payer_count INTEGER;
  v_participant_count INTEGER;
  v_total_paid BIGINT;
  v_total_shares BIGINT;
  v_row_base BIGINT;
  v_column_base BIGINT;
  v_numerator NUMERIC;
  v_start_row INTEGER;
  v_head INTEGER;
  v_node INTEGER;
  v_candidate INTEGER;
  v_column_node INTEGER;
  v_row_node INTEGER;
  v_previous_column_node INTEGER;
  v_endpoint INTEGER;
  v_i INTEGER;
  v_j INTEGER;
BEGIN
  IF p_expense_id IS NULL THEN
    RETURN;
  END IF;

  SELECT expense.id, expense.group_id, expense.amount_paise
  INTO v_expense
  FROM public.expenses AS expense
  WHERE expense.id = p_expense_id
    AND expense.status IN ('active', 'confirmed');

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT
    pg_catalog.array_agg(payer.user_id ORDER BY payer.user_id),
    pg_catalog.array_agg(payer.amount_paise ORDER BY payer.user_id),
    pg_catalog.sum(payer.amount_paise)
  INTO v_payer_ids, v_payer_amounts, v_total_paid
  FROM public.expense_payers AS payer
  WHERE payer.expense_id = v_expense.id;

  SELECT
    pg_catalog.array_agg(share.user_id ORDER BY share.user_id),
    pg_catalog.array_agg(share.amount_paise ORDER BY share.user_id),
    pg_catalog.sum(share.amount_paise)
  INTO v_participant_ids, v_participant_shares, v_total_shares
  FROM public.expense_shares AS share
  WHERE share.expense_id = v_expense.id;

  IF v_payer_ids IS NULL OR v_participant_ids IS NULL
    OR v_total_paid IS NULL OR v_total_shares IS NULL THEN
    RAISE EXCEPTION 'Active expense % is missing payers or participant shares', v_expense.id
      USING ERRCODE = '23514';
  END IF;

  IF v_total_paid <= 0
    OR v_total_paid <> v_total_shares
    OR v_total_paid <> v_expense.amount_paise THEN
    RAISE EXCEPTION 'Active expense % payer, share, and total amounts do not reconcile', v_expense.id
      USING ERRCODE = '23514';
  END IF;

  v_payer_count := pg_catalog.array_length(v_payer_ids, 1);
  v_participant_count := pg_catalog.array_length(v_participant_ids, 1);
  v_node_count := v_payer_count + v_participant_count;
  v_base := pg_catalog.array_fill(0::BIGINT, ARRAY[v_participant_count, v_payer_count]);
  v_remainders := pg_catalog.array_fill(0::NUMERIC, ARRAY[v_participant_count, v_payer_count]);
  v_selected := pg_catalog.array_fill(FALSE, ARRAY[v_participant_count, v_payer_count]);
  v_row_remaining := pg_catalog.array_fill(0, ARRAY[v_participant_count]);
  v_column_remaining := pg_catalog.array_fill(0, ARRAY[v_payer_count]);

  FOR v_i IN 1..v_participant_count LOOP
    v_row_base := 0;
    FOR v_j IN 1..v_payer_count LOOP
      v_numerator := v_participant_shares[v_i]::NUMERIC * v_payer_amounts[v_j]::NUMERIC;
      v_base[v_i][v_j] := pg_catalog.floor(v_numerator / v_total_paid)::BIGINT;
      v_remainders[v_i][v_j] := pg_catalog.mod(v_numerator, v_total_paid::NUMERIC);
      v_row_base := v_row_base + v_base[v_i][v_j];
    END LOOP;
    v_row_remaining[v_i] := (v_participant_shares[v_i] - v_row_base)::INTEGER;
  END LOOP;

  FOR v_j IN 1..v_payer_count LOOP
    v_column_base := 0;
    FOR v_i IN 1..v_participant_count LOOP
      v_column_base := v_column_base + v_base[v_i][v_j];
    END LOOP;
    v_column_remaining[v_j] := (v_payer_amounts[v_j] - v_column_base)::INTEGER;
  END LOOP;

  FOR v_start_row IN 1..v_participant_count LOOP
    WHILE v_row_remaining[v_start_row] > 0 LOOP
      v_parent := pg_catalog.array_fill(0, ARRAY[v_node_count]);
      v_queue := ARRAY[v_start_row];
      v_parent[v_start_row] := -1;
      v_head := 1;
      v_endpoint := 0;

      WHILE v_head <= pg_catalog.cardinality(v_queue) AND v_endpoint = 0 LOOP
        v_node := v_queue[v_head];
        v_head := v_head + 1;

        IF v_node <= v_participant_count THEN
          FOR v_candidate IN
            SELECT candidate.idx
            FROM pg_catalog.generate_series(1, v_payer_count) AS candidate(idx)
            ORDER BY v_remainders[v_node][candidate.idx] DESC, v_payer_ids[candidate.idx]
          LOOP
            v_column_node := v_participant_count + v_candidate;
            IF v_remainders[v_node][v_candidate] > 0
              AND NOT v_selected[v_node][v_candidate]
              AND v_parent[v_column_node] = 0 THEN
              v_parent[v_column_node] := v_node;
              v_queue := pg_catalog.array_append(v_queue, v_column_node);
              IF v_column_remaining[v_candidate] > 0 THEN
                v_endpoint := v_column_node;
                EXIT;
              END IF;
            END IF;
          END LOOP;
        ELSE
          v_j := v_node - v_participant_count;
          FOR v_candidate IN 1..v_participant_count LOOP
            IF v_selected[v_candidate][v_j] AND v_parent[v_candidate] = 0 THEN
              v_parent[v_candidate] := v_node;
              v_queue := pg_catalog.array_append(v_queue, v_candidate);
            END IF;
          END LOOP;
        END IF;
      END LOOP;

      IF v_endpoint = 0 THEN
        RAISE EXCEPTION 'Could not reconcile integer-paise allocation for expense %', v_expense.id
          USING ERRCODE = '23514';
      END IF;

      v_column_node := v_endpoint;
      LOOP
        v_row_node := v_parent[v_column_node];
        v_j := v_column_node - v_participant_count;
        v_selected[v_row_node][v_j] := TRUE;
        IF v_row_node = v_start_row THEN
          EXIT;
        END IF;
        v_previous_column_node := v_parent[v_row_node];
        v_selected[v_row_node][v_previous_column_node - v_participant_count] := FALSE;
        v_column_node := v_previous_column_node;
      END LOOP;

      v_row_remaining[v_start_row] := v_row_remaining[v_start_row] - 1;
      v_column_remaining[v_endpoint - v_participant_count]
        := v_column_remaining[v_endpoint - v_participant_count] - 1;
    END LOOP;
  END LOOP;

  FOR v_j IN 1..v_payer_count LOOP
    IF v_column_remaining[v_j] <> 0 THEN
      RAISE EXCEPTION 'Could not reconcile payer totals for expense %', v_expense.id
        USING ERRCODE = '23514';
    END IF;
  END LOOP;

  FOR v_i IN 1..v_participant_count LOOP
    FOR v_j IN 1..v_payer_count LOOP
      expense_id := v_expense.id;
      group_id := v_expense.group_id;
      payer_id := v_payer_ids[v_j];
      participant_id := v_participant_ids[v_i];
      amount_paise := v_base[v_i][v_j] + CASE WHEN v_selected[v_i][v_j] THEN 1 ELSE 0 END;
      RETURN NEXT;
    END LOOP;
  END LOOP;
END;
$function$;

REVOKE ALL ON FUNCTION public.compute_expense_pair_allocations(UUID) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.expense_pair_allocations(
  p_user_id UUID,
  p_group_id UUID
)
RETURNS TABLE(
  expense_id UUID,
  group_id UUID,
  payer_id UUID,
  participant_id UUID,
  amount_paise BIGINT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
  SELECT alloc.expense_id, alloc.group_id, alloc.payer_id, alloc.participant_id, alloc.amount_paise
  FROM public.expenses AS expense
  CROSS JOIN LATERAL public.compute_expense_pair_allocations(expense.id) AS alloc
  WHERE p_user_id IS NOT NULL
    AND expense.status IN ('active', 'confirmed')
    AND (p_group_id IS NULL OR expense.group_id = p_group_id)
    AND (
      EXISTS (
        SELECT 1 FROM public.expense_payers AS payer
        WHERE payer.expense_id = expense.id AND payer.user_id = p_user_id
      )
      OR EXISTS (
        SELECT 1 FROM public.expense_shares AS share
        WHERE share.expense_id = expense.id AND share.user_id = p_user_id
      )
    )
  ORDER BY expense.id;
$function$;

REVOKE ALL ON FUNCTION public.expense_pair_allocations(UUID, UUID) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_group_member_balances(p_group_id UUID)
RETURNS TABLE(
  from_user_id UUID,
  to_user_id UUID,
  amount_paise BIGINT
)
LANGUAGE plpgsql
STABLE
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

  IF p_group_id IS NULL OR NOT public.is_group_member(v_user_id, p_group_id) THEN
    RAISE EXCEPTION 'Active group membership required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  WITH allocations AS MATERIALIZED (
    SELECT alloc.payer_id, alloc.participant_id, alloc.amount_paise
    FROM public.expenses AS expense
    CROSS JOIN LATERAL public.compute_expense_pair_allocations(expense.id) AS alloc
    WHERE expense.status IN ('active', 'confirmed')
      AND expense.group_id = p_group_id
      AND alloc.payer_id <> alloc.participant_id
      AND alloc.amount_paise > 0
  ),
  directed_flows AS (
    -- participant owes payer (+amount from participant -> payer)
    SELECT
      LEAST(a.participant_id, a.payer_id) AS user_a,
      GREATEST(a.participant_id, a.payer_id) AS user_b,
      CASE
        WHEN a.participant_id < a.payer_id THEN a.amount_paise
        ELSE -a.amount_paise
      END AS delta_paise
    FROM allocations AS a

    UNION ALL

    -- confirmed settlement reduces payer's debt to recipient (-amount from payer -> recipient)
    SELECT
      LEAST(s.payer_id, s.recipient_id) AS user_a,
      GREATEST(s.payer_id, s.recipient_id) AS user_b,
      CASE
        WHEN s.payer_id < s.recipient_id THEN -s.amount_paise
        ELSE s.amount_paise
      END AS delta_paise
    FROM public.settlements AS s
    WHERE s.group_id = p_group_id
      AND s.status = 'confirmed'
      AND s.payer_id <> s.recipient_id
  ),
  pair_nets AS (
    SELECT
      df.user_a,
      df.user_b,
      pg_catalog.sum(df.delta_paise)::BIGINT AS net_a_to_b
    FROM directed_flows AS df
    GROUP BY df.user_a, df.user_b
    HAVING pg_catalog.sum(df.delta_paise) <> 0
  )
  SELECT
    CASE WHEN pn.net_a_to_b > 0 THEN pn.user_a ELSE pn.user_b END AS from_user_id,
    CASE WHEN pn.net_a_to_b > 0 THEN pn.user_b ELSE pn.user_a END AS to_user_id,
    pg_catalog.abs(pn.net_a_to_b)::BIGINT AS amount_paise
  FROM pair_nets AS pn
  ORDER BY from_user_id, to_user_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_group_member_balances(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_group_member_balances(UUID) TO authenticated;

-- =============================================================================
-- 4. GROUP SETTLEMENTS (PROPOSE_SETTLEMENT & RESPOND_TO_SETTLEMENT)
-- =============================================================================
DROP FUNCTION IF EXISTS public.propose_settlement(UUID, BIGINT, TEXT);
DROP FUNCTION IF EXISTS public.propose_settlement_internal(UUID, BIGINT, TEXT);
DROP FUNCTION IF EXISTS public.respond_to_settlement_internal(UUID, TEXT);

CREATE OR REPLACE FUNCTION public.propose_settlement(
  p_recipient_id UUID,
  p_amount_paise BIGINT,
  p_idempotency_key TEXT,
  p_group_id UUID DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_payer_id UUID := auth.uid();
  v_net_paise BIGINT;
  v_settlement_id UUID;
  v_existing public.settlements%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_currency TEXT := 'INR';
  v_idempotency_key TEXT;
BEGIN
  IF v_payer_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active account required' USING ERRCODE = '42501';
  END IF;

  IF p_recipient_id IS NULL OR p_recipient_id = v_payer_id THEN
    RAISE EXCEPTION 'Invalid settlement recipient' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles AS prof
    WHERE prof.id = p_recipient_id
      AND prof.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Settlement recipient account is inactive or unavailable' USING ERRCODE = '42501';
  END IF;

  IF p_amount_paise IS NULL OR p_amount_paise <= 0 OR p_amount_paise > 100000000000 THEN
    RAISE EXCEPTION 'Settlement amount must be positive' USING ERRCODE = '22023';
  END IF;

  v_idempotency_key := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  IF pg_catalog.char_length(v_idempotency_key) NOT BETWEEN 16 AND 128 THEN
    RAISE EXCEPTION 'A valid idempotency key is required' USING ERRCODE = '22023';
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
      OR NOT EXISTS (
        SELECT 1
        FROM public.group_members AS gm
        WHERE gm.group_id = p_group_id
          AND gm.user_id = p_recipient_id
          AND gm.removed_at IS NULL
      ) THEN
      RAISE EXCEPTION 'Both parties must be active members of this group' USING ERRCODE = '42501';
    END IF;

    v_currency := COALESCE(NULLIF(v_group.currency, ''), 'INR');
  END IF;

  SELECT * INTO v_existing
  FROM public.settlements
  WHERE idempotency_key = v_idempotency_key;
  IF FOUND THEN
    IF v_existing.payer_id = v_payer_id
      AND v_existing.recipient_id = p_recipient_id
      AND v_existing.amount_paise = p_amount_paise
      AND v_existing.group_id IS NOT DISTINCT FROM p_group_id THEN
      RETURN v_existing.id;
    END IF;
    RAISE EXCEPTION 'Idempotency key was already used for another settlement'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    LEAST(v_payer_id::TEXT, p_recipient_id::TEXT) || ':' ||
    GREATEST(v_payer_id::TEXT, p_recipient_id::TEXT), 0
  ));

  SELECT * INTO v_existing
  FROM public.settlements
  WHERE idempotency_key = v_idempotency_key;
  IF FOUND THEN
    IF v_existing.payer_id = v_payer_id
      AND v_existing.recipient_id = p_recipient_id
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
    WHERE other_user_id = p_recipient_id;
  ELSE
    SELECT net_paise INTO v_net_paise
    FROM public.get_friend_balances()
    WHERE other_user_id = p_recipient_id;
  END IF;

  IF COALESCE(v_net_paise, 0) >= 0 OR p_amount_paise > -v_net_paise THEN
    RAISE EXCEPTION 'Settlement amount exceeds the outstanding debt'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.settlements (
    payer_id, recipient_id, amount_paise, currency, group_id, idempotency_key, status
  )
  VALUES (
    v_payer_id, p_recipient_id, p_amount_paise, v_currency, p_group_id, v_idempotency_key, 'proposed'
  )
  RETURNING id INTO v_settlement_id;

  RETURN v_settlement_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.propose_settlement(UUID, BIGINT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.propose_settlement(UUID, BIGINT, TEXT, UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.respond_to_settlement(
  p_settlement_id UUID,
  p_action TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_caller_id UUID := auth.uid();
  v_settlement public.settlements%ROWTYPE;
  v_net_paise BIGINT;
BEGIN
  IF v_caller_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active account required' USING ERRCODE = '42501';
  END IF;

  IF p_action IS NULL OR p_action NOT IN ('confirm', 'reject') THEN
    RAISE EXCEPTION 'Invalid settlement action' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_settlement
  FROM public.settlements
  WHERE id = p_settlement_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Settlement not found' USING ERRCODE = 'P0002';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    LEAST(v_settlement.payer_id::TEXT, v_settlement.recipient_id::TEXT) || ':' ||
    GREATEST(v_settlement.payer_id::TEXT, v_settlement.recipient_id::TEXT), 0
  ));

  SELECT * INTO v_settlement
  FROM public.settlements
  WHERE id = p_settlement_id
  FOR UPDATE;

  IF v_settlement.recipient_id <> v_caller_id THEN
    RAISE EXCEPTION 'Only the recipient can respond to this settlement'
      USING ERRCODE = '42501';
  END IF;

  IF v_settlement.status NOT IN ('proposed', 'pending') THEN
    RAISE EXCEPTION 'Settlement is no longer awaiting confirmation'
      USING ERRCODE = '22023';
  END IF;

  IF p_action = 'confirm' THEN
    IF v_settlement.group_id IS NOT NULL THEN
      IF NOT public.is_group_member(v_caller_id, v_settlement.group_id) THEN
        RAISE EXCEPTION 'Active group membership required to confirm this settlement'
          USING ERRCODE = '42501';
      END IF;
      SELECT net_paise INTO v_net_paise
      FROM public.get_group_balances(v_settlement.group_id)
      WHERE other_user_id = v_settlement.payer_id;
    ELSE
      SELECT net_paise INTO v_net_paise
      FROM public.get_friend_balances()
      WHERE other_user_id = v_settlement.payer_id;
    END IF;

    IF COALESCE(v_net_paise, 0) < v_settlement.amount_paise THEN
      RAISE EXCEPTION 'Settlement exceeds the remaining outstanding debt'
        USING ERRCODE = '22023';
    END IF;

    UPDATE public.settlements
    SET status = 'confirmed', confirmed_at = pg_catalog.now()
    WHERE id = p_settlement_id;
  ELSE
    UPDATE public.settlements
    SET status = 'rejected', rejected_at = pg_catalog.now()
    WHERE id = p_settlement_id;
  END IF;

  RETURN p_settlement_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.respond_to_settlement(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.respond_to_settlement(UUID, TEXT) TO authenticated;

-- =============================================================================
-- 5. GROUP & FRIEND MANAGEMENT RPCS + ARCHIVED/BLOCKED LIFECYCLE GUARDS
-- =============================================================================
CREATE OR REPLACE FUNCTION public.update_group_details(
  p_group_id UUID,
  p_name TEXT,
  p_description TEXT DEFAULT NULL,
  p_type TEXT DEFAULT 'custom'
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_name TEXT;
  v_description TEXT;
  v_type public.group_type;
  v_group public.groups%ROWTYPE;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NULL THEN
    RAISE EXCEPTION 'Group ID is required' USING ERRCODE = '22023';
  END IF;

  IF NOT public.is_group_admin(v_user_id, p_group_id) THEN
    RAISE EXCEPTION 'Only group admins can update group details' USING ERRCODE = '42501';
  END IF;

  v_name := pg_catalog.btrim(COALESCE(p_name, ''));
  v_description := NULLIF(pg_catalog.btrim(COALESCE(p_description, '')), '');

  IF pg_catalog.char_length(v_name) NOT BETWEEN 1 AND 60
    OR (v_description IS NOT NULL AND pg_catalog.char_length(v_description) > 240) THEN
    RAISE EXCEPTION 'Group name (1-60 chars) or description (<= 240 chars) is invalid'
      USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_type := pg_catalog.btrim(COALESCE(p_type, ''))::public.group_type;
  EXCEPTION
    WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'Invalid group type' USING ERRCODE = '22023';
  END;

  SELECT *
  INTO v_group
  FROM public.groups AS g
  WHERE g.id = p_group_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Group not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_group.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot update details of an archived group' USING ERRCODE = '22023';
  END IF;

  UPDATE public.groups
  SET name = v_name,
      description = v_description,
      type = v_type,
      updated_at = pg_catalog.now()
  WHERE id = p_group_id;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.update_group_details(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_group_details(UUID, TEXT, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.add_friend_to_group(
  p_group_id UUID,
  p_friend_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_group public.groups%ROWTYPE;
  v_member_count BIGINT;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NULL OR p_friend_id IS NULL OR p_friend_id = v_user_id THEN
    RAISE EXCEPTION 'Valid group ID and friend ID are required' USING ERRCODE = '22023';
  END IF;

  IF NOT public.is_group_admin(v_user_id, p_group_id) THEN
    RAISE EXCEPTION 'Only group admins can add members' USING ERRCODE = '42501';
  END IF;

  IF NOT public.are_friends(v_user_id, p_friend_id) THEN
    RAISE EXCEPTION 'You can only add accepted friends to a group' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles AS prof
    WHERE prof.id = p_friend_id
      AND prof.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Target user account is inactive or unavailable' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('group:' || p_group_id::TEXT, 0)
  );

  SELECT *
  INTO v_group
  FROM public.groups AS g
  WHERE g.id = p_group_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Group not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_group.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot add members to an archived group' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.group_members AS gm
    WHERE gm.group_id = p_group_id
      AND gm.user_id = p_friend_id
      AND gm.removed_at IS NULL
  ) THEN
    RETURN TRUE;
  END IF;

  SELECT pg_catalog.count(*)
  INTO v_member_count
  FROM public.group_members AS gm
  WHERE gm.group_id = p_group_id
    AND gm.removed_at IS NULL;

  IF v_member_count >= 50 THEN
    RAISE EXCEPTION 'Group cannot exceed 50 active members' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.group_members (group_id, user_id, role, invited_by, joined_at, removed_at)
  VALUES (p_group_id, p_friend_id, 'member', v_user_id, pg_catalog.now(), NULL)
  ON CONFLICT (group_id, user_id) DO UPDATE
  SET removed_at = NULL,
      role = 'member',
      invited_by = v_user_id,
      joined_at = pg_catalog.now();

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.add_friend_to_group(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_friend_to_group(UUID, UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_group_member_role(
  p_group_id UUID,
  p_member_id UUID,
  p_role TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_target public.group_members%ROWTYPE;
  v_admin_count BIGINT;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NULL OR p_member_id IS NULL OR p_role IS NULL OR p_role NOT IN ('admin', 'member') THEN
    RAISE EXCEPTION 'Valid group ID, member ID, and role (admin or member) are required'
      USING ERRCODE = '22023';
  END IF;

  IF NOT public.is_group_admin(v_user_id, p_group_id) THEN
    RAISE EXCEPTION 'Only group admins can update member roles' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.groups AS g
    WHERE g.id = p_group_id AND g.archived_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Cannot modify roles in an archived group' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('group:' || p_group_id::TEXT, 0)
  );

  SELECT *
  INTO v_target
  FROM public.group_members AS gm
  WHERE gm.group_id = p_group_id
    AND gm.user_id = p_member_id
    AND gm.removed_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active group member not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_target.role = 'admin' AND p_role = 'member' THEN
    SELECT pg_catalog.count(*)
    INTO v_admin_count
    FROM public.group_members AS gm
    WHERE gm.group_id = p_group_id
      AND gm.role = 'admin'
      AND gm.removed_at IS NULL;

    IF v_admin_count <= 1 THEN
      RAISE EXCEPTION 'Group must retain at least one active admin' USING ERRCODE = '22023';
    END IF;
  END IF;

  UPDATE public.group_members
  SET role = p_role::public.member_role
  WHERE id = v_target.id;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.set_group_member_role(UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_group_member_role(UUID, UUID, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.remove_group_member(
  p_group_id UUID,
  p_member_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_target public.group_members%ROWTYPE;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NULL OR p_member_id IS NULL THEN
    RAISE EXCEPTION 'Valid group ID and member ID are required' USING ERRCODE = '22023';
  END IF;

  IF p_member_id = v_user_id THEN
    RAISE EXCEPTION 'Use leave_group to remove yourself from a group' USING ERRCODE = '22023';
  END IF;

  IF NOT public.is_group_admin(v_user_id, p_group_id) THEN
    RAISE EXCEPTION 'Only group admins can remove members' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.groups AS g
    WHERE g.id = p_group_id AND g.archived_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Cannot remove members from an archived group' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('group:' || p_group_id::TEXT, 0)
  );

  SELECT *
  INTO v_target
  FROM public.group_members AS gm
  WHERE gm.group_id = p_group_id
    AND gm.user_id = p_member_id
    AND gm.removed_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active group member not found' USING ERRCODE = 'P0002';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.get_group_member_balances(p_group_id) AS b
    WHERE b.from_user_id = p_member_id OR b.to_user_id = p_member_id
  ) THEN
    RAISE EXCEPTION 'Cannot remove member with unsettled balances in this group'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.settlements AS s
    WHERE s.group_id = p_group_id
      AND s.status IN ('proposed', 'pending')
      AND (s.payer_id = p_member_id OR s.recipient_id = p_member_id)
  ) THEN
    RAISE EXCEPTION 'Cannot remove member with pending settlements in this group'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.group_members
  SET removed_at = pg_catalog.now()
  WHERE id = v_target.id;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.remove_group_member(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_group_member(UUID, UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_group(p_group_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_group public.groups%ROWTYPE;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NULL THEN
    RAISE EXCEPTION 'Group ID is required' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('group:' || p_group_id::TEXT, 0)
  );

  SELECT *
  INTO v_group
  FROM public.groups AS g
  WHERE g.id = p_group_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Group not found' USING ERRCODE = 'P0002';
  END IF;

  IF NOT (
    public.is_group_admin(v_user_id, p_group_id)
    OR (v_group.creator_id = v_user_id AND public.is_group_member(v_user_id, p_group_id))
  ) THEN
    RAISE EXCEPTION 'Only a group admin or active creator can delete this group'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.expenses AS e
    WHERE e.group_id = p_group_id
      AND e.status NOT IN ('deleted', 'cancelled', 'voided')
  ) THEN
    RAISE EXCEPTION 'Cannot delete group while active or pending expenses exist'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.settlements AS s
    WHERE s.group_id = p_group_id
      AND s.status IN ('proposed', 'pending')
  ) THEN
    RAISE EXCEPTION 'Cannot delete group while settlements are pending'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.recurring_expenses
  SET active = FALSE,
      group_id = NULL,
      updated_at = pg_catalog.now()
  WHERE group_id = p_group_id;

  UPDATE public.group_members
  SET removed_at = pg_catalog.now()
  WHERE group_id = p_group_id
    AND removed_at IS NULL;

  UPDATE public.invitation_tokens
  SET revoked_at = pg_catalog.now()
  WHERE type = 'group'
    AND target_id = p_group_id
    AND revoked_at IS NULL;

  -- Hard-delete only when no historical ledger rows reference groups(id)
  -- (settlements.group_id is protected by settlement_history_immutable).
  IF NOT EXISTS (SELECT 1 FROM public.expenses WHERE group_id = p_group_id)
    AND NOT EXISTS (SELECT 1 FROM public.settlements WHERE group_id = p_group_id) THEN
    DELETE FROM public.groups
    WHERE id = p_group_id;
  ELSE
    UPDATE public.groups
    SET archived_at = COALESCE(archived_at, pg_catalog.now()),
        updated_at = pg_catalog.now()
    WHERE id = p_group_id;
  END IF;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_group(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_group(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.leave_group(p_group_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_member public.group_members%ROWTYPE;
  v_other_member_count BIGINT;
  v_other_admin_count BIGINT;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active account required' USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NULL THEN
    RAISE EXCEPTION 'Group ID is required' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('group:' || p_group_id::TEXT, 0)
  );

  SELECT *
  INTO v_member
  FROM public.group_members AS gm
  WHERE gm.group_id = p_group_id
    AND gm.user_id = v_user_id
    AND gm.removed_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active group membership not found' USING ERRCODE = 'P0002';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.get_group_balances(p_group_id) AS gb
    WHERE gb.net_paise <> 0
  ) OR EXISTS (
    SELECT 1
    FROM public.settlements AS s
    WHERE s.group_id = p_group_id
      AND s.status IN ('proposed', 'pending')
      AND (s.payer_id = v_user_id OR s.recipient_id = v_user_id)
  ) THEN
    RAISE EXCEPTION 'Cannot leave group with unsettled balances or pending settlements'
      USING ERRCODE = '22023';
  END IF;

  IF v_member.role = 'admin' THEN
    SELECT pg_catalog.count(*)
    INTO v_other_member_count
    FROM public.group_members AS gm
    WHERE gm.group_id = p_group_id
      AND gm.user_id <> v_user_id
      AND gm.removed_at IS NULL;

    SELECT pg_catalog.count(*)
    INTO v_other_admin_count
    FROM public.group_members AS gm
    WHERE gm.group_id = p_group_id
      AND gm.user_id <> v_user_id
      AND gm.role = 'admin'
      AND gm.removed_at IS NULL;

    IF v_other_member_count > 0 AND v_other_admin_count = 0 THEN
      RAISE EXCEPTION 'Promote another member to admin before leaving this group'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  UPDATE public.group_members
  SET removed_at = pg_catalog.now()
  WHERE id = v_member.id;
END;
$function$;

REVOKE ALL ON FUNCTION public.leave_group(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.leave_group(UUID) TO authenticated;

-- Harden accept_invitation against archived groups, member cap, and blocked friend pairs
DROP FUNCTION IF EXISTS public.accept_invitation_internal(TEXT);

CREATE OR REPLACE FUNCTION public.accept_invitation(p_token TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_token_record public.invitation_tokens%ROWTYPE;
  v_caller_id UUID := auth.uid();
  v_existing_req public.friend_requests%ROWTYPE;
  v_group public.groups%ROWTYPE;
  v_member_count BIGINT;
  v_result JSONB;
BEGIN
  IF v_caller_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active account required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_token_record
  FROM public.invitation_tokens
  WHERE token = p_token
    AND revoked_at IS NULL
    AND (expires_at IS NULL OR expires_at > pg_catalog.now())
    AND use_count < max_uses
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('error', 'Invalid, expired, or exhausted invitation token');
  END IF;

  IF v_token_record.creator_id = v_caller_id THEN
    RETURN pg_catalog.jsonb_build_object('error', 'Cannot use your own invitation');
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles AS creator_prof
    WHERE creator_prof.id = v_token_record.creator_id
      AND creator_prof.deleted_at IS NULL
  ) THEN
    RETURN pg_catalog.jsonb_build_object('error', 'Invitation creator account is no longer active');
  END IF;

  IF v_token_record.type = 'friend' THEN
    SELECT * INTO v_existing_req
    FROM public.friend_requests
    WHERE LEAST(sender_id::text, receiver_id::text) = LEAST(v_token_record.creator_id::text, v_caller_id::text)
      AND GREATEST(sender_id::text, receiver_id::text) = GREATEST(v_token_record.creator_id::text, v_caller_id::text)
    FOR UPDATE;

    IF FOUND THEN
      IF v_existing_req.status = 'blocked' THEN
        RETURN pg_catalog.jsonb_build_object('error', 'Cannot accept invitation because this pair is blocked');
      END IF;
      IF v_existing_req.status = 'accepted' THEN
        RETURN pg_catalog.jsonb_build_object('error', 'Already friends');
      END IF;
      UPDATE public.friend_requests
      SET status = 'accepted', updated_at = pg_catalog.now()
      WHERE id = v_existing_req.id;
    ELSE
      INSERT INTO public.friend_requests (sender_id, receiver_id, status)
      VALUES (v_token_record.creator_id, v_caller_id, 'accepted');
    END IF;

    UPDATE public.invitation_tokens
    SET use_count = use_count + 1
    WHERE id = v_token_record.id;

    v_result := pg_catalog.jsonb_build_object(
      'success', true,
      'type', 'friend',
      'friendId', v_token_record.creator_id
    );

  ELSIF v_token_record.type = 'group' THEN
    IF v_token_record.target_id IS NULL THEN
      RETURN pg_catalog.jsonb_build_object('error', 'Invalid group invitation: no group specified');
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('group:' || v_token_record.target_id::TEXT, 0)
    );

    SELECT * INTO v_group
    FROM public.groups
    WHERE id = v_token_record.target_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('error', 'Group not found');
    END IF;

    IF v_group.archived_at IS NOT NULL THEN
      RETURN pg_catalog.jsonb_build_object('error', 'Cannot join an archived group');
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.group_members
      WHERE group_id = v_token_record.target_id
        AND user_id = v_caller_id
        AND removed_at IS NULL
    ) THEN
      RETURN pg_catalog.jsonb_build_object('error', 'Already a member of this group');
    END IF;

    SELECT pg_catalog.count(*)
    INTO v_member_count
    FROM public.group_members
    WHERE group_id = v_token_record.target_id
      AND removed_at IS NULL;

    IF v_member_count >= 50 THEN
      RETURN pg_catalog.jsonb_build_object('error', 'Group has reached the maximum of 50 active members');
    END IF;

    INSERT INTO public.group_members (group_id, user_id, role, invited_by, joined_at, removed_at)
    VALUES (v_token_record.target_id, v_caller_id, 'member', v_token_record.creator_id, pg_catalog.now(), NULL)
    ON CONFLICT (group_id, user_id) DO UPDATE
      SET removed_at = NULL,
          role       = 'member',
          invited_by = v_token_record.creator_id,
          joined_at  = pg_catalog.now();

    UPDATE public.invitation_tokens
    SET use_count = use_count + 1
    WHERE id = v_token_record.id;

    v_result := pg_catalog.jsonb_build_object(
      'success', true,
      'type', 'group',
      'groupId', v_token_record.target_id
    );

  ELSE
    RETURN pg_catalog.jsonb_build_object('error', 'Unknown invitation type');
  END IF;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.accept_invitation(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accept_invitation(TEXT) TO authenticated;

-- Reject creating expenses in archived groups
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
  v_other_participant_count BIGINT;
  v_initial_status public.expense_status;
  v_persisted_payer_count BIGINT;
  v_persisted_payer_total NUMERIC;
  v_persisted_share_count BIGINT;
  v_persisted_share_total NUMERIC;
  v_restore_voided BOOLEAN := FALSE;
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
    IF NOT public.is_group_member(v_user_id, v_group_id) THEN
      RAISE EXCEPTION 'Active group membership required to create this expense' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.groups AS g
      WHERE g.id = v_group_id AND g.archived_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'Cannot create an expense in an archived group' USING ERRCODE = '22023';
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
    COALESCE(pg_catalog.sum(share."amountPaise"), 0),
    COALESCE(pg_catalog.count(CASE WHEN share."userId" <> v_creator_id THEN 1 END), 0)
  INTO v_share_count, v_share_user_count, v_share_distinct_user_count, v_share_amount_count, v_share_total, v_other_participant_count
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

  IF v_other_participant_count > 0 THEN
    v_initial_status := 'pending_approval'::public.expense_status;
  ELSE
    v_initial_status := 'confirmed'::public.expense_status;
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

  INSERT INTO public.expense_approvals (expense_id, user_id, status)
  SELECT v_expense_id, expected."userId", 'pending'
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

-- Reject updating expenses in archived groups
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

  IF v_other_participant_count = 0 THEN
    v_new_status := 'confirmed'::public.expense_status;
    DELETE FROM public.expense_approvals WHERE expense_id = p_expense_id;
  ELSIF v_material_change THEN
    v_new_status := 'pending_approval'::public.expense_status;

    INSERT INTO public.expense_approvals (expense_id, user_id, status)
    SELECT p_expense_id, share.user_id, 'pending'
    FROM public.expense_shares AS share
    WHERE share.expense_id = p_expense_id
      AND share.user_id <> v_expense.creator_id
    ON CONFLICT (expense_id, user_id) DO UPDATE
    SET status = 'pending',
        dispute_reason = NULL,
        dispute_category = NULL,
        responded_at = NULL,
        updated_at = NOW();
  ELSE
    v_new_status := v_expense.status;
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
    CASE WHEN v_material_change THEN 'update_with_approval_invalidation' ELSE 'edited' END,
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

-- Friend management RPCs
CREATE OR REPLACE FUNCTION public.send_friend_request(p_receiver_id UUID)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_existing public.friend_requests%ROWTYPE;
  v_request_id UUID;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF p_receiver_id IS NULL OR p_receiver_id = v_user_id THEN
    RAISE EXCEPTION 'Valid receiver user ID is required' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles AS prof
    WHERE prof.id = p_receiver_id
      AND prof.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Recipient account is inactive or unavailable' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    LEAST(v_user_id::TEXT, p_receiver_id::TEXT) || ':' ||
    GREATEST(v_user_id::TEXT, p_receiver_id::TEXT), 0
  ));

  SELECT *
  INTO v_existing
  FROM public.friend_requests AS fr
  WHERE LEAST(fr.sender_id::text, fr.receiver_id::text) = LEAST(v_user_id::text, p_receiver_id::text)
    AND GREATEST(fr.sender_id::text, fr.receiver_id::text) = GREATEST(v_user_id::text, p_receiver_id::text)
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.status = 'blocked' THEN
      RAISE EXCEPTION 'Cannot send friend request to this user' USING ERRCODE = '42501';
    END IF;

    IF v_existing.status IN ('accepted', 'pending') THEN
      RETURN v_existing.id;
    END IF;

    -- Reset rejected or cancelled pair cleanly into a fresh pending request from caller
    UPDATE public.friend_requests
    SET sender_id = v_user_id,
        receiver_id = p_receiver_id,
        status = 'pending',
        updated_at = pg_catalog.now()
    WHERE id = v_existing.id
    RETURNING id INTO v_request_id;

    RETURN v_request_id;
  END IF;

  INSERT INTO public.friend_requests (sender_id, receiver_id, status)
  VALUES (v_user_id, p_receiver_id, 'pending')
  RETURNING id INTO v_request_id;

  RETURN v_request_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.send_friend_request(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.send_friend_request(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.unfriend(p_friend_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_existing public.friend_requests%ROWTYPE;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF p_friend_id IS NULL OR p_friend_id = v_user_id THEN
    RAISE EXCEPTION 'Valid friend ID is required' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    LEAST(v_user_id::TEXT, p_friend_id::TEXT) || ':' ||
    GREATEST(v_user_id::TEXT, p_friend_id::TEXT), 0
  ));

  SELECT *
  INTO v_existing
  FROM public.friend_requests AS fr
  WHERE LEAST(fr.sender_id::text, fr.receiver_id::text) = LEAST(v_user_id::text, p_friend_id::text)
    AND GREATEST(fr.sender_id::text, fr.receiver_id::text) = GREATEST(v_user_id::text, p_friend_id::text)
    AND fr.status = 'accepted'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Accepted friendship not found' USING ERRCODE = 'P0002';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.get_friend_balances() AS fb
    WHERE fb.other_user_id = p_friend_id
      AND fb.net_paise <> 0
  ) THEN
    RAISE EXCEPTION 'Cannot unfriend while a balance remains unsettled' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.settlements AS s
    WHERE s.status IN ('proposed', 'pending')
      AND (
        (s.payer_id = v_user_id AND s.recipient_id = p_friend_id)
        OR (s.payer_id = p_friend_id AND s.recipient_id = v_user_id)
      )
  ) THEN
    RAISE EXCEPTION 'Cannot unfriend while a settlement is pending' USING ERRCODE = '22023';
  END IF;

  UPDATE public.friend_requests
  SET status = 'cancelled',
      updated_at = pg_catalog.now()
  WHERE id = v_existing.id;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.unfriend(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unfriend(UUID) TO authenticated;

-- =============================================================================
-- 6. RECURRING EXPENSES, RECEIPT DETACH, AND PROFILE DISCOVERY HARDENING
-- =============================================================================
CREATE OR REPLACE FUNCTION public.create_recurring_expense(
  p_title TEXT,
  p_amount_paise BIGINT,
  p_frequency TEXT,
  p_next_run_date DATE,
  p_group_id UUID DEFAULT NULL,
  p_category TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL,
  p_split_method TEXT DEFAULT 'equal',
  p_payers JSONB DEFAULT '[]'::jsonb,
  p_shares JSONB DEFAULT '[]'::jsonb
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_title TEXT;
  v_category TEXT;
  v_notes TEXT;
  v_split_method public.split_method;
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
  v_active_rule_count BIGINT;
  v_recurring_id UUID;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  v_title := pg_catalog.btrim(p_title);
  v_category := NULLIF(pg_catalog.btrim(p_category), '');
  v_notes := NULLIF(pg_catalog.btrim(p_notes), '');

  IF v_title IS NULL OR pg_catalog.char_length(v_title) NOT BETWEEN 1 AND 120
    OR p_amount_paise IS NULL OR p_amount_paise <= 0 OR p_amount_paise > 100000000000
    OR p_frequency IS NULL OR p_frequency NOT IN ('weekly', 'biweekly', 'monthly', 'yearly')
    OR p_next_run_date IS NULL
    OR p_next_run_date < (CURRENT_DATE - INTERVAL '1 day')::DATE
    OR (v_category IS NOT NULL AND pg_catalog.char_length(v_category) > 50)
    OR (v_notes IS NOT NULL AND pg_catalog.char_length(v_notes) > 500) THEN
    RAISE EXCEPTION 'Recurring expense details are invalid' USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_split_method := COALESCE(NULLIF(pg_catalog.btrim(p_split_method), ''), 'equal')::public.split_method;
  EXCEPTION
    WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'Invalid split method for recurring expense' USING ERRCODE = '22023';
  END;

  IF v_split_method = 'itemized' THEN
    RAISE EXCEPTION 'Recurring expenses do not support itemized splits' USING ERRCODE = '22023';
  END IF;

  IF p_group_id IS NOT NULL THEN
    IF NOT public.is_group_member(v_user_id, p_group_id) THEN
      RAISE EXCEPTION 'Active group membership required to create this recurring expense'
        USING ERRCODE = '42501';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.groups AS g
      WHERE g.id = p_group_id AND g.archived_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'Cannot create a recurring expense in an archived group'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('recurring:' || v_user_id::TEXT, 0)
  );

  SELECT pg_catalog.count(*)
  INTO v_active_rule_count
  FROM public.recurring_expenses AS r
  WHERE r.creator_id = v_user_id
    AND r.active = TRUE;

  IF v_active_rule_count >= 50 THEN
    RAISE EXCEPTION 'Maximum of 50 active recurring expenses allowed per user'
      USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.jsonb_typeof(p_payers) IS DISTINCT FROM 'array'
    OR pg_catalog.jsonb_typeof(p_shares) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Recurring payer and share payloads must be arrays' USING ERRCODE = '22023';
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
    OR v_payer_amount_count <> v_payer_count OR v_payer_total <> p_amount_paise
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
    OR v_share_amount_count <> v_share_count OR v_share_total <> p_amount_paise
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
        p_group_id IS NOT NULL AND NOT EXISTS (
          SELECT 1
          FROM public.group_members AS gm
          WHERE gm.group_id = p_group_id
            AND gm.user_id = p.user_id
            AND gm.removed_at IS NULL
        )
      )
      OR (
        p_group_id IS NULL
        AND p.user_id <> v_user_id
        AND NOT public.are_friends(v_user_id, p.user_id)
      )
  ) THEN
    RAISE EXCEPTION 'All expense payers and participants must be active group members or accepted friends'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.recurring_expenses (
    creator_id, group_id, title, amount_paise, category, notes,
    split_method, payers_json, shares_json, frequency, next_run_date, active
  )
  VALUES (
    v_user_id, p_group_id, v_title, p_amount_paise, v_category, v_notes,
    v_split_method, p_payers, p_shares, p_frequency, p_next_run_date, TRUE
  )
  RETURNING id INTO v_recurring_id;

  RETURN v_recurring_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.create_recurring_expense(
  TEXT, BIGINT, TEXT, DATE, UUID, TEXT, TEXT, TEXT, JSONB, JSONB
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_recurring_expense(
  TEXT, BIGINT, TEXT, DATE, UUID, TEXT, TEXT, TEXT, JSONB, JSONB
) TO authenticated;

CREATE OR REPLACE FUNCTION public.update_recurring_expense(
  p_recurring_id UUID,
  p_title TEXT,
  p_amount_paise BIGINT,
  p_frequency TEXT,
  p_next_run_date DATE,
  p_category TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_rule public.recurring_expenses%ROWTYPE;
  v_title TEXT;
  v_category TEXT;
  v_notes TEXT;
  v_payer_count BIGINT;
  v_new_payers JSONB;
  v_new_shares JSONB;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  v_title := pg_catalog.btrim(COALESCE(p_title, ''));
  v_category := NULLIF(pg_catalog.btrim(COALESCE(p_category, '')), '');
  v_notes := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');

  IF p_recurring_id IS NULL
    OR pg_catalog.char_length(v_title) NOT BETWEEN 1 AND 120
    OR p_amount_paise IS NULL OR p_amount_paise <= 0 OR p_amount_paise > 100000000000
    OR p_frequency IS NULL OR p_frequency NOT IN ('weekly', 'biweekly', 'monthly', 'yearly')
    OR p_next_run_date IS NULL
    OR p_next_run_date < (CURRENT_DATE - INTERVAL '1 day')::DATE
    OR (v_category IS NOT NULL AND pg_catalog.char_length(v_category) > 50)
    OR (v_notes IS NOT NULL AND pg_catalog.char_length(v_notes) > 500) THEN
    RAISE EXCEPTION 'Recurring expense details are invalid' USING ERRCODE = '22023';
  END IF;

  SELECT *
  INTO v_rule
  FROM public.recurring_expenses AS r
  WHERE r.id = p_recurring_id
  FOR UPDATE;

  IF NOT FOUND OR v_rule.creator_id <> v_user_id THEN
    RAISE EXCEPTION 'Recurring expense not found or access denied' USING ERRCODE = '42501';
  END IF;

  v_new_payers := v_rule.payers_json;
  v_new_shares := v_rule.shares_json;

  IF p_amount_paise <> v_rule.amount_paise THEN
    IF v_rule.split_method <> 'equal' THEN
      RAISE EXCEPTION 'Only equal-split recurring expense amounts can be updated automatically'
        USING ERRCODE = '22023';
    END IF;

    v_payer_count := pg_catalog.jsonb_array_length(v_rule.payers_json);
    IF v_payer_count = 0 OR p_amount_paise < v_payer_count THEN
      RAISE EXCEPTION 'Updated total is too small to retain every payer' USING ERRCODE = '23514';
    END IF;

    WITH participants AS (
      SELECT
        share."userId" AS user_id,
        pg_catalog.row_number() OVER (ORDER BY share."userId") AS position,
        pg_catalog.count(*) OVER () AS participant_count
      FROM pg_catalog.jsonb_to_recordset(v_rule.shares_json) AS share("userId" UUID)
    )
    SELECT pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'userId', participants.user_id,
        'amountPaise', (p_amount_paise / participants.participant_count)
          + CASE WHEN participants.position <= p_amount_paise % participants.participant_count THEN 1 ELSE 0 END
      )
      ORDER BY participants.user_id
    )
    INTO v_new_shares
    FROM participants;

    WITH raw_amounts AS (
      SELECT
        payer."userId" AS user_id,
        payer."amountPaise"::NUMERIC * (p_amount_paise - v_payer_count)::NUMERIC
          / v_rule.amount_paise::NUMERIC AS exact_amount
      FROM pg_catalog.jsonb_to_recordset(v_rule.payers_json) AS payer("userId" UUID, "amountPaise" BIGINT)
    ),
    base_amounts AS (
      SELECT
        raw_amounts.user_id,
        pg_catalog.floor(raw_amounts.exact_amount)::BIGINT AS base_amount,
        raw_amounts.exact_amount - pg_catalog.floor(raw_amounts.exact_amount) AS remainder
      FROM raw_amounts
    ),
    ranked_amounts AS (
      SELECT
        base_amounts.user_id,
        base_amounts.base_amount,
        pg_catalog.row_number() OVER (
          ORDER BY base_amounts.remainder DESC, base_amounts.user_id
        ) AS remainder_rank,
        pg_catalog.sum(base_amounts.base_amount) OVER () AS base_total
      FROM base_amounts
    )
    SELECT pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'userId', ranked_amounts.user_id,
        'amountPaise', 1 + ranked_amounts.base_amount
          + CASE WHEN ranked_amounts.remainder_rank <= p_amount_paise - v_payer_count - ranked_amounts.base_total THEN 1 ELSE 0 END
      )
      ORDER BY ranked_amounts.user_id
    )
    INTO v_new_payers
    FROM ranked_amounts;
  END IF;

  UPDATE public.recurring_expenses
  SET title = v_title,
      amount_paise = p_amount_paise,
      frequency = p_frequency,
      next_run_date = p_next_run_date,
      category = v_category,
      notes = v_notes,
      payers_json = v_new_payers,
      shares_json = v_new_shares,
      updated_at = pg_catalog.now()
  WHERE id = p_recurring_id;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.update_recurring_expense(UUID, TEXT, BIGINT, TEXT, DATE, TEXT, TEXT)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_recurring_expense(UUID, TEXT, BIGINT, TEXT, DATE, TEXT, TEXT)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.detach_expense_receipt(p_expense_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_expense public.expenses%ROWTYPE;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF p_expense_id IS NULL THEN
    RAISE EXCEPTION 'Expense ID is required' USING ERRCODE = '22023';
  END IF;

  SELECT *
  INTO v_expense
  FROM public.expenses AS e
  WHERE e.id = p_expense_id
  FOR UPDATE;

  IF NOT FOUND OR v_expense.creator_id <> v_user_id THEN
    RAISE EXCEPTION 'Only the expense creator can detach a receipt' USING ERRCODE = '42501';
  END IF;

  IF v_expense.status = 'deleted' THEN
    RAISE EXCEPTION 'Cannot detach a receipt from a deleted expense' USING ERRCODE = '22023';
  END IF;

  UPDATE public.expenses
  SET receipt_url = NULL,
      updated_at = pg_catalog.now()
  WHERE id = p_expense_id;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.detach_expense_receipt(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.detach_expense_receipt(UUID) TO authenticated;

-- Prefix-bounded profile search RPC + narrow profiles RLS (no global directory dump)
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

  v_prefix := pg_catalog.btrim(COALESCE(p_prefix, ''));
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
    AND p.username ILIKE (v_escaped || '%') ESCAPE '\'
    AND NOT EXISTS (
      SELECT 1
      FROM public.friend_requests AS fr
      WHERE fr.status = 'blocked'
        AND (
          (fr.sender_id = v_user_id AND fr.receiver_id = p.id)
          OR (fr.receiver_id = v_user_id AND fr.sender_id = p.id)
        )
    )
  ORDER BY p.username ASC
  LIMIT 15;
END;
$function$;

REVOKE ALL ON FUNCTION public.search_discoverable_profiles(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.search_discoverable_profiles(TEXT) TO authenticated;

DROP POLICY IF EXISTS "profiles_username_search" ON public.profiles;
DROP POLICY IF EXISTS "profiles_connected_select" ON public.profiles;
CREATE POLICY "profiles_connected_select"
  ON public.profiles FOR SELECT
  TO authenticated
  USING (
    (SELECT auth.uid()) IS NOT NULL
    AND (SELECT auth.uid()) <> id
    AND deleted_at IS NULL
    AND (
      public.are_friends((SELECT auth.uid()), id)
      OR EXISTS (
        SELECT 1
        FROM public.friend_requests AS fr
        WHERE fr.status = 'pending'
          AND (
            (fr.sender_id = (SELECT auth.uid()) AND fr.receiver_id = profiles.id)
            OR (fr.receiver_id = (SELECT auth.uid()) AND fr.sender_id = profiles.id)
          )
      )
      OR EXISTS (
        SELECT 1
        FROM public.group_members AS gm_self
        JOIN public.group_members AS gm_other
          ON gm_other.group_id = gm_self.group_id
        WHERE gm_self.user_id = (SELECT auth.uid())
          AND gm_self.removed_at IS NULL
          AND gm_other.user_id = profiles.id
          AND gm_other.removed_at IS NULL
      )
      OR EXISTS (
        SELECT 1
        FROM public.expense_payers AS ep
        WHERE ep.user_id = profiles.id
          AND public.can_access_expense((SELECT auth.uid()), ep.expense_id)
      )
      OR EXISTS (
        SELECT 1
        FROM public.expense_shares AS es
        WHERE es.user_id = profiles.id
          AND public.can_access_expense((SELECT auth.uid()), es.expense_id)
      )
      OR EXISTS (
        SELECT 1
        FROM public.expenses AS e
        WHERE e.creator_id = profiles.id
          AND public.can_access_expense((SELECT auth.uid()), e.id)
      )
      OR EXISTS (
        SELECT 1
        FROM public.settlements AS s
        WHERE (s.payer_id = (SELECT auth.uid()) AND s.recipient_id = profiles.id)
           OR (s.recipient_id = (SELECT auth.uid()) AND s.payer_id = profiles.id)
      )
    )
  );

-- =============================================================================
-- 7. PROFILES CONSTRAINTS, NOTIFICATION PREFERENCES ENFORCEMENT & COMMENT GUARDS
-- =============================================================================
ALTER TABLE public.profiles
  DROP CONSTRAINT IF EXISTS profiles_bio_length,
  DROP CONSTRAINT IF EXISTS profiles_upi_id_length;

ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_bio_length
    CHECK (bio IS NULL OR pg_catalog.char_length(bio) <= 160) NOT VALID,
  ADD CONSTRAINT profiles_upi_id_length
    CHECK (upi_id IS NULL OR pg_catalog.char_length(upi_id) <= 50) NOT VALID;

CREATE OR REPLACE FUNCTION public.send_payment_reminder(
  p_friend_id UUID,
  p_group_id UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_sender_name TEXT;
  v_recipient_active BOOLEAN;
  v_relationship_valid BOOLEAN;
  v_reminder_enabled BOOLEAN;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF p_friend_id IS NULL OR p_friend_id = v_user_id THEN
    RAISE EXCEPTION 'A valid recipient friend ID is required' USING ERRCODE = '22023';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.profiles AS p
    WHERE p.id = p_friend_id
      AND p.deleted_at IS NULL
  ) INTO v_recipient_active;

  IF NOT v_recipient_active THEN
    RAISE EXCEPTION 'Recipient account is inactive or unavailable' USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NOT NULL THEN
    v_relationship_valid :=
      public.is_group_member(v_user_id, p_group_id)
      AND EXISTS (
        SELECT 1
        FROM public.group_members AS gm
        WHERE gm.group_id = p_group_id
          AND gm.user_id = p_friend_id
          AND gm.removed_at IS NULL
      );
  ELSE
    v_relationship_valid :=
      public.are_friends(v_user_id, p_friend_id)
      OR EXISTS (
        SELECT 1
        FROM public.group_members AS gm1
        JOIN public.group_members AS gm2 ON gm2.group_id = gm1.group_id
        WHERE gm1.user_id = v_user_id
          AND gm1.removed_at IS NULL
          AND gm2.user_id = p_friend_id
          AND gm2.removed_at IS NULL
      );
  END IF;

  IF NOT v_relationship_valid THEN
    RAISE EXCEPTION 'You can only send payment reminders to friends or shared group members'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('reminder:' || v_user_id::text || ':' || p_friend_id::text, 0)
  );

  IF EXISTS (
    SELECT 1
    FROM public.notifications AS n
    WHERE n.user_id = p_friend_id
      AND n.type = 'debt_reminder'
      AND n.data->>'sender_id' = v_user_id::text
      AND n.created_at > pg_catalog.now() - INTERVAL '24 hours'
  ) THEN
    RAISE EXCEPTION 'Reminder already sent recently' USING ERRCODE = 'P0001';
  END IF;

  SELECT np.reminder_enabled
  INTO v_reminder_enabled
  FROM public.notification_preferences AS np
  WHERE np.user_id = p_friend_id;

  IF FOUND AND v_reminder_enabled IS FALSE THEN
    RETURN FALSE;
  END IF;

  SELECT p.display_name
  INTO v_sender_name
  FROM public.profiles AS p
  WHERE p.id = v_user_id
    AND p.deleted_at IS NULL;

  v_sender_name := COALESCE(v_sender_name, 'A friend');

  INSERT INTO public.notifications (user_id, type, title, body, data)
  VALUES (
    p_friend_id,
    'debt_reminder'::public.notification_type,
    pg_catalog.left(v_sender_name || ' sent a payment reminder', 100),
    pg_catalog.left(v_sender_name || ' nudged you to settle your balance on Fall Split.', 300),
    pg_catalog.jsonb_build_object(
      'sender_id', v_user_id,
      'friend_id', v_user_id,
      'group_id', p_group_id
    )
  );

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.send_payment_reminder(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.send_payment_reminder(UUID, UUID) TO authenticated;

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
  v_creator_id UUID;
  v_creator_name TEXT;
BEGIN
  IF NEW.status IS DISTINCT FROM 'pending' THEN
    RETURN NEW;
  END IF;

  SELECT e.title, e.amount_paise, e.creator_id
  INTO v_expense_title, v_expense_amount_paise, v_creator_id
  FROM public.expenses AS e
  WHERE e.id = NEW.expense_id
    AND e.status NOT IN ('deleted', 'voided', 'cancelled');

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles AS recipient
    WHERE recipient.id = NEW.user_id
      AND recipient.deleted_at IS NULL
  ) THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.notification_preferences AS np
    WHERE np.user_id = NEW.user_id
      AND np.expense_notifications = FALSE
  ) THEN
    RETURN NEW;
  END IF;

  SELECT creator.display_name
  INTO v_creator_name
  FROM public.profiles AS creator
  WHERE creator.id = v_creator_id
    AND creator.deleted_at IS NULL;

  v_creator_name := COALESCE(NULLIF(pg_catalog.btrim(v_creator_name), ''), 'Someone');

  INSERT INTO public.notifications (user_id, type, title, body, data)
  VALUES (
    NEW.user_id,
    'expense_added'::public.notification_type,
    pg_catalog.left(v_creator_name || ' added an expense', 100),
    pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(v_expense_title), ''), 'New expense'), 300),
    pg_catalog.jsonb_build_object(
      'expense_id', NEW.expense_id,
      'sender_id', v_creator_id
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
  v_currency TEXT;
  v_formatted_amount TEXT;
  v_title TEXT;
  v_body TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('proposed', 'pending') THEN
      RETURN NEW;
    END IF;

    v_target_user_id := NEW.recipient_id;
    v_actor_id := NEW.payer_id;
    v_notification_type := 'settlement_proposed'::public.notification_type;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.status IS NOT DISTINCT FROM NEW.status
      OR NEW.status NOT IN ('confirmed', 'rejected') THEN
      RETURN NEW;
    END IF;

    v_target_user_id := NEW.payer_id;
    v_actor_id := NEW.recipient_id;
    v_notification_type := CASE NEW.status
      WHEN 'confirmed' THEN 'settlement_confirmed'::public.notification_type
      ELSE 'settlement_rejected'::public.notification_type
    END;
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
  v_currency := COALESCE(NULLIF(pg_catalog.btrim(NEW.currency), ''), 'INR');
  v_formatted_amount := (NEW.amount_paise / 100)::TEXT || '.' || pg_catalog.lpad((NEW.amount_paise % 100)::TEXT, 2, '0');

  IF v_notification_type = 'settlement_proposed' THEN
    v_title := pg_catalog.left(v_actor_name || ' proposed a settlement', 100);
    v_body := pg_catalog.left(v_currency || ' ' || v_formatted_amount || ' — tap to confirm or reject', 300);
  ELSIF v_notification_type = 'settlement_confirmed' THEN
    v_title := pg_catalog.left(v_actor_name || ' confirmed your settlement', 100);
    v_body := pg_catalog.left(v_currency || ' ' || v_formatted_amount || ' settlement confirmed', 300);
  ELSE
    v_title := pg_catalog.left(v_actor_name || ' rejected your settlement', 100);
    v_body := pg_catalog.left(v_currency || ' ' || v_formatted_amount || ' settlement was rejected', 300);
  END IF;

  INSERT INTO public.notifications (user_id, type, title, body, data)
  VALUES (
    v_target_user_id,
    v_notification_type,
    v_title,
    v_body,
    pg_catalog.jsonb_build_object(
      'sender_id', v_actor_id,
      'friend_id', v_actor_id,
      'settlement_id', NEW.id
    )
  );

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.notify_on_settlement_event() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.notify_on_friend_request_event()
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
  v_title TEXT;
  v_body TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pending' THEN
      RETURN NEW;
    END IF;

    v_target_user_id := NEW.receiver_id;
    v_actor_id := NEW.sender_id;
    v_notification_type := 'friend_request'::public.notification_type;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.status IN ('rejected', 'cancelled') AND NEW.status = 'pending' THEN
      v_target_user_id := NEW.receiver_id;
      v_actor_id := NEW.sender_id;
      v_notification_type := 'friend_request'::public.notification_type;
    ELSIF OLD.status = 'pending' AND NEW.status = 'accepted' THEN
      v_target_user_id := NEW.sender_id;
      v_actor_id := NEW.receiver_id;
      v_notification_type := 'friend_accepted'::public.notification_type;
    ELSE
      RETURN NEW;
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
      AND np.friend_notifications = FALSE
  ) THEN
    RETURN NEW;
  END IF;

  SELECT actor.display_name
  INTO v_actor_name
  FROM public.profiles AS actor
  WHERE actor.id = v_actor_id
    AND actor.deleted_at IS NULL;

  v_actor_name := COALESCE(NULLIF(pg_catalog.btrim(v_actor_name), ''), 'Someone');

  IF v_notification_type = 'friend_request' THEN
    v_title := pg_catalog.left(v_actor_name || ' sent you a friend request', 100);
    v_body := pg_catalog.left('Tap to accept or decline the friend request.', 300);
  ELSE
    v_title := pg_catalog.left(v_actor_name || ' accepted your friend request', 100);
    v_body := pg_catalog.left('You are now friends on Fall Split.', 300);
  END IF;

  INSERT INTO public.notifications (user_id, type, title, body, data)
  VALUES (
    v_target_user_id,
    v_notification_type,
    v_title,
    v_body,
    pg_catalog.jsonb_build_object(
      'friend_id', v_actor_id,
      'sender_id', v_actor_id
    )
  );

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.notify_on_friend_request_event() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.add_expense_comment(
  p_expense_id UUID,
  p_body TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_body TEXT;
  v_comment_id UUID;
  v_expense_title TEXT;
  v_expense_status public.expense_status;
  v_author_name TEXT;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  v_body := pg_catalog.btrim(p_body);
  IF p_expense_id IS NULL
    OR v_body IS NULL
    OR pg_catalog.char_length(v_body) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Valid expense ID and comment body (1-500 chars) required'
      USING ERRCODE = '22023';
  END IF;

  IF NOT public.can_access_expense(v_user_id, p_expense_id) THEN
    RAISE EXCEPTION 'Expense not found or access denied' USING ERRCODE = '42501';
  END IF;

  SELECT e.title, e.status
  INTO v_expense_title, v_expense_status
  FROM public.expenses AS e
  WHERE e.id = p_expense_id;

  IF NOT FOUND OR v_expense_status IN ('voided', 'cancelled', 'deleted') THEN
    RAISE EXCEPTION 'Cannot comment on a voided, cancelled, or deleted expense'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('comment:' || v_user_id::text || ':' || p_expense_id::text, 0)
  );

  IF (
    SELECT pg_catalog.count(*)
    FROM public.expense_comments AS ec
    WHERE ec.author_id = v_user_id
      AND ec.created_at > pg_catalog.now() - INTERVAL '1 minute'
  ) >= 10 THEN
    RAISE EXCEPTION 'Too many comments recently; please wait a moment'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT p.display_name
  INTO v_author_name
  FROM public.profiles AS p
  WHERE p.id = v_user_id
    AND p.deleted_at IS NULL;

  v_author_name := COALESCE(v_author_name, 'Someone');

  INSERT INTO public.expense_comments (expense_id, author_id, body)
  VALUES (p_expense_id, v_user_id, v_body)
  RETURNING id INTO v_comment_id;

  INSERT INTO public.notifications (user_id, type, title, body, data)
  SELECT DISTINCT
    participant_id,
    'expense_updated'::public.notification_type,
    pg_catalog.left(v_author_name || ' commented on ' || v_expense_title, 100),
    pg_catalog.left(v_body, 300),
    pg_catalog.jsonb_build_object(
      'expense_id', p_expense_id,
      'comment_id', v_comment_id,
      'author_id', v_user_id
    )
  FROM (
    SELECT e.creator_id AS participant_id
    FROM public.expenses AS e
    WHERE e.id = p_expense_id
    UNION
    SELECT ep.user_id AS participant_id
    FROM public.expense_payers AS ep
    WHERE ep.expense_id = p_expense_id
    UNION
    SELECT es.user_id AS participant_id
    FROM public.expense_shares AS es
    WHERE es.expense_id = p_expense_id
  ) AS participants
  JOIN public.profiles AS prof ON prof.id = participants.participant_id
  LEFT JOIN public.notification_preferences AS np ON np.user_id = participants.participant_id
  WHERE participants.participant_id <> v_user_id
    AND prof.deleted_at IS NULL
    AND COALESCE(np.expense_notifications, TRUE) = TRUE;

  RETURN v_comment_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.add_expense_comment(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_expense_comment(UUID, TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
