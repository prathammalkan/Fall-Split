-- Migration: 20261214000000_minimal_core_schema_cleanup.sql
-- Purpose:
--   Align database schema and RPC surface strictly with the rebuilt minimal core Fall Split app:
--   1. Remove phonebook/email hash syncing & contact matching (profiles.email_hash, phone_hash, RPCs).
--   2. Remove off-app guest contacts/expenses & invitation target_guest_id promotion bloat.
--   3. Remove itemized line-item tables/RPCs, receipt attachment columns/RPCs, expense_comments,
--      expense_history, recurring_expenses, and bulk_delete_my_expenses.
--   4. Update surviving triggers and RPCs (handle_new_user, enforce_invitation_token_integrity,
--      get_or_create_invite_token, get_invitation_preview, accept_invitation,
--      update_expense_with_records, delete_expense, delete_account) so zero broken table/column
--      references remain.

BEGIN;

-- =============================================================================
-- 1. UPDATE AUTH USER TRIGGER (NO CONTACT HASHES)
-- =============================================================================
DROP TRIGGER IF EXISTS on_auth_user_contact_sync ON auth.users;

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  email_prefix TEXT;
  base_username TEXT;
  final_username TEXT;
  raw_display TEXT;
  final_display TEXT;
  counter INT := 0;
BEGIN
  email_prefix := split_part(COALESCE(NEW.email, ''), '@', 1);
  base_username := lower(regexp_replace(email_prefix, '[^a-z0-9_]', '', 'g'));

  IF base_username IS NULL OR char_length(base_username) < 3 THEN
    base_username := COALESCE(base_username, '') || 'usr';
  END IF;

  base_username := substring(base_username, 1, 20);
  final_username := base_username;
  WHILE EXISTS (SELECT 1 FROM public.profiles WHERE username = final_username) LOOP
    counter := counter + 1;
    final_username := base_username || counter::TEXT;
  END LOOP;

  raw_display := COALESCE(
    NULLIF(btrim(NEW.raw_user_meta_data->>'full_name'), ''),
    NULLIF(btrim(NEW.raw_user_meta_data->>'name'), ''),
    NULLIF(btrim(email_prefix), ''),
    'User'
  );
  final_display := substring(raw_display, 1, 60);

  INSERT INTO public.profiles (id, username, display_name, avatar_url)
  VALUES (
    NEW.id,
    final_username,
    final_display,
    NULLIF(
      btrim(COALESCE(NEW.raw_user_meta_data->>'avatar_url', NEW.raw_user_meta_data->>'picture')),
      ''
    )
  )
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.notification_preferences (user_id)
  VALUES (NEW.id)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;

-- =============================================================================
-- 2. CLEAN INVITATION INTEGRITY TRIGGER & INVITE RPCS
-- =============================================================================
CREATE OR REPLACE FUNCTION public.enforce_invitation_token_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
SET row_security = off
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(
      NEW.id, NEW.token, NEW.type, NEW.creator_id, NEW.target_id,
      NEW.max_uses, NEW.expires_at, NEW.created_at
    ) IS DISTINCT FROM ROW(
      OLD.id, OLD.token, OLD.type, OLD.creator_id, OLD.target_id,
      OLD.max_uses, OLD.expires_at, OLD.created_at
    ) THEN
      RAISE EXCEPTION 'Invitation identity and redemption limits cannot be changed'
        USING ERRCODE = '42501';
    END IF;

    IF NEW.use_count < OLD.use_count THEN
      RAISE EXCEPTION 'Invitation use count cannot be decreased'
        USING ERRCODE = '42501';
    END IF;

    IF NEW.use_count > OLD.use_count THEN
      IF NOT EXISTS (
        SELECT 1
        FROM public.profiles AS creator
        WHERE creator.id = NEW.creator_id
          AND creator.deleted_at IS NULL
      ) THEN
        RAISE EXCEPTION 'Invitation creator must be an active account'
          USING ERRCODE = '42501';
      END IF;

      IF OLD.type = 'group' AND NOT EXISTS (
        SELECT 1
        FROM public.group_members AS member
        WHERE member.group_id = OLD.target_id
          AND member.user_id = OLD.creator_id
          AND member.role = 'admin'
          AND member.removed_at IS NULL
      ) THEN
        RAISE EXCEPTION 'Group invitation creator must remain an active group admin'
          USING ERRCODE = '42501';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles AS creator
    WHERE creator.id = NEW.creator_id
      AND creator.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Invitation creator must be an active account'
      USING ERRCODE = '42501';
  END IF;

  IF auth.uid() IS NOT NULL AND NEW.creator_id <> auth.uid() THEN
    RAISE EXCEPTION 'Invitation creator must be the authenticated user'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.type = 'friend' AND NEW.target_id IS NOT NULL THEN
    RAISE EXCEPTION 'Friend invitations cannot target a group'
      USING ERRCODE = '22023';
  END IF;

  IF NEW.type = 'group' AND (
    NEW.target_id IS NULL
    OR NOT EXISTS (
      SELECT 1
      FROM public.group_members AS member
      WHERE member.group_id = NEW.target_id
        AND member.user_id = NEW.creator_id
        AND member.role = 'admin'
        AND member.removed_at IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'Group invitations require an active group admin'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.enforce_invitation_token_integrity() FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.get_or_create_invite_token(TEXT, UUID, UUID, BOOLEAN);

CREATE OR REPLACE FUNCTION public.get_or_create_invite_token(
  p_type TEXT DEFAULT 'friend',
  p_target_id UUID DEFAULT NULL,
  p_force_new BOOLEAN DEFAULT FALSE
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_type TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_type, 'friend')));
  v_existing_token TEXT;
  v_new_token TEXT;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF v_type NOT IN ('friend', 'group') THEN
    RAISE EXCEPTION 'Invalid invitation type' USING ERRCODE = '22023';
  END IF;

  IF v_type = 'friend' AND p_target_id IS NOT NULL THEN
    RAISE EXCEPTION 'Friend invitations cannot target a group' USING ERRCODE = '22023';
  END IF;

  IF v_type = 'group' AND (
    p_target_id IS NULL OR NOT EXISTS (
      SELECT 1
      FROM public.group_members AS gm
      INNER JOIN public.groups AS g ON g.id = gm.group_id
      WHERE gm.group_id = p_target_id
        AND gm.user_id = v_user_id
        AND gm.role = 'admin'
        AND gm.removed_at IS NULL
        AND g.archived_at IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'Group admin access on an active group is required' USING ERRCODE = '42501';
  END IF;

  IF NOT COALESCE(p_force_new, FALSE) THEN
    SELECT t.token
    INTO v_existing_token
    FROM public.invitation_tokens AS t
    WHERE t.creator_id = v_user_id
      AND t.type = v_type
      AND t.target_id IS NOT DISTINCT FROM p_target_id
      AND t.revoked_at IS NULL
      AND t.use_count < t.max_uses
      AND (t.expires_at IS NULL OR t.expires_at > pg_catalog.now() + INTERVAL '1 day')
    ORDER BY t.created_at DESC
    LIMIT 1;

    IF v_existing_token IS NOT NULL THEN
      RETURN v_existing_token;
    END IF;
  ELSE
    UPDATE public.invitation_tokens
    SET revoked_at = pg_catalog.now()
    WHERE creator_id = v_user_id
      AND type = v_type
      AND target_id IS NOT DISTINCT FROM p_target_id
      AND revoked_at IS NULL;
  END IF;

  v_new_token := pg_catalog.replace(gen_random_uuid()::TEXT, '-', '')
    || pg_catalog.replace(gen_random_uuid()::TEXT, '-', '');

  INSERT INTO public.invitation_tokens (
    token, type, creator_id, target_id, max_uses, expires_at
  )
  VALUES (
    v_new_token,
    v_type,
    v_user_id,
    p_target_id,
    20,
    pg_catalog.now() + INTERVAL '7 days'
  );

  RETURN v_new_token;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_or_create_invite_token(TEXT, UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_or_create_invite_token(TEXT, UUID, BOOLEAN) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_invitation_preview(p_token TEXT)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
  SELECT pg_catalog.jsonb_build_object(
    'type', invitation.type,
    'creator_name', profile.display_name
  )
  FROM public.invitation_tokens AS invitation
  JOIN public.profiles AS profile ON profile.id = invitation.creator_id
  WHERE invitation.token = p_token
    AND profile.deleted_at IS NULL
    AND invitation.revoked_at IS NULL
    AND (invitation.expires_at IS NULL OR invitation.expires_at > pg_catalog.now())
    AND invitation.use_count < invitation.max_uses
  LIMIT 1;
$function$;

REVOKE ALL ON FUNCTION public.get_invitation_preview(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_invitation_preview(TEXT) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.accept_invitation(p_token TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_caller_id UUID := auth.uid();
  v_token_record public.invitation_tokens%ROWTYPE;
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

-- =============================================================================
-- 3. CLEAN EXPENSE EDIT & DELETE RPCS (NO EXPENSE_HISTORY OR EXPENSE_ITEMS)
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

    IF v_new_split_method NOT IN ('equal', 'unequal', 'manual', 'percentage', 'shares') THEN
      RAISE EXCEPTION 'Unsupported split method' USING ERRCODE = '22023';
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
  END IF;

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

  RETURN p_expense_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.update_expense_with_records(
  UUID, TIMESTAMPTZ, TEXT, BIGINT, DATE, TEXT, TEXT, TEXT, JSONB, JSONB
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_expense_with_records(
  UUID, TIMESTAMPTZ, TEXT, BIGINT, DATE, TEXT, TEXT, TEXT, JSONB, JSONB
) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_expense(p_expense_id UUID)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_expense public.expenses%ROWTYPE;
  v_pair_key TEXT;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF p_expense_id IS NULL THEN
    RAISE EXCEPTION 'Expense details are invalid' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_expense
  FROM public.expenses AS expense
  WHERE expense.id = p_expense_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_expense.creator_id <> v_user_id THEN
    RAISE EXCEPTION 'Only the expense creator may delete this expense' USING ERRCODE = '42501';
  END IF;

  IF v_expense.status = 'deleted' THEN
    RAISE EXCEPTION 'Expense is already deleted' USING ERRCODE = '22023';
  END IF;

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

  SELECT * INTO v_expense
  FROM public.expenses AS expense
  WHERE expense.id = p_expense_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_expense.creator_id <> v_user_id THEN
    RAISE EXCEPTION 'Only the expense creator may delete this expense' USING ERRCODE = '42501';
  END IF;

  IF v_expense.status = 'deleted' THEN
    RAISE EXCEPTION 'Expense is already deleted' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.settlements AS s
    JOIN public.expense_payers AS p ON p.expense_id = p_expense_id
    JOIN public.expense_shares AS share ON share.expense_id = p_expense_id
    WHERE p.user_id <> share.user_id
      AND (
        (s.payer_id = share.user_id AND s.recipient_id = p.user_id) OR
        (s.payer_id = p.user_id AND s.recipient_id = share.user_id)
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
    RAISE EXCEPTION 'Cannot delete expense while a related settlement is pending or confirmed'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.expenses
  SET
    status = 'deleted',
    voided_at = NULL,
    voided_by = NULL,
    void_reason = NULL,
    updated_at = pg_catalog.now()
  WHERE id = p_expense_id;

  DELETE FROM public.expense_payers WHERE expense_id = p_expense_id;
  DELETE FROM public.expense_shares WHERE expense_id = p_expense_id;
  DELETE FROM public.expense_approvals WHERE expense_id = p_expense_id;

  RETURN p_expense_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_expense(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_expense(UUID) TO authenticated;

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

  UPDATE public.group_members
  SET removed_at = pg_catalog.now()
  WHERE group_id = p_group_id
    AND removed_at IS NULL;

  UPDATE public.invitation_tokens
  SET revoked_at = pg_catalog.now()
  WHERE type = 'group'
    AND target_id = p_group_id
    AND revoked_at IS NULL;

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
-- 4. CLEAN ACCOUNT DELETION RPC (NO DROPPED TABLES / HASH COLUMNS)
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

  DELETE FROM public.native_push_tokens
  WHERE user_id = v_user_id;

  DELETE FROM public.notifications
  WHERE user_id = v_user_id;

  DELETE FROM public.notification_preferences
  WHERE user_id = v_user_id;

  DELETE FROM public.idempotency_records
  WHERE user_id = v_user_id;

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

-- =============================================================================
-- 5. DROP CUT FEATURE RPCS, TABLES, INDEXES & COLUMNS
-- =============================================================================
DROP FUNCTION IF EXISTS public.sync_profile_contact_hashes();
DROP FUNCTION IF EXISTS public.compute_email_hash(TEXT);
DROP FUNCTION IF EXISTS public.compute_phone_hash(TEXT);
DROP FUNCTION IF EXISTS public.set_my_phone_contact(TEXT);
DROP FUNCTION IF EXISTS public.match_contacts_by_hash(TEXT[]);

DROP FUNCTION IF EXISTS public.create_guest_contact(TEXT, TEXT);
DROP FUNCTION IF EXISTS public.create_guest_contact(TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.add_guest_expense(UUID, TEXT, BIGINT, BIGINT, BOOLEAN, DATE);
DROP FUNCTION IF EXISTS public.add_guest_expense(UUID, TEXT, BIGINT, BIGINT, BOOLEAN, DATE, UUID, TEXT, TEXT, UUID);
DROP FUNCTION IF EXISTS public.settle_guest_expense(UUID);
DROP FUNCTION IF EXISTS public.delete_guest_contact(UUID);

DROP FUNCTION IF EXISTS public.create_recurring_expense(TEXT, BIGINT, TEXT, DATE, UUID, TEXT, TEXT, TEXT, JSONB, JSONB);
DROP FUNCTION IF EXISTS public.update_recurring_expense(UUID, TEXT, BIGINT, TEXT, DATE, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.process_due_recurring_expenses();
DROP FUNCTION IF EXISTS public.set_recurring_expense_active(UUID, BOOLEAN);
DROP FUNCTION IF EXISTS public.delete_recurring_expense(UUID);

DROP FUNCTION IF EXISTS public.add_expense_comment(UUID, TEXT);
DROP FUNCTION IF EXISTS public.delete_expense_comment(UUID);
DROP FUNCTION IF EXISTS public.attach_expense_receipt(UUID, TEXT);
DROP FUNCTION IF EXISTS public.detach_expense_receipt(UUID);
DROP FUNCTION IF EXISTS public.create_itemized_expense_with_records(JSONB, JSONB, JSONB, JSONB);
DROP FUNCTION IF EXISTS public.bulk_delete_my_expenses(UUID[]);

DROP TABLE IF EXISTS public.guest_expenses CASCADE;
DROP TABLE IF EXISTS public.guest_contacts CASCADE;
DROP TABLE IF EXISTS public.recurring_expenses CASCADE;
DROP TABLE IF EXISTS public.expense_comments CASCADE;
DROP TABLE IF EXISTS public.expense_item_allocations CASCADE;
DROP TABLE IF EXISTS public.expense_item_participants CASCADE;
DROP TABLE IF EXISTS public.expense_items CASCADE;
DROP TABLE IF EXISTS public.expense_history CASCADE;

DROP INDEX IF EXISTS public.idx_profiles_email_hash;
DROP INDEX IF EXISTS public.idx_profiles_phone_hash;

ALTER TABLE public.profiles
  DROP COLUMN IF EXISTS email_hash,
  DROP COLUMN IF EXISTS phone_hash;

ALTER TABLE public.invitation_tokens
  DROP COLUMN IF EXISTS target_guest_id;

DROP POLICY IF EXISTS "receipts_participant_select" ON storage.objects;
DROP POLICY IF EXISTS "receipts_owner_insert" ON storage.objects;
DROP POLICY IF EXISTS "receipts_owner_update" ON storage.objects;
DROP POLICY IF EXISTS "receipts_owner_delete" ON storage.objects;

ALTER TABLE public.expenses
  DROP COLUMN IF EXISTS receipt_url;

NOTIFY pgrst, 'reload schema';

COMMIT;
