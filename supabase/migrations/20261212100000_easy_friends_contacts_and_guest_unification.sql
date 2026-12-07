-- Migration: 20261212100000_easy_friends_contacts_and_guest_unification.sql
-- Purpose:
--   1. Privacy-preserving contact matching (email_hash / phone_hash on profiles,
--      automatic sync from auth.users, set_my_phone_contact, match_contacts_by_hash).
--   2. Group co-splitter friend suggestions via get_suggested_friends().
--   3. Unify off-app guest_contacts & guest_expenses with groups, categories,
--      linked multi-way expenses, persistent get_or_create_invite_token, richer
--      get_invitation_preview, and automatic claim + ledger promotion in accept_invitation.
--   4. Extend delete_account() to wipe contact hashes.

BEGIN;

-- =============================================================================
-- 1. PRIVACY-PRESERVING CONTACT HASHES ON PROFILES
-- =============================================================================
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS email_hash TEXT,
  ADD COLUMN IF NOT EXISTS phone_hash TEXT;

CREATE INDEX IF NOT EXISTS idx_profiles_email_hash
  ON public.profiles (email_hash)
  WHERE deleted_at IS NULL AND email_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_profiles_phone_hash
  ON public.profiles (phone_hash)
  WHERE deleted_at IS NULL AND phone_hash IS NOT NULL;

CREATE OR REPLACE FUNCTION public.compute_email_hash(p_email TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_clean TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, '')));
BEGIN
  IF v_clean = '' OR pg_catalog.strpos(v_clean, '@') = 0 THEN
    RETURN NULL;
  END IF;
  RETURN pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to('email:' || v_clean, 'UTF8')),
    'hex'
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.compute_email_hash(TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.compute_phone_hash(p_phone TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_digits TEXT := pg_catalog.regexp_replace(COALESCE(p_phone, ''), '[^0-9]', '', 'g');
  v_key TEXT;
BEGIN
  IF pg_catalog.char_length(v_digits) < 7 OR pg_catalog.char_length(v_digits) > 15 THEN
    RETURN NULL;
  END IF;
  IF pg_catalog.char_length(v_digits) >= 10 THEN
    v_key := 'tel10:' || pg_catalog.right(v_digits, 10);
  ELSE
    v_key := 'tel:' || v_digits;
  END IF;
  RETURN pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(v_key, 'UTF8')),
    'hex'
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.compute_phone_hash(TEXT) FROM PUBLIC, anon, authenticated;

-- Backfill email_hash & phone_hash for existing active accounts
UPDATE public.profiles AS p
SET
  email_hash = public.compute_email_hash(u.email),
  phone_hash = COALESCE(p.phone_hash, public.compute_phone_hash(u.phone))
FROM auth.users AS u
WHERE u.id = p.id
  AND p.deleted_at IS NULL;

-- Update handle_new_user() to populate contact hashes on signup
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

  INSERT INTO public.profiles (id, username, display_name, avatar_url, email_hash, phone_hash)
  VALUES (
    NEW.id,
    final_username,
    final_display,
    NULLIF(btrim(COALESCE(NEW.raw_user_meta_data->>'avatar_url', NEW.raw_user_meta_data->>'picture')), ''),
    public.compute_email_hash(NEW.email),
    public.compute_phone_hash(NEW.phone)
  )
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.notification_preferences (user_id)
  VALUES (NEW.id)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.sync_profile_contact_hashes()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
BEGIN
  UPDATE public.profiles
  SET
    email_hash = COALESCE(public.compute_email_hash(NEW.email), email_hash),
    phone_hash = COALESCE(public.compute_phone_hash(NEW.phone), phone_hash),
    updated_at = pg_catalog.now()
  WHERE id = NEW.id
    AND deleted_at IS NULL;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_profile_contact_hashes() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS on_auth_user_contact_sync ON auth.users;
CREATE TRIGGER on_auth_user_contact_sync
  AFTER UPDATE OF email, phone ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_profile_contact_hashes();

CREATE OR REPLACE FUNCTION public.set_my_phone_contact(p_phone TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_trimmed TEXT := pg_catalog.btrim(COALESCE(p_phone, ''));
  v_hash TEXT;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF v_trimmed = '' THEN
    UPDATE public.profiles
    SET phone_hash = NULL, updated_at = pg_catalog.now()
    WHERE id = v_user_id AND deleted_at IS NULL;
    RETURN TRUE;
  END IF;

  v_hash := public.compute_phone_hash(v_trimmed);
  IF v_hash IS NULL THEN
    RAISE EXCEPTION 'Enter a valid phone number (7 to 15 digits)' USING ERRCODE = '22023';
  END IF;

  UPDATE public.profiles
  SET phone_hash = v_hash, updated_at = pg_catalog.now()
  WHERE id = v_user_id AND deleted_at IS NULL;

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.set_my_phone_contact(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_my_phone_contact(TEXT) TO authenticated;

-- =============================================================================
-- 2. MATCH CONTACTS BY HASH & SUGGEST GROUP CO-SPLITTERS
-- =============================================================================
CREATE OR REPLACE FUNCTION public.match_contacts_by_hash(p_hashes TEXT[])
RETURNS TABLE(
  matched_hash TEXT,
  id UUID,
  username TEXT,
  display_name TEXT,
  avatar_url TEXT,
  friend_status TEXT,
  pending_direction TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_hashes TEXT[];
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  IF p_hashes IS NULL OR pg_catalog.array_length(p_hashes, 1) IS NULL THEN
    RETURN;
  END IF;

  IF pg_catalog.array_length(p_hashes, 1) > 250 THEN
    RAISE EXCEPTION 'Cannot match more than 250 contact hashes per request' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.array_agg(DISTINCT pg_catalog.lower(pg_catalog.btrim(h)))
  INTO v_hashes
  FROM pg_catalog.unnest(p_hashes) AS h
  WHERE h ~ '^[a-fA-F0-9]{64}$';

  IF v_hashes IS NULL OR pg_catalog.array_length(v_hashes, 1) IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    CASE
      WHEN p.email_hash = ANY(v_hashes) THEN p.email_hash
      ELSE p.phone_hash
    END AS matched_hash,
    p.id,
    p.username,
    p.display_name,
    p.avatar_url,
    CASE
      WHEN fr.status = 'accepted' THEN 'accepted'
      WHEN fr.status = 'pending' THEN 'pending'
      ELSE 'none'
    END AS friend_status,
    CASE
      WHEN fr.status = 'pending' AND fr.sender_id = v_user_id THEN 'sent'
      WHEN fr.status = 'pending' AND fr.receiver_id = v_user_id THEN 'received'
      ELSE NULL::TEXT
    END AS pending_direction
  FROM public.profiles AS p
  LEFT JOIN LATERAL (
    SELECT f.status, f.sender_id, f.receiver_id
    FROM public.friend_requests AS f
    WHERE LEAST(f.sender_id, f.receiver_id) = LEAST(v_user_id, p.id)
      AND GREATEST(f.sender_id, f.receiver_id) = GREATEST(v_user_id, p.id)
    LIMIT 1
  ) AS fr ON TRUE
  WHERE p.deleted_at IS NULL
    AND p.id <> v_user_id
    AND (p.email_hash = ANY(v_hashes) OR p.phone_hash = ANY(v_hashes))
    AND COALESCE(fr.status, 'none') <> 'blocked'
  ORDER BY p.display_name ASC
  LIMIT 50;
END;
$function$;

REVOKE ALL ON FUNCTION public.match_contacts_by_hash(TEXT[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.match_contacts_by_hash(TEXT[]) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_suggested_friends()
RETURNS TABLE(
  id UUID,
  username TEXT,
  display_name TEXT,
  avatar_url TEXT,
  shared_groups_count BIGINT,
  pending_direction TEXT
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

  RETURN QUERY
  SELECT
    p.id,
    p.username,
    p.display_name,
    p.avatar_url,
    pg_catalog.count(DISTINCT gm_other.group_id)::BIGINT AS shared_groups_count,
    CASE
      WHEN fr.status = 'pending' AND fr.sender_id = v_user_id THEN 'sent'
      WHEN fr.status = 'pending' AND fr.receiver_id = v_user_id THEN 'received'
      ELSE NULL::TEXT
    END AS pending_direction
  FROM public.group_members AS gm_self
  INNER JOIN public.groups AS g
    ON g.id = gm_self.group_id
   AND g.archived_at IS NULL
  INNER JOIN public.group_members AS gm_other
    ON gm_other.group_id = gm_self.group_id
   AND gm_other.user_id <> v_user_id
   AND gm_other.removed_at IS NULL
  INNER JOIN public.profiles AS p
    ON p.id = gm_other.user_id
   AND p.deleted_at IS NULL
  LEFT JOIN LATERAL (
    SELECT f.status, f.sender_id, f.receiver_id
    FROM public.friend_requests AS f
    WHERE LEAST(f.sender_id, f.receiver_id) = LEAST(v_user_id, p.id)
      AND GREATEST(f.sender_id, f.receiver_id) = GREATEST(v_user_id, p.id)
    LIMIT 1
  ) AS fr ON TRUE
  WHERE gm_self.user_id = v_user_id
    AND gm_self.removed_at IS NULL
    AND COALESCE(fr.status, 'none') NOT IN ('accepted', 'blocked')
  GROUP BY p.id, p.username, p.display_name, p.avatar_url, fr.status, fr.sender_id, fr.receiver_id
  ORDER BY shared_groups_count DESC, p.display_name ASC
  LIMIT 20;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_suggested_friends() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_suggested_friends() TO authenticated;

-- =============================================================================
-- 3. UNIFY GUEST CONTACTS & GUEST EXPENSES WITH MAIN LEDGER & AUTO-CLAIM
-- =============================================================================
ALTER TABLE public.guest_contacts
  ADD COLUMN IF NOT EXISTS contact_hash TEXT,
  ADD COLUMN IF NOT EXISTS claimed_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_guest_contacts_unclaimed
  ON public.guest_contacts (owner_id)
  WHERE claimed_by IS NULL;

ALTER TABLE public.guest_expenses
  ADD COLUMN IF NOT EXISTS group_id UUID REFERENCES public.groups(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS category TEXT,
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS linked_expense_id UUID REFERENCES public.expenses(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS promoted_expense_id UUID REFERENCES public.expenses(id) ON DELETE SET NULL;

-- Relax old constraint so guest-paid full-amount (guest_share_paise = 0) works cleanly
DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT conname
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.guest_expenses'::regclass
      AND contype = 'c'
      AND pg_catalog.pg_get_constraintdef(oid) ILIKE '%guest_share_paise%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.guest_expenses DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;
END$$;

ALTER TABLE public.guest_expenses
  ADD CONSTRAINT guest_expenses_share_valid CHECK (
    guest_share_paise >= 0
    AND guest_share_paise <= total_paise
    AND NOT (paid_by_owner AND guest_share_paise = 0)
    AND NOT (NOT paid_by_owner AND guest_share_paise = total_paise)
  );

CREATE INDEX IF NOT EXISTS idx_guest_expenses_linked_expense
  ON public.guest_expenses (linked_expense_id)
  WHERE linked_expense_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_guest_expenses_group_unsettled
  ON public.guest_expenses (group_id)
  WHERE group_id IS NOT NULL AND settled_at IS NULL;

ALTER TABLE public.invitation_tokens
  ADD COLUMN IF NOT EXISTS target_guest_id UUID REFERENCES public.guest_contacts(id) ON DELETE SET NULL;

-- Update token integrity trigger to allow target_guest_id on owner's unclaimed friend invite
CREATE OR REPLACE FUNCTION public.enforce_invitation_token_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  IF NOT public.is_active_account(NEW.creator_id) THEN
    RAISE EXCEPTION 'Invitation creator must be an active account'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.creator_id IS DISTINCT FROM OLD.creator_id
      OR NEW.type IS DISTINCT FROM OLD.type
      OR NEW.target_id IS DISTINCT FROM OLD.target_id
      OR NEW.target_guest_id IS DISTINCT FROM OLD.target_guest_id
      OR NEW.token IS DISTINCT FROM OLD.token THEN
      RAISE EXCEPTION 'Invitation token attributes are immutable after creation'
        USING ERRCODE = '42501';
    END IF;

    IF NEW.type = 'group' AND NOT EXISTS (
      SELECT 1
      FROM public.group_members AS member
      WHERE member.group_id = NEW.target_id
        AND member.user_id = NEW.creator_id
        AND member.role = 'admin'
        AND member.removed_at IS NULL
    ) THEN
      RAISE EXCEPTION 'Group invitation creator must remain an active group admin'
        USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  IF auth.uid() IS NOT NULL AND NEW.creator_id <> auth.uid() THEN
    RAISE EXCEPTION 'Invitation creator must be the authenticated user'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.type = 'friend' AND NEW.target_id IS NOT NULL THEN
    RAISE EXCEPTION 'Friend invitations cannot target a group'
      USING ERRCODE = '22023';
  END IF;

  IF NEW.target_guest_id IS NOT NULL THEN
    IF NEW.type <> 'friend' THEN
      RAISE EXCEPTION 'Guest claim invitations must be friend invitations'
        USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM public.guest_contacts AS gc
      WHERE gc.id = NEW.target_guest_id
        AND gc.owner_id = NEW.creator_id
        AND gc.claimed_by IS NULL
    ) THEN
      RAISE EXCEPTION 'Target guest contact not found, already claimed, or access denied'
        USING ERRCODE = '42501';
    END IF;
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

DROP FUNCTION IF EXISTS public.create_guest_contact(TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.create_guest_contact(
  p_display_name TEXT,
  p_contact_hint TEXT DEFAULT NULL,
  p_contact_hash TEXT DEFAULT NULL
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
  v_contact_hash TEXT;
  v_guest_id UUID;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_account() THEN
    RAISE EXCEPTION 'Active authenticated account required' USING ERRCODE = '42501';
  END IF;

  v_display_name := pg_catalog.btrim(p_display_name);
  v_contact_hint := NULLIF(pg_catalog.btrim(p_contact_hint), '');
  v_contact_hash := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_contact_hash, ''))), '');

  IF v_display_name IS NULL
    OR pg_catalog.char_length(v_display_name) NOT BETWEEN 1 AND 60
    OR (v_contact_hint IS NOT NULL AND pg_catalog.char_length(v_contact_hint) > 100)
    OR (v_contact_hash IS NOT NULL AND v_contact_hash !~ '^[a-f0-9]{64}$') THEN
    RAISE EXCEPTION 'Guest contact details are invalid' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.guest_contacts (owner_id, display_name, contact_hint, contact_hash)
  VALUES (v_user_id, v_display_name, v_contact_hint, v_contact_hash)
  RETURNING id INTO v_guest_id;

  RETURN v_guest_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.create_guest_contact(TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_guest_contact(TEXT, TEXT, TEXT) TO authenticated;

DROP FUNCTION IF EXISTS public.add_guest_expense(UUID, TEXT, BIGINT, BIGINT, BOOLEAN, DATE);
CREATE OR REPLACE FUNCTION public.add_guest_expense(
  p_guest_id UUID,
  p_title TEXT,
  p_total_paise BIGINT,
  p_guest_share_paise BIGINT,
  p_paid_by_owner BOOLEAN DEFAULT TRUE,
  p_expense_date DATE DEFAULT CURRENT_DATE,
  p_group_id UUID DEFAULT NULL,
  p_category TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL,
  p_linked_expense_id UUID DEFAULT NULL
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
  v_category TEXT := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_category, '')), 60), '');
  v_notes TEXT := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_notes, '')), 500), '');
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
    OR p_guest_share_paise IS NULL OR p_guest_share_paise < 0 OR p_guest_share_paise > p_total_paise
    OR (p_paid_by_owner AND p_guest_share_paise = 0)
    OR (NOT p_paid_by_owner AND p_guest_share_paise = p_total_paise)
    OR p_paid_by_owner IS NULL
    OR p_expense_date IS NULL THEN
    RAISE EXCEPTION 'Guest expense details are invalid' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.guest_contacts AS gc
    WHERE gc.id = p_guest_id
      AND gc.owner_id = v_user_id
      AND gc.claimed_by IS NULL
  ) THEN
    RAISE EXCEPTION 'Guest contact not found, already claimed, or access denied' USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.groups AS g
    INNER JOIN public.group_members AS gm
      ON gm.group_id = g.id
     AND gm.user_id = v_user_id
     AND gm.removed_at IS NULL
    WHERE g.id = p_group_id
      AND g.archived_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Group not found, archived, or access denied' USING ERRCODE = '42501';
  END IF;

  IF p_linked_expense_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.expenses AS e
    WHERE e.id = p_linked_expense_id
      AND e.creator_id = v_user_id
      AND e.status NOT IN ('deleted', 'voided', 'cancelled')
  ) THEN
    RAISE EXCEPTION 'Linked expense not found or access denied' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.guest_expenses (
    owner_id, guest_id, title, total_paise, guest_share_paise, paid_by_owner,
    expense_date, group_id, category, notes, linked_expense_id
  )
  VALUES (
    v_user_id, p_guest_id, v_title, p_total_paise, p_guest_share_paise, p_paid_by_owner,
    p_expense_date, p_group_id, v_category, v_notes, p_linked_expense_id
  )
  RETURNING id INTO v_guest_expense_id;

  RETURN v_guest_expense_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.add_guest_expense(UUID, TEXT, BIGINT, BIGINT, BOOLEAN, DATE, UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_guest_expense(UUID, TEXT, BIGINT, BIGINT, BOOLEAN, DATE, UUID, TEXT, TEXT, UUID) TO authenticated;

-- Instant persistent invite token RPC (auto-reuses valid token so QR loads in 1 tap)
CREATE OR REPLACE FUNCTION public.get_or_create_invite_token(
  p_type TEXT DEFAULT 'friend',
  p_target_id UUID DEFAULT NULL,
  p_target_guest_id UUID DEFAULT NULL,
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

  IF p_target_guest_id IS NOT NULL THEN
    IF v_type <> 'friend' THEN
      RAISE EXCEPTION 'Guest claim links require friend invitation type' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM public.guest_contacts AS gc
      WHERE gc.id = p_target_guest_id
        AND gc.owner_id = v_user_id
        AND gc.claimed_by IS NULL
    ) THEN
      RAISE EXCEPTION 'Guest contact not found, already claimed, or access denied' USING ERRCODE = '42501';
    END IF;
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
      AND t.target_guest_id IS NOT DISTINCT FROM p_target_guest_id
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
      AND target_guest_id IS NOT DISTINCT FROM p_target_guest_id
      AND revoked_at IS NULL;
  END IF;

  v_new_token := pg_catalog.replace(gen_random_uuid()::TEXT, '-', '')
    || pg_catalog.replace(gen_random_uuid()::TEXT, '-', '');

  INSERT INTO public.invitation_tokens (
    token, type, creator_id, target_id, target_guest_id, max_uses, expires_at
  )
  VALUES (
    v_new_token,
    v_type,
    v_user_id,
    p_target_id,
    p_target_guest_id,
    20,
    pg_catalog.now() + INTERVAL '7 days'
  );

  RETURN v_new_token;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_or_create_invite_token(TEXT, UUID, UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_or_create_invite_token(TEXT, UUID, UUID, BOOLEAN) TO authenticated;

-- Update get_invitation_preview(TEXT) to include safe unclaimed guest context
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
    'creator_name', profile.display_name,
    'guest_name', CASE WHEN gc.id IS NOT NULL AND gc.claimed_by IS NULL THEN gc.display_name ELSE NULL END,
    'guest_expense_count', CASE WHEN gc.id IS NOT NULL AND gc.claimed_by IS NULL THEN (
      SELECT pg_catalog.count(*)::INT
      FROM public.guest_expenses AS ge
      WHERE ge.guest_id = gc.id
        AND ge.settled_at IS NULL
    ) ELSE 0 END,
    'guest_net_paise', CASE WHEN gc.id IS NOT NULL AND gc.claimed_by IS NULL THEN COALESCE((
      SELECT pg_catalog.sum(
        CASE WHEN ge.paid_by_owner THEN ge.guest_share_paise ELSE -(ge.total_paise - ge.guest_share_paise) END
      )::BIGINT
      FROM public.guest_expenses AS ge
      WHERE ge.guest_id = gc.id
        AND ge.settled_at IS NULL
    ), 0) ELSE 0 END
  )
  FROM public.invitation_tokens AS invitation
  JOIN public.profiles AS profile ON profile.id = invitation.creator_id
  LEFT JOIN public.guest_contacts AS gc ON gc.id = invitation.target_guest_id
  WHERE invitation.token = p_token
    AND profile.deleted_at IS NULL
    AND invitation.revoked_at IS NULL
    AND (invitation.expires_at IS NULL OR invitation.expires_at > pg_catalog.now())
    AND invitation.use_count < invitation.max_uses
  LIMIT 1;
$function$;

REVOKE ALL ON FUNCTION public.get_invitation_preview(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_invitation_preview(TEXT) TO anon, authenticated;

-- Update accept_invitation(TEXT) to promote guest_contacts + unsettled guest_expenses seamlessly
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
  v_guest public.guest_contacts%ROWTYPE;
  v_ge public.guest_expenses%ROWTYPE;
  v_member_count BIGINT;
  v_effective_group_id UUID;
  v_promoted_expense_id UUID;
  v_exp_amount BIGINT;
  v_payer_id UUID;
  v_owner_share BIGINT;
  v_guest_share BIGINT;
  v_promoted_count INT := 0;
  v_claimed_guest_name TEXT := NULL;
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
      IF v_existing_req.status = 'accepted' AND v_token_record.target_guest_id IS NULL THEN
        RETURN pg_catalog.jsonb_build_object('error', 'Already friends');
      END IF;
      IF v_existing_req.status <> 'accepted' THEN
        UPDATE public.friend_requests
        SET status = 'accepted', updated_at = pg_catalog.now()
        WHERE id = v_existing_req.id;
      END IF;
    ELSE
      INSERT INTO public.friend_requests (sender_id, receiver_id, status)
      VALUES (v_token_record.creator_id, v_caller_id, 'accepted');
    END IF;

    -- Promote targeted off-app guest contact + unsettled splits into live confirmed expenses
    IF v_token_record.target_guest_id IS NOT NULL THEN
      SELECT * INTO v_guest
      FROM public.guest_contacts
      WHERE id = v_token_record.target_guest_id
        AND owner_id = v_token_record.creator_id
      FOR UPDATE;

      IF FOUND AND v_guest.claimed_by IS NULL THEN
        v_claimed_guest_name := v_guest.display_name;

        FOR v_ge IN
          SELECT *
          FROM public.guest_expenses
          WHERE guest_id = v_guest.id
            AND owner_id = v_token_record.creator_id
            AND settled_at IS NULL
          ORDER BY expense_date ASC, created_at ASC
          FOR UPDATE
        LOOP
          v_effective_group_id := NULL;
          IF v_ge.group_id IS NOT NULL THEN
            PERFORM pg_catalog.pg_advisory_xact_lock(
              pg_catalog.hashtextextended('group:' || v_ge.group_id::TEXT, 0)
            );
            SELECT * INTO v_group
            FROM public.groups
            WHERE id = v_ge.group_id
              AND archived_at IS NULL
            FOR UPDATE;

            IF FOUND AND EXISTS (
              SELECT 1 FROM public.group_members
              WHERE group_id = v_ge.group_id AND user_id = v_token_record.creator_id AND removed_at IS NULL
            ) THEN
              IF EXISTS (
                SELECT 1 FROM public.group_members
                WHERE group_id = v_ge.group_id AND user_id = v_caller_id AND removed_at IS NULL
              ) THEN
                v_effective_group_id := v_ge.group_id;
              ELSE
                SELECT pg_catalog.count(*)
                INTO v_member_count
                FROM public.group_members
                WHERE group_id = v_ge.group_id AND removed_at IS NULL;

                IF v_member_count < 50 THEN
                  INSERT INTO public.group_members (group_id, user_id, role, invited_by, joined_at, removed_at)
                  VALUES (v_ge.group_id, v_caller_id, 'member', v_token_record.creator_id, pg_catalog.now(), NULL)
                  ON CONFLICT (group_id, user_id) DO UPDATE
                    SET removed_at = NULL,
                        role = 'member',
                        invited_by = v_token_record.creator_id,
                        joined_at = pg_catalog.now();
                  v_effective_group_id := v_ge.group_id;
                END IF;
              END IF;
            END IF;
          END IF;

          IF v_ge.linked_expense_id IS NOT NULL THEN
            -- Mixed multi-person split recovery share between owner and newly joined guest
            IF v_ge.paid_by_owner THEN
              v_exp_amount := v_ge.guest_share_paise;
              v_payer_id := v_token_record.creator_id;
              v_guest_share := v_ge.guest_share_paise;
              v_owner_share := 0;
            ELSE
              v_exp_amount := v_ge.total_paise - v_ge.guest_share_paise;
              v_payer_id := v_caller_id;
              v_guest_share := 0;
              v_owner_share := v_exp_amount;
            END IF;
          ELSE
            v_exp_amount := v_ge.total_paise;
            v_payer_id := CASE WHEN v_ge.paid_by_owner THEN v_token_record.creator_id ELSE v_caller_id END;
            v_guest_share := v_ge.guest_share_paise;
            v_owner_share := v_ge.total_paise - v_ge.guest_share_paise;
          END IF;

          IF v_exp_amount > 0 THEN
            INSERT INTO public.expenses (
              title, amount_paise, currency, split_method, group_id, creator_id,
              expense_date, category, notes, idempotency_key, status
            )
            VALUES (
              v_ge.title,
              v_exp_amount,
              'INR',
              'unequal'::public.split_method,
              v_effective_group_id,
              v_token_record.creator_id,
              v_ge.expense_date,
              v_ge.category,
              v_ge.notes,
              'guest_claim_' || v_ge.id::TEXT,
              'confirmed'::public.expense_status
            )
            ON CONFLICT (idempotency_key) DO NOTHING
            RETURNING id INTO v_promoted_expense_id;

            IF v_promoted_expense_id IS NOT NULL THEN
              INSERT INTO public.expense_payers (expense_id, user_id, amount_paise)
              VALUES (v_promoted_expense_id, v_payer_id, v_exp_amount);

              IF v_guest_share > 0 THEN
                INSERT INTO public.expense_shares (expense_id, user_id, amount_paise)
                VALUES (v_promoted_expense_id, v_caller_id, v_guest_share);
              END IF;

              IF v_owner_share > 0 THEN
                INSERT INTO public.expense_shares (expense_id, user_id, amount_paise)
                VALUES (v_promoted_expense_id, v_token_record.creator_id, v_owner_share);
              END IF;

              INSERT INTO public.expense_approvals (expense_id, user_id, status, responded_at)
              VALUES (v_promoted_expense_id, v_caller_id, 'approved', pg_catalog.now())
              ON CONFLICT (expense_id, user_id) DO NOTHING;

              UPDATE public.guest_expenses
              SET
                settled_at = pg_catalog.now(),
                promoted_expense_id = v_promoted_expense_id
              WHERE id = v_ge.id;

              v_promoted_count := v_promoted_count + 1;
            END IF;
          END IF;
        END LOOP;

        UPDATE public.guest_contacts
        SET
          claimed_by = v_caller_id,
          claimed_at = pg_catalog.now()
        WHERE id = v_guest.id;
      END IF;
    END IF;

    UPDATE public.invitation_tokens
    SET use_count = use_count + 1
    WHERE id = v_token_record.id;

    v_result := pg_catalog.jsonb_build_object(
      'success', true,
      'type', 'friend',
      'friendId', v_token_record.creator_id,
      'claimedGuestName', v_claimed_guest_name,
      'promotedCount', v_promoted_count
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
-- 4. EXTEND DELETE_ACCOUNT TO CLEAR CONTACT HASHES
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
    email_hash = NULL,
    phone_hash = NULL,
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
