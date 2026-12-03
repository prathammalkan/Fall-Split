-- Migration: 20261203120000_itemized_extras_and_edit_status.sql
-- Purpose:
--   1. Preserve item_type ('item' | 'discount' | 'tax' | 'tip' | 'service_charge') in
--      create_itemized_expense_with_records, allowing negative unit_price_paise/total_paise/allocations
--      ONLY when item_type = 'discount' while keeping expense_shares.amount_paise >= 0.
--   2. Update update_expense_with_records to allow creator editing when
--      status IN ('active', 'confirmed', 'pending_approval', 'disputed') and cleanly reset
--      multi-participant expense_approvals when amount or title changes (single-participant stays confirmed).

BEGIN;

-- 1. Relax non-negative constraints on expense_items / expense_item_allocations so discount
--    line items can carry negative paise while non-discount items remain non-negative.
ALTER TABLE public.expense_items
  DROP CONSTRAINT IF EXISTS unit_price_non_negative,
  DROP CONSTRAINT IF EXISTS total_non_negative,
  DROP CONSTRAINT IF EXISTS item_type_valid,
  DROP CONSTRAINT IF EXISTS unit_price_valid_for_type,
  DROP CONSTRAINT IF EXISTS total_valid_for_type;

ALTER TABLE public.expense_items
  ADD CONSTRAINT item_type_valid CHECK (
    item_type IN ('item', 'discount', 'tax', 'tip', 'service_charge')
  ),
  ADD CONSTRAINT unit_price_valid_for_type CHECK (
    (item_type = 'discount' AND unit_price_paise <= 0)
    OR (item_type <> 'discount' AND unit_price_paise >= 0)
  ),
  ADD CONSTRAINT total_valid_for_type CHECK (
    (item_type = 'discount' AND total_paise <= 0)
    OR (item_type <> 'discount' AND total_paise >= 0)
  );

ALTER TABLE public.expense_item_allocations
  DROP CONSTRAINT IF EXISTS amount_non_negative;

-- 2. Update create_itemized_expense_with_records
CREATE OR REPLACE FUNCTION public.create_itemized_expense_with_records(
  p_expense JSONB,
  p_payers JSONB,
  p_shares JSONB,
  p_items JSONB
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_expense_id UUID;
  v_amount_paise BIGINT;
  v_split_method public.split_method;
  v_item_count BIGINT;
  v_distinct_sort_count BIGINT;
  v_named_item_count BIGINT;
  v_item_total NUMERIC;
  v_expected_allocation_count BIGINT;
  v_persisted_item_count BIGINT;
  v_persisted_allocation_count BIGINT;
BEGIN
  IF pg_catalog.jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Itemized expense payload must be an array' USING ERRCODE = '22023';
  END IF;

  v_expense_id := public.create_expense_with_records(p_expense, p_payers, p_shares);
  v_amount_paise := (p_expense->>'amount_paise')::BIGINT;
  v_split_method := (p_expense->>'split_method')::public.split_method;

  IF v_split_method <> 'itemized' THEN
    RAISE EXCEPTION 'Itemized expense RPC requires the itemized split method' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Itemized expenses require at least one item' USING ERRCODE = '22023';
  END IF;

  SELECT
    pg_catalog.count(*),
    pg_catalog.count(DISTINCT item.sort_order),
    pg_catalog.count(item.name),
    COALESCE(pg_catalog.sum(item.total_paise), 0)
  INTO v_item_count, v_distinct_sort_count, v_named_item_count, v_item_total
  FROM pg_catalog.jsonb_to_recordset(p_items) AS item(
    name TEXT,
    quantity NUMERIC,
    unit_price_paise BIGINT,
    total_paise BIGINT,
    item_type TEXT,
    sort_order INTEGER,
    allocations JSONB
  );

  IF v_item_count <> v_distinct_sort_count
    OR v_item_count <> v_named_item_count
    OR v_item_total <> v_amount_paise THEN
    RAISE EXCEPTION 'Item totals and ordering must reconcile with the expense'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_to_recordset(p_items) AS item(
      name TEXT,
      quantity NUMERIC,
      unit_price_paise BIGINT,
      total_paise BIGINT,
      item_type TEXT,
      sort_order INTEGER,
      allocations JSONB
    )
    CROSS JOIN LATERAL (
      SELECT COALESCE(NULLIF(pg_catalog.btrim(item.item_type), ''), 'item') AS normalized_type
    ) AS norm
    WHERE item.name IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(item.name)) NOT BETWEEN 1 AND 100
      OR item.quantity IS NULL
      OR item.quantity <= 0
      OR norm.normalized_type NOT IN ('item', 'discount', 'tax', 'tip', 'service_charge')
      OR item.unit_price_paise IS NULL
      OR item.total_paise IS NULL
      OR (norm.normalized_type = 'discount' AND (item.unit_price_paise > 0 OR item.total_paise > 0))
      OR (norm.normalized_type <> 'discount' AND (item.unit_price_paise < 0 OR item.total_paise < 0))
      OR item.sort_order IS NULL
      OR item.sort_order < 0
      OR pg_catalog.round(item.unit_price_paise::NUMERIC * item.quantity) <> item.total_paise
      OR pg_catalog.jsonb_typeof(item.allocations) IS DISTINCT FROM 'array'
      OR (
        SELECT pg_catalog.count(*)
        FROM pg_catalog.jsonb_to_recordset(item.allocations) AS allocation(
          "userId" UUID,
          "amountPaise" BIGINT
        )
      ) = 0
      OR (
        SELECT pg_catalog.count(*)
        FROM pg_catalog.jsonb_to_recordset(item.allocations) AS allocation(
          "userId" UUID,
          "amountPaise" BIGINT
        )
        WHERE allocation."userId" IS NULL
          OR allocation."amountPaise" IS NULL
          OR (norm.normalized_type = 'discount' AND allocation."amountPaise" > 0)
          OR (norm.normalized_type <> 'discount' AND allocation."amountPaise" < 0)
      ) > 0
      OR (
        SELECT pg_catalog.count(*)
        FROM pg_catalog.jsonb_to_recordset(item.allocations) AS allocation(
          "userId" UUID,
          "amountPaise" BIGINT
        )
      ) <> (
        SELECT pg_catalog.count(DISTINCT allocation."userId")
        FROM pg_catalog.jsonb_to_recordset(item.allocations) AS allocation(
          "userId" UUID,
          "amountPaise" BIGINT
        )
      )
      OR COALESCE((
        SELECT pg_catalog.sum(allocation."amountPaise")
        FROM pg_catalog.jsonb_to_recordset(item.allocations) AS allocation(
          "userId" UUID,
          "amountPaise" BIGINT
        )
      ), 0) <> item.total_paise
  ) THEN
    RAISE EXCEPTION 'Item details and participant allocations are invalid'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    WITH item_allocations AS (
      SELECT allocation."userId" AS user_id,
        pg_catalog.sum(allocation."amountPaise") AS amount_paise
      FROM pg_catalog.jsonb_to_recordset(p_items) AS item(allocations JSONB)
      CROSS JOIN LATERAL pg_catalog.jsonb_to_recordset(item.allocations) AS allocation(
        "userId" UUID,
        "amountPaise" BIGINT
      )
      GROUP BY allocation."userId"
    ),
    expected_shares AS (
      SELECT share."userId" AS user_id,
        pg_catalog.sum(share."amountPaise") AS amount_paise
      FROM pg_catalog.jsonb_to_recordset(p_shares) AS share(
        "userId" UUID,
        "amountPaise" BIGINT
      )
      GROUP BY share."userId"
    )
    SELECT 1
    FROM item_allocations
    FULL OUTER JOIN expected_shares USING (user_id)
    WHERE expected_shares.user_id IS NULL
      OR expected_shares.amount_paise < 0
      OR COALESCE(item_allocations.amount_paise, 0) IS DISTINCT FROM expected_shares.amount_paise
  ) THEN
    RAISE EXCEPTION 'Item allocations must match participant shares'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.expense_items AS existing
    LEFT JOIN pg_catalog.jsonb_to_recordset(p_items) AS expected(
      name TEXT,
      quantity NUMERIC,
      unit_price_paise BIGINT,
      total_paise BIGINT,
      item_type TEXT,
      sort_order INTEGER,
      allocations JSONB
    ) ON expected.sort_order = existing.sort_order
    WHERE existing.expense_id = v_expense_id
      AND (
        expected.sort_order IS NULL
        OR existing.name IS DISTINCT FROM pg_catalog.btrim(expected.name)
        OR existing.quantity IS DISTINCT FROM expected.quantity
        OR existing.unit_price_paise IS DISTINCT FROM expected.unit_price_paise
        OR existing.total_paise IS DISTINCT FROM expected.total_paise
        OR existing.item_type IS DISTINCT FROM COALESCE(NULLIF(pg_catalog.btrim(expected.item_type), ''), 'item')
      )
  ) THEN
    RAISE EXCEPTION 'Existing item records conflict with the retry payload'
      USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.expense_items (
    expense_id, name, quantity, unit_price_paise, total_paise, item_type, sort_order
  )
  SELECT
    v_expense_id,
    pg_catalog.btrim(expected.name),
    expected.quantity,
    expected.unit_price_paise,
    expected.total_paise,
    COALESCE(NULLIF(pg_catalog.btrim(expected.item_type), ''), 'item'),
    expected.sort_order
  FROM pg_catalog.jsonb_to_recordset(p_items) AS expected(
    name TEXT,
    quantity NUMERIC,
    unit_price_paise BIGINT,
    total_paise BIGINT,
    item_type TEXT,
    sort_order INTEGER,
    allocations JSONB
  )
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.expense_items AS existing
    WHERE existing.expense_id = v_expense_id
      AND existing.sort_order = expected.sort_order
  );

  IF EXISTS (
    SELECT 1
    FROM public.expense_item_allocations AS existing
    JOIN public.expense_items AS item ON item.id = existing.item_id
    LEFT JOIN pg_catalog.jsonb_to_recordset(p_items) AS expected_item(
      sort_order INTEGER,
      allocations JSONB
    ) ON expected_item.sort_order = item.sort_order
    LEFT JOIN LATERAL pg_catalog.jsonb_to_recordset(expected_item.allocations) AS expected_allocation(
      "userId" UUID,
      "amountPaise" BIGINT
    ) ON expected_allocation."userId" = existing.user_id
    WHERE item.expense_id = v_expense_id
      AND (
        expected_item.sort_order IS NULL
        OR expected_allocation."userId" IS NULL
        OR expected_allocation."amountPaise" IS DISTINCT FROM existing.amount_paise
      )
  ) THEN
    RAISE EXCEPTION 'Existing item allocations conflict with the retry payload'
      USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.expense_item_allocations (item_id, user_id, amount_paise)
  SELECT item.id, allocation."userId", allocation."amountPaise"
  FROM public.expense_items AS item
  JOIN pg_catalog.jsonb_to_recordset(p_items) AS expected_item(
    sort_order INTEGER,
    allocations JSONB
  ) ON expected_item.sort_order = item.sort_order
  CROSS JOIN LATERAL pg_catalog.jsonb_to_recordset(expected_item.allocations) AS allocation(
    "userId" UUID,
    "amountPaise" BIGINT
  )
  WHERE item.expense_id = v_expense_id
    AND NOT EXISTS (
      SELECT 1
      FROM public.expense_item_allocations AS existing
      WHERE existing.item_id = item.id
        AND existing.user_id = allocation."userId"
    );

  SELECT COALESCE(pg_catalog.sum(expected.allocation_count), 0)
  INTO v_expected_allocation_count
  FROM (
    SELECT pg_catalog.count(*) AS allocation_count
    FROM pg_catalog.jsonb_to_recordset(p_items) AS item(allocations JSONB)
    CROSS JOIN LATERAL pg_catalog.jsonb_to_recordset(item.allocations) AS allocation(
      "userId" UUID,
      "amountPaise" BIGINT
    )
  ) AS expected;

  SELECT pg_catalog.count(*)
  INTO v_persisted_item_count
  FROM public.expense_items
  WHERE expense_id = v_expense_id;

  SELECT pg_catalog.count(*)
  INTO v_persisted_allocation_count
  FROM public.expense_item_allocations AS allocation
  JOIN public.expense_items AS item ON item.id = allocation.item_id
  WHERE item.expense_id = v_expense_id;

  IF v_persisted_item_count <> v_item_count
    OR v_persisted_allocation_count <> v_expected_allocation_count THEN
    RAISE EXCEPTION 'Persisted item records do not match the retry payload'
      USING ERRCODE = '23514';
  END IF;

  RETURN v_expense_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.create_itemized_expense_with_records(JSONB, JSONB, JSONB, JSONB)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_itemized_expense_with_records(JSONB, JSONB, JSONB, JSONB)
  TO authenticated;

-- 3. Update update_expense_with_records:
--    Allow creator editing when status IN ('active', 'confirmed', 'pending_approval', 'disputed'),
--    preserve settlement/concurrency locks, and reset multi-participant expense_approvals when
--    amount or title changes (single-participant stays confirmed).
CREATE OR REPLACE FUNCTION public.update_expense_with_records(
  p_expense_id UUID,
  p_expected_updated_at TIMESTAMPTZ,
  p_title TEXT,
  p_amount_paise BIGINT,
  p_expense_date DATE,
  p_notes TEXT,
  p_category TEXT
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

  SELECT * INTO v_expense
  FROM public.expenses AS expense
  WHERE expense.id = p_expense_id;

  IF NOT FOUND OR v_expense.creator_id <> v_user_id THEN
    RAISE EXCEPTION 'Active expense creator required' USING ERRCODE = '42501';
  END IF;

  IF v_expense.status NOT IN ('active', 'confirmed', 'pending_approval', 'disputed') THEN
    RAISE EXCEPTION 'Cannot edit an inactive or deleted expense' USING ERRCODE = '22023';
  END IF;

  IF v_expense.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'Expense changed since it was opened; reload and retry'
      USING ERRCODE = '40001';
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

  IF p_amount_paise <> v_expense.amount_paise AND p_amount_paise < v_payer_count THEN
    RAISE EXCEPTION 'Updated total is too small to retain every payer'
      USING ERRCODE = '23514';
  END IF;

  -- Global lock order: pair advisory locks first, then expense lock and row FOR UPDATE.
  FOR v_pair_key IN
    SELECT DISTINCT
      LEAST(payer.user_id::TEXT, share.user_id::TEXT) || ':' ||
      GREATEST(payer.user_id::TEXT, share.user_id::TEXT) AS pair_key
    FROM public.expense_payers AS payer
    CROSS JOIN public.expense_shares AS share
    WHERE payer.expense_id = p_expense_id
      AND share.expense_id = p_expense_id
      AND payer.user_id <> share.user_id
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
    JOIN public.expense_payers AS p ON p.expense_id = p_expense_id
    JOIN public.expense_shares AS sh ON sh.expense_id = p_expense_id
    WHERE p.user_id <> sh.user_id
      AND (
        (s.payer_id = sh.user_id AND s.recipient_id = p.user_id) OR
        (s.payer_id = p.user_id AND s.recipient_id = sh.user_id)
      )
      AND (s.group_id IS NOT DISTINCT FROM v_expense.group_id)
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

  IF v_other_participant_count = 0 THEN
    v_new_status := 'confirmed'::public.expense_status;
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
      'previous_status', v_expense.status
    ),
    pg_catalog.jsonb_build_object(
      'new_amount_paise', p_amount_paise,
      'new_title', pg_catalog.btrim(p_title),
      'new_status', v_new_status
    ),
    NOW()
  );

  RETURN p_expense_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.update_expense_with_records(
  UUID, TIMESTAMPTZ, TEXT, BIGINT, DATE, TEXT, TEXT
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_expense_with_records(
  UUID, TIMESTAMPTZ, TEXT, BIGINT, DATE, TEXT, TEXT
) TO authenticated;

COMMIT;
