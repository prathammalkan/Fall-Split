-- Migration: 20261204120000_splitwise_parity_features.sql
-- Splitwise Parity Features:
--   1. Recurring expenses table, RLS, triggers, and RPCs (create, process due, toggle active, delete).
--   2. Expense comments table, RLS, index, RPCs (add with participant notifications, delete),
--      and authenticated SELECT grant on expense_history.
--   3. Guest contacts & guest expenses tables, owner-only RLS, and RPCs for unregistered friends.
--   4. Private 'receipts' storage bucket, storage.objects RLS policies, and attach_expense_receipt RPC.
--   5. send_payment_reminder (12h cooldown), archive_group (admin-only),
--      10-arg update_expense_with_records (optional split/payer/share replacement with full reconciliation),
--      and delete_account() cleanup for recurring_expenses, guest_expenses, and guest_contacts.

BEGIN;

-- =============================================================================
-- 1. RECURRING EXPENSES
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.recurring_expenses (
  id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  creator_id    UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  group_id      UUID REFERENCES public.groups(id) ON DELETE SET NULL,
  title         TEXT NOT NULL,
  amount_paise  BIGINT NOT NULL,
  category      TEXT,
  notes         TEXT,
  split_method  public.split_method NOT NULL DEFAULT 'equal',
  payers_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
  shares_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
  frequency     TEXT NOT NULL,
  next_run_date DATE NOT NULL,
  last_run_at   TIMESTAMPTZ,
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT recurring_title_length CHECK (pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 120),
  CONSTRAINT recurring_amount_bounds CHECK (amount_paise > 0 AND amount_paise <= 100000000000),
  CONSTRAINT recurring_category_length CHECK (category IS NULL OR pg_catalog.char_length(category) <= 50),
  CONSTRAINT recurring_notes_length CHECK (notes IS NULL OR pg_catalog.char_length(notes) <= 500),
  CONSTRAINT recurring_frequency_valid CHECK (frequency IN ('weekly', 'biweekly', 'monthly', 'yearly')),
  CONSTRAINT recurring_payers_is_array CHECK (pg_catalog.jsonb_typeof(payers_json) = 'array'),
  CONSTRAINT recurring_shares_is_array CHECK (pg_catalog.jsonb_typeof(shares_json) = 'array')
);

CREATE INDEX IF NOT EXISTS idx_recurring_expenses_creator_id
  ON public.recurring_expenses (creator_id);
CREATE INDEX IF NOT EXISTS idx_recurring_expenses_group_id
  ON public.recurring_expenses (group_id)
  WHERE group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_recurring_expenses_due
  ON public.recurring_expenses (creator_id, next_run_date)
  WHERE active = TRUE;

DROP TRIGGER IF EXISTS set_updated_at_recurring_expenses ON public.recurring_expenses;
CREATE TRIGGER set_updated_at_recurring_expenses
  BEFORE UPDATE ON public.recurring_expenses
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS active_account_write_guard ON public.recurring_expenses;
CREATE TRIGGER active_account_write_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.recurring_expenses
  FOR EACH ROW EXECUTE FUNCTION public.enforce_active_account_write();

ALTER TABLE public.recurring_expenses ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "active_account_required" ON public.recurring_expenses;
CREATE POLICY "active_account_required"
  ON public.recurring_expenses
  AS RESTRICTIVE
  FOR ALL
  TO authenticated
  USING (public.is_active_account())
  WITH CHECK (public.is_active_account());

DROP POLICY IF EXISTS "recurring_expenses_creator_select" ON public.recurring_expenses;
CREATE POLICY "recurring_expenses_creator_select"
  ON public.recurring_expenses
  FOR SELECT
  TO authenticated
  USING (creator_id = (SELECT auth.uid()));

REVOKE ALL ON TABLE public.recurring_expenses FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.recurring_expenses TO authenticated;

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

  IF p_group_id IS NOT NULL AND NOT public.is_group_member(v_user_id, p_group_id) THEN
    RAISE EXCEPTION 'Active group membership required to create this recurring expense'
      USING ERRCODE = '42501';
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
        v_created_count := v_created_count + 1;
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
          last_run_at = NOW(),
          updated_at = NOW()
      WHERE id = v_rule.id;
    END IF;
  END LOOP;

  RETURN v_created_count;
END;
$function$;

REVOKE ALL ON FUNCTION public.process_due_recurring_expenses() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.process_due_recurring_expenses() TO authenticated;

CREATE OR REPLACE FUNCTION public.set_recurring_expense_active(
  p_id UUID,
  p_active BOOLEAN
)
RETURNS BOOLEAN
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

  IF p_id IS NULL OR p_active IS NULL THEN
    RAISE EXCEPTION 'Recurring expense ID and active state are required' USING ERRCODE = '22023';
  END IF;

  UPDATE public.recurring_expenses
  SET active = p_active,
      updated_at = NOW()
  WHERE id = p_id
    AND creator_id = v_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Recurring expense not found or access denied' USING ERRCODE = '42501';
  END IF;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.set_recurring_expense_active(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_recurring_expense_active(UUID, BOOLEAN) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_recurring_expense(p_id UUID)
RETURNS BOOLEAN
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

  IF p_id IS NULL THEN
    RAISE EXCEPTION 'Recurring expense ID is required' USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.recurring_expenses
  WHERE id = p_id
    AND creator_id = v_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Recurring expense not found or access denied' USING ERRCODE = '42501';
  END IF;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_recurring_expense(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_recurring_expense(UUID) TO authenticated;

-- =============================================================================
-- 2. EXPENSE COMMENTS & EXPENSE HISTORY SELECT GRANT
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.expense_comments (
  id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  expense_id UUID NOT NULL REFERENCES public.expenses(id) ON DELETE CASCADE,
  author_id  UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  body       TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(body)) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_expense_comments_expense_id
  ON public.expense_comments (expense_id, created_at);
CREATE INDEX IF NOT EXISTS idx_expense_comments_author_id
  ON public.expense_comments (author_id);

DROP TRIGGER IF EXISTS active_account_write_guard ON public.expense_comments;
CREATE TRIGGER active_account_write_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.expense_comments
  FOR EACH ROW EXECUTE FUNCTION public.enforce_active_account_write();

ALTER TABLE public.expense_comments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "active_account_required" ON public.expense_comments;
CREATE POLICY "active_account_required"
  ON public.expense_comments
  AS RESTRICTIVE
  FOR ALL
  TO authenticated
  USING (public.is_active_account())
  WITH CHECK (public.is_active_account());

DROP POLICY IF EXISTS "expense_comments_participant_select" ON public.expense_comments;
CREATE POLICY "expense_comments_participant_select"
  ON public.expense_comments
  FOR SELECT
  TO authenticated
  USING (public.can_access_expense((SELECT auth.uid()), expense_id));

REVOKE ALL ON TABLE public.expense_comments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.expense_comments TO authenticated;

-- Ensure participants can read expense_history via existing RLS policy expense_history_participant_select
GRANT SELECT ON TABLE public.expense_history TO authenticated;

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

  SELECT e.title
  INTO v_expense_title
  FROM public.expenses AS e
  WHERE e.id = p_expense_id
    AND e.status <> 'deleted';

  IF v_expense_title IS NULL THEN
    RAISE EXCEPTION 'Expense not found or deleted' USING ERRCODE = 'P0002';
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

  -- Notify all other active participants involved in the expense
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
  WHERE participants.participant_id <> v_user_id
    AND prof.deleted_at IS NULL;

  RETURN v_comment_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.add_expense_comment(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_expense_comment(UUID, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_expense_comment(p_comment_id UUID)
RETURNS BOOLEAN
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

  IF p_comment_id IS NULL THEN
    RAISE EXCEPTION 'Comment ID is required' USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.expense_comments
  WHERE id = p_comment_id
    AND author_id = v_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Comment not found or access denied' USING ERRCODE = '42501';
  END IF;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_expense_comment(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_expense_comment(UUID) TO authenticated;

-- =============================================================================
-- 3. GUEST CONTACTS & GUEST EXPENSES (ISOLATED UNREGISTERED-FRIEND TRACKING)
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.guest_contacts (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  owner_id     UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(display_name)) BETWEEN 1 AND 60),
  contact_hint TEXT CHECK (contact_hint IS NULL OR pg_catalog.char_length(contact_hint) <= 100),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.guest_expenses (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  owner_id          UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  guest_id          UUID NOT NULL REFERENCES public.guest_contacts(id) ON DELETE CASCADE,
  title             TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 120),
  total_paise       BIGINT NOT NULL CHECK (total_paise > 0 AND total_paise <= 100000000000),
  guest_share_paise BIGINT NOT NULL CHECK (guest_share_paise > 0 AND guest_share_paise <= total_paise),
  paid_by_owner     BOOLEAN NOT NULL DEFAULT TRUE,
  expense_date      DATE NOT NULL DEFAULT CURRENT_DATE,
  settled_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_guest_contacts_owner_id
  ON public.guest_contacts (owner_id);
CREATE INDEX IF NOT EXISTS idx_guest_expenses_owner_id
  ON public.guest_expenses (owner_id);
CREATE INDEX IF NOT EXISTS idx_guest_expenses_guest_id
  ON public.guest_expenses (guest_id);

DROP TRIGGER IF EXISTS active_account_write_guard ON public.guest_contacts;
CREATE TRIGGER active_account_write_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.guest_contacts
  FOR EACH ROW EXECUTE FUNCTION public.enforce_active_account_write();

DROP TRIGGER IF EXISTS active_account_write_guard ON public.guest_expenses;
CREATE TRIGGER active_account_write_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.guest_expenses
  FOR EACH ROW EXECUTE FUNCTION public.enforce_active_account_write();

ALTER TABLE public.guest_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.guest_expenses ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "active_account_required" ON public.guest_contacts;
CREATE POLICY "active_account_required"
  ON public.guest_contacts
  AS RESTRICTIVE
  FOR ALL
  TO authenticated
  USING (public.is_active_account())
  WITH CHECK (public.is_active_account());

DROP POLICY IF EXISTS "guest_contacts_owner_select" ON public.guest_contacts;
CREATE POLICY "guest_contacts_owner_select"
  ON public.guest_contacts
  FOR SELECT
  TO authenticated
  USING (owner_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "active_account_required" ON public.guest_expenses;
CREATE POLICY "active_account_required"
  ON public.guest_expenses
  AS RESTRICTIVE
  FOR ALL
  TO authenticated
  USING (public.is_active_account())
  WITH CHECK (public.is_active_account());

DROP POLICY IF EXISTS "guest_expenses_owner_select" ON public.guest_expenses;
CREATE POLICY "guest_expenses_owner_select"
  ON public.guest_expenses
  FOR SELECT
  TO authenticated
  USING (owner_id = (SELECT auth.uid()));

REVOKE ALL ON TABLE public.guest_contacts, public.guest_expenses FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.guest_contacts, public.guest_expenses TO authenticated;

CREATE OR REPLACE FUNCTION public.create_guest_contact(
  p_display_name TEXT,
  p_contact_hint TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_display_name TEXT;
  v_contact_hint TEXT;
  v_guest_id UUID;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  v_display_name := pg_catalog.btrim(p_display_name);
  v_contact_hint := NULLIF(pg_catalog.btrim(p_contact_hint), '');

  IF v_display_name IS NULL
    OR pg_catalog.char_length(v_display_name) NOT BETWEEN 1 AND 60
    OR (v_contact_hint IS NOT NULL AND pg_catalog.char_length(v_contact_hint) > 100) THEN
    RAISE EXCEPTION 'Guest contact details are invalid' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.guest_contacts (owner_id, display_name, contact_hint)
  VALUES (v_user_id, v_display_name, v_contact_hint)
  RETURNING id INTO v_guest_id;

  RETURN v_guest_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.create_guest_contact(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_guest_contact(TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.add_guest_expense(
  p_guest_id UUID,
  p_title TEXT,
  p_total_paise BIGINT,
  p_guest_share_paise BIGINT,
  p_paid_by_owner BOOLEAN DEFAULT TRUE,
  p_expense_date DATE DEFAULT CURRENT_DATE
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
  v_guest_expense_id UUID;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  v_title := pg_catalog.btrim(p_title);
  IF p_guest_id IS NULL
    OR v_title IS NULL
    OR pg_catalog.char_length(v_title) NOT BETWEEN 1 AND 120
    OR p_total_paise IS NULL OR p_total_paise <= 0 OR p_total_paise > 100000000000
    OR p_guest_share_paise IS NULL OR p_guest_share_paise <= 0 OR p_guest_share_paise > p_total_paise
    OR p_paid_by_owner IS NULL
    OR p_expense_date IS NULL THEN
    RAISE EXCEPTION 'Guest expense details are invalid' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.guest_contacts AS gc
    WHERE gc.id = p_guest_id
      AND gc.owner_id = v_user_id
  ) THEN
    RAISE EXCEPTION 'Guest contact not found or access denied' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.guest_expenses (
    owner_id, guest_id, title, total_paise, guest_share_paise, paid_by_owner, expense_date
  )
  VALUES (
    v_user_id, p_guest_id, v_title, p_total_paise, p_guest_share_paise, p_paid_by_owner, p_expense_date
  )
  RETURNING id INTO v_guest_expense_id;

  RETURN v_guest_expense_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.add_guest_expense(UUID, TEXT, BIGINT, BIGINT, BOOLEAN, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_guest_expense(UUID, TEXT, BIGINT, BIGINT, BOOLEAN, DATE) TO authenticated;

CREATE OR REPLACE FUNCTION public.settle_guest_expense(p_guest_expense_id UUID)
RETURNS BOOLEAN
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

  IF p_guest_expense_id IS NULL THEN
    RAISE EXCEPTION 'Guest expense ID is required' USING ERRCODE = '22023';
  END IF;

  UPDATE public.guest_expenses
  SET settled_at = COALESCE(settled_at, NOW())
  WHERE id = p_guest_expense_id
    AND owner_id = v_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Guest expense not found or access denied' USING ERRCODE = '42501';
  END IF;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.settle_guest_expense(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.settle_guest_expense(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_guest_contact(p_guest_id UUID)
RETURNS BOOLEAN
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

  IF p_guest_id IS NULL THEN
    RAISE EXCEPTION 'Guest contact ID is required' USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.guest_contacts
  WHERE id = p_guest_id
    AND owner_id = v_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Guest contact not found or access denied' USING ERRCODE = '42501';
  END IF;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_guest_contact(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_guest_contact(UUID) TO authenticated;

-- =============================================================================
-- 4. RECEIPTS STORAGE BUCKET & ATTACHMENT RPC
-- =============================================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'receipts',
  'receipts',
  FALSE,
  5242880,
  ARRAY['image/webp', 'image/jpeg', 'image/png']
)
ON CONFLICT (id) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_expenses_receipt_url
  ON public.expenses (receipt_url)
  WHERE receipt_url IS NOT NULL;

DROP POLICY IF EXISTS "receipts_owner_insert" ON storage.objects;
CREATE POLICY "receipts_owner_insert"
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'receipts'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
    AND public.is_active_account()
  );

DROP POLICY IF EXISTS "receipts_owner_update" ON storage.objects;
CREATE POLICY "receipts_owner_update"
  ON storage.objects
  FOR UPDATE
  TO authenticated
  USING (
    bucket_id = 'receipts'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
    AND public.is_active_account()
  )
  WITH CHECK (
    bucket_id = 'receipts'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
    AND public.is_active_account()
  );

DROP POLICY IF EXISTS "receipts_owner_delete" ON storage.objects;
CREATE POLICY "receipts_owner_delete"
  ON storage.objects
  FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'receipts'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
    AND public.is_active_account()
  );

DROP POLICY IF EXISTS "receipts_participant_select" ON storage.objects;
CREATE POLICY "receipts_participant_select"
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'receipts'
    AND public.is_active_account()
    AND (
      (storage.foldername(name))[1] = (SELECT auth.uid())::text
      OR EXISTS (
        SELECT 1
        FROM public.expenses e
        WHERE e.receipt_url = name
          AND public.can_access_expense((SELECT auth.uid()), e.id)
      )
    )
  );

CREATE OR REPLACE FUNCTION public.attach_expense_receipt(
  p_expense_id UUID,
  p_receipt_path TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_path TEXT;
  v_expense public.expenses%ROWTYPE;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  v_path := pg_catalog.btrim(p_receipt_path);

  IF p_expense_id IS NULL
    OR v_path IS NULL
    OR pg_catalog.char_length(v_path) NOT BETWEEN 1 AND 500
    OR NOT pg_catalog.starts_with(v_path, v_user_id::text || '/')
    OR pg_catalog.strpos(v_path, '..') > 0
    OR pg_catalog.strpos(v_path, '\') > 0 THEN
    RAISE EXCEPTION 'Invalid expense receipt path' USING ERRCODE = '22023';
  END IF;

  SELECT *
  INTO v_expense
  FROM public.expenses AS e
  WHERE e.id = p_expense_id
  FOR UPDATE;

  IF NOT FOUND OR v_expense.creator_id <> v_user_id THEN
    RAISE EXCEPTION 'Only the expense creator can attach a receipt' USING ERRCODE = '42501';
  END IF;

  IF v_expense.status = 'deleted' THEN
    RAISE EXCEPTION 'Cannot attach a receipt to a deleted expense' USING ERRCODE = '22023';
  END IF;

  UPDATE public.expenses
  SET receipt_url = v_path,
      updated_at = NOW()
  WHERE id = p_expense_id;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.attach_expense_receipt(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attach_expense_receipt(UUID, TEXT) TO authenticated;

-- =============================================================================
-- 5. PAYMENT REMINDER, ARCHIVE GROUP, UPGRADED UPDATE_EXPENSE_WITH_RECORDS,
--    AND DELETE_ACCOUNT() CLEANUP
-- =============================================================================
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
      AND n.created_at > NOW() - INTERVAL '12 hours'
  ) THEN
    RAISE EXCEPTION 'Reminder already sent recently' USING ERRCODE = 'P0001';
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

CREATE OR REPLACE FUNCTION public.archive_group(
  p_group_id UUID,
  p_archived BOOLEAN DEFAULT TRUE
)
RETURNS BOOLEAN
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

  IF p_group_id IS NULL OR p_archived IS NULL THEN
    RAISE EXCEPTION 'Group ID and archive flag are required' USING ERRCODE = '22023';
  END IF;

  IF NOT public.is_group_admin(v_user_id, p_group_id) THEN
    RAISE EXCEPTION 'Only group admins can archive or unarchive this group'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.groups
  SET archived_at = CASE WHEN p_archived THEN NOW() ELSE NULL END,
      updated_at = NOW()
  WHERE id = p_group_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Group not found' USING ERRCODE = 'P0002';
  END IF;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.archive_group(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.archive_group(UUID, BOOLEAN) TO authenticated;

-- Upgrade update_expense_with_records from 7 args to 10 args
DROP FUNCTION IF EXISTS public.update_expense_with_records(
  UUID, TIMESTAMPTZ, TEXT, BIGINT, DATE, TEXT, TEXT
);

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

  -- Global lock order: pair advisory locks first (existing + replacement pairs), then expense lock and row FOR UPDATE.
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

-- Extend delete_account() to also purge recurring_expenses, guest_expenses, and guest_contacts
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

COMMIT;
