-- Migration: 20261205120000_web_push_triggers.sql
-- Web Push & In-App Notification Triggers:
--   1. Enable pg_net extension for asynchronous HTTP webhook dispatch.
--   2. Trigger notifications on expense approval requests, settlement lifecycle events,
--      and friend request lifecycle events (active recipients only).
--   3. Dispatch Web Push webhook via pg_net on notification insert using Vault secrets,
--      isolated in an exception handler so transient HTTP/network issues never abort DB writes.

BEGIN;

-- =============================================================================
-- 1. ENABLE PG_NET EXTENSION
-- =============================================================================
CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;

-- =============================================================================
-- 2. EXPENSE APPROVAL INSERT -> EXPENSE_ADDED NOTIFICATION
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
    AND e.status <> 'deleted';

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

DROP TRIGGER IF EXISTS notify_on_expense_approval_insert ON public.expense_approvals;
CREATE TRIGGER notify_on_expense_approval_insert
  AFTER INSERT ON public.expense_approvals
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_on_expense_approval_insert();

-- =============================================================================
-- 3. SETTLEMENT INSERT / STATUS UPDATE -> SETTLEMENT NOTIFICATIONS
-- =============================================================================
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

DROP TRIGGER IF EXISTS notify_on_settlement_event ON public.settlements;
CREATE TRIGGER notify_on_settlement_event
  AFTER INSERT OR UPDATE OF status ON public.settlements
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_on_settlement_event();

-- =============================================================================
-- 4. FRIEND REQUEST INSERT / STATUS UPDATE -> FRIEND NOTIFICATIONS
-- =============================================================================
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
    IF OLD.status IS DISTINCT FROM 'pending'
      OR NEW.status IS DISTINCT FROM 'accepted' THEN
      RETURN NEW;
    END IF;

    v_target_user_id := NEW.sender_id;
    v_actor_id := NEW.receiver_id;
    v_notification_type := 'friend_accepted'::public.notification_type;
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

DROP TRIGGER IF EXISTS notify_on_friend_request_event ON public.friend_requests;
CREATE TRIGGER notify_on_friend_request_event
  AFTER INSERT OR UPDATE OF status ON public.friend_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_on_friend_request_event();

-- =============================================================================
-- 5. NOTIFICATION INSERT -> ASYNC WEB PUSH DISPATCH VIA VAULT + PG_NET
-- =============================================================================
CREATE OR REPLACE FUNCTION public.dispatch_web_push_on_notification()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_url TEXT;
  v_secret TEXT;
BEGIN
  BEGIN
    SELECT ds.decrypted_secret
    INTO v_url
    FROM vault.decrypted_secrets AS ds
    WHERE ds.name = 'push_webhook_url'
    LIMIT 1;

    SELECT ds.decrypted_secret
    INTO v_secret
    FROM vault.decrypted_secrets AS ds
    WHERE ds.name = 'push_webhook_secret'
    LIMIT 1;
  EXCEPTION
    WHEN OTHERS THEN
      RETURN NEW;
  END;

  v_url := NULLIF(pg_catalog.btrim(v_url), '');
  v_secret := NULLIF(pg_catalog.btrim(v_secret), '');

  IF v_url IS NULL OR v_secret IS NULL THEN
    RETURN NEW;
  END IF;

  BEGIN
    PERFORM net.http_post(
      url := v_url,
      body := pg_catalog.jsonb_build_object('notificationId', NEW.id),
      headers := pg_catalog.jsonb_build_object(
        'Content-Type', 'application/json',
        'X-Push-Webhook-Secret', v_secret
      ),
      timeout_milliseconds := 5000
    );
  EXCEPTION
    WHEN OTHERS THEN
      RETURN NEW;
  END;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.dispatch_web_push_on_notification() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS dispatch_web_push_on_notification ON public.notifications;
CREATE TRIGGER dispatch_web_push_on_notification
  AFTER INSERT ON public.notifications
  FOR EACH ROW
  EXECUTE FUNCTION public.dispatch_web_push_on_notification();

COMMIT;
