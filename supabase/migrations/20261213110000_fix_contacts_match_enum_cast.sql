BEGIN;

-- Fix enum casting bug in match_contacts_by_hash() and get_suggested_friends():
-- friend_requests.status is public.friendship_status (which does not include 'none'),
-- so COALESCE(fr.status, 'none') fails with SQLSTATE 22P02 when evaluating rows.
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
    AND COALESCE(fr.status::TEXT, 'none') <> 'blocked'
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
    AND COALESCE(fr.status::TEXT, 'none') NOT IN ('accepted', 'blocked')
  GROUP BY p.id, p.username, p.display_name, p.avatar_url, fr.status, fr.sender_id, fr.receiver_id
  ORDER BY shared_groups_count DESC, p.display_name ASC
  LIMIT 20;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_suggested_friends() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_suggested_friends() TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
