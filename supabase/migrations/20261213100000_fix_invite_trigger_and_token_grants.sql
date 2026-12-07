BEGIN;

-- Fix enforce_invitation_token_integrity() introduced in 20261212100000:
-- 014_active_account_enforcement.sql defines zero-arg public.is_active_account(),
-- so calling public.is_active_account(NEW.creator_id) fails at runtime with
-- SQLSTATE 42883 (function public.is_active_account(uuid) does not exist) on
-- every INSERT/UPDATE into public.invitation_tokens, breaking invite links and QR.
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
      NEW.target_guest_id, NEW.max_uses, NEW.expires_at, NEW.created_at
    ) IS DISTINCT FROM ROW(
      OLD.id, OLD.token, OLD.type, OLD.creator_id, OLD.target_id,
      OLD.target_guest_id, OLD.max_uses, OLD.expires_at, OLD.created_at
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

NOTIFY pgrst, 'reload schema';

COMMIT;
