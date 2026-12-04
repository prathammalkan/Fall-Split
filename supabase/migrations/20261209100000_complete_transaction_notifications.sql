-- Migration: 20261209100000_complete_transaction_notifications.sql
-- Complete Transaction, Income/Outcome, Approval, Settlement, Friend & Group Notifications
-- Ensures every transaction, approval, dispute, settlement event (including cancellation),
-- recurring expense auto-run, friend request / invite acceptance, and group membership change
-- creates an active-user notification respecting notification_preferences, triggering Web Push.

BEGIN;

-- =============================================================================
-- 1. CURRENCY FORMAT & SAFE NOTIFICATION INSERT HELPERS
-- =============================================================================
CREATE OR REPLACE FUNCTION public.format_paise_display(p_currency TEXT, p_paise BIGINT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT COALESCE(NULLIF(pg_catalog.btrim(p_currency), ''), 'INR')
    || ' '
    || (pg_catalog.abs(COALESCE(p_paise, 0)) / 100)::TEXT
    || '.'
    || pg_catalog.lpad((pg_catalog.abs(COALESCE(p_paise, 0)) % 100)::TEXT, 2, '0');
$function$;

REVOKE ALL ON FUNCTION public.format_paise_display(TEXT, BIGINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.format_paise_display(TEXT, BIGINT) TO authenticated, service_role;

-- Internal helper: validates active recipient & checks notification_preferences category
-- before inserting into public.notifications (which triggers dispatch_web_push_on_notification).
CREATE OR REPLACE FUNCTION public.insert_user_notification(
  p_user_id UUID,
  p_type public.notification_type,
  p_title TEXT,
  p_body TEXT,
  p_data JSONB DEFAULT '{}'::JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_prefs public.notification_preferences%ROWTYPE;
  v_has_prefs BOOLEAN := FALSE;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles AS recipient
    WHERE recipient.id = p_user_id
      AND recipient.deleted_at IS NULL
  ) THEN
    RETURN;
  END IF;

  SELECT *
  INTO v_prefs
  FROM public.notification_preferences AS np
  WHERE np.user_id = p_user_id;

  v_has_prefs := FOUND;

  IF v_has_prefs THEN
    IF p_type IN ('expense_added', 'expense_updated', 'expense_deleted')
      AND v_prefs.expense_notifications IS FALSE THEN
      RETURN;
    END IF;

    IF p_type IN ('settlement_proposed', 'settlement_confirmed', 'settlement_rejected')
      AND v_prefs.settlement_notifications IS FALSE THEN
      RETURN;
    END IF;

    IF p_type IN (
      'friend_request',
      'friend_accepted',
      'group_invitation',
      'group_member_added',
      'group_member_removed'
    ) AND v_prefs.friend_notifications IS FALSE THEN
      RETURN;
    END IF;

    IF p_type IN ('debt_reminder', 'balance_summary')
      AND v_prefs.reminder_enabled IS FALSE THEN
      RETURN;
    END IF;
  END IF;

  INSERT INTO public.notifications (user_id, type, title, body, data)
  VALUES (
    p_user_id,
    p_type,
    pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(p_title), ''), 'Fall Split update'), 100),
    pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(p_body), ''), 'Tap to open Fall Split.'), 300),
    COALESCE(p_data, '{}'::JSONB)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.insert_user_notification(UUID, public.notification_type, TEXT, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated;

-- =============================================================================
-- 2. EXPENSE APPROVAL INSERT -> INCOME / OUTCOME EXPENSE_ADDED NOTIFICATION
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
  v_creator_name TEXT;
  v_paid_paise BIGINT := 0;
  v_share_paise BIGINT := 0;
  v_net_paise BIGINT := 0;
  v_direction TEXT;
  v_body TEXT;
BEGIN
  IF NEW.status IS DISTINCT FROM 'pending' THEN
    RETURN NEW;
  END IF;

  SELECT e.title, e.amount_paise, e.currency, e.group_id, e.creator_id
  INTO v_expense_title, v_expense_amount_paise, v_currency, v_group_id, v_creator_id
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
    v_body := v_expense_title || ' • Income +' || public.format_paise_display(v_currency, v_net_paise)
      || ' owed to you (Total ' || public.format_paise_display(v_currency, v_expense_amount_paise)
      || ') — tap to approve';
  ELSIF v_net_paise < 0 THEN
    v_body := v_expense_title || ' • Outcome -' || public.format_paise_display(v_currency, v_net_paise)
      || ' your share (Total ' || public.format_paise_display(v_currency, v_expense_amount_paise)
      || ') — tap to approve';
  ELSE
    v_body := v_expense_title || ' • Total ' || public.format_paise_display(v_currency, v_expense_amount_paise)
      || ' — tap to review';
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

-- =============================================================================
-- 3. EXPENSE APPROVAL RESPONSE -> APPROVE / DISPUTE NOTIFICATIONS
-- =============================================================================
CREATE OR REPLACE FUNCTION public.notify_on_expense_approval_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_expense public.expenses%ROWTYPE;
  v_actor_name TEXT;
  v_all_approved BOOLEAN := FALSE;
  v_recipient_id UUID;
BEGIN
  IF OLD.status IS NOT DISTINCT FROM NEW.status THEN
    RETURN NEW;
  END IF;

  IF NEW.status NOT IN ('approved', 'disputed') THEN
    RETURN NEW;
  END IF;

  SELECT *
  INTO v_expense
  FROM public.expenses AS e
  WHERE e.id = NEW.expense_id
    AND e.status NOT IN ('deleted', 'voided', 'cancelled');

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  SELECT actor.display_name
  INTO v_actor_name
  FROM public.profiles AS actor
  WHERE actor.id = NEW.user_id
    AND actor.deleted_at IS NULL;

  v_actor_name := COALESCE(NULLIF(pg_catalog.btrim(v_actor_name), ''), 'Someone');

  IF NEW.status = 'approved' THEN
    SELECT NOT EXISTS (
      SELECT 1
      FROM public.expense_approvals AS ea
      WHERE ea.expense_id = NEW.expense_id
        AND ea.status <> 'approved'
    ) INTO v_all_approved;

    IF v_expense.creator_id <> NEW.user_id THEN
      PERFORM public.insert_user_notification(
        v_expense.creator_id,
        'expense_updated'::public.notification_type,
        v_actor_name || ' approved "' || v_expense.title || '"',
        CASE
          WHEN v_all_approved THEN
            'All participants approved • ' || public.format_paise_display(v_expense.currency, v_expense.amount_paise) || ' confirmed'
          ELSE
            public.format_paise_display(v_expense.currency, v_expense.amount_paise) || ' • Awaiting remaining approvals'
        END,
        pg_catalog.jsonb_build_object(
          'event', 'expense_approved',
          'expense_id', v_expense.id,
          'group_id', v_expense.group_id,
          'sender_id', NEW.user_id,
          'all_approved', v_all_approved,
          'amount_paise', v_expense.amount_paise
        )
      );
    END IF;
  ELSIF NEW.status = 'disputed' THEN
    FOR v_recipient_id IN
      SELECT DISTINCT participant_id
      FROM (
        SELECT v_expense.creator_id AS participant_id
        UNION
        SELECT ep.user_id AS participant_id
        FROM public.expense_payers AS ep
        WHERE ep.expense_id = v_expense.id
        UNION
        SELECT es.user_id AS participant_id
        FROM public.expense_shares AS es
        WHERE es.expense_id = v_expense.id
      ) AS all_users
      WHERE participant_id <> NEW.user_id
    LOOP
      PERFORM public.insert_user_notification(
        v_recipient_id,
        'expense_updated'::public.notification_type,
        v_actor_name || ' disputed "' || v_expense.title || '"',
        COALESCE(
          NULLIF(pg_catalog.btrim(NEW.dispute_reason), ''),
          public.format_paise_display(v_expense.currency, v_expense.amount_paise) || ' — review dispute and update details'
        ),
        pg_catalog.jsonb_build_object(
          'event', 'expense_disputed',
          'expense_id', v_expense.id,
          'group_id', v_expense.group_id,
          'sender_id', NEW.user_id,
          'dispute_category', NEW.dispute_category,
          'amount_paise', v_expense.amount_paise
        )
      );
    END LOOP;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.notify_on_expense_approval_update() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS notify_on_expense_approval_update ON public.expense_approvals;
CREATE TRIGGER notify_on_expense_approval_update
  AFTER UPDATE OF status ON public.expense_approvals
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_on_expense_approval_update();

-- =============================================================================
-- 4. DEFERRED EXPENSE INSERT TRIGGER -> RECURRING CREATOR & NON-SHARE PAYERS
-- =============================================================================
CREATE OR REPLACE FUNCTION public.notify_on_expense_insert_deferred()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_expense public.expenses%ROWTYPE;
  v_creator_name TEXT;
  v_payer_record RECORD;
  v_paid_paise BIGINT := 0;
  v_share_paise BIGINT := 0;
  v_net_paise BIGINT := 0;
  v_creator_body TEXT;
BEGIN
  SELECT *
  INTO v_expense
  FROM public.expenses AS e
  WHERE e.id = NEW.id;

  IF NOT FOUND OR v_expense.status IN ('deleted', 'voided', 'cancelled') THEN
    RETURN NULL;
  END IF;

  SELECT creator.display_name
  INTO v_creator_name
  FROM public.profiles AS creator
  WHERE creator.id = v_expense.creator_id
    AND creator.deleted_at IS NULL;

  v_creator_name := COALESCE(NULLIF(pg_catalog.btrim(v_creator_name), ''), 'Someone');

  -- Notify third-party payers who are not in expense_shares (therefore had no expense_approvals row)
  FOR v_payer_record IN
    SELECT ep.user_id, pg_catalog.sum(ep.amount_paise) AS paid_paise
    FROM public.expense_payers AS ep
    WHERE ep.expense_id = v_expense.id
      AND ep.user_id <> v_expense.creator_id
      AND NOT EXISTS (
        SELECT 1
        FROM public.expense_approvals AS ea
        WHERE ea.expense_id = v_expense.id
          AND ea.user_id = ep.user_id
      )
    GROUP BY ep.user_id
  LOOP
    PERFORM public.insert_user_notification(
      v_payer_record.user_id,
      'expense_added'::public.notification_type,
      v_creator_name || ' logged an expense you paid',
      v_expense.title || ' • Income +' || public.format_paise_display(v_expense.currency, v_payer_record.paid_paise)
        || ' owed to you',
      pg_catalog.jsonb_build_object(
        'expense_id', v_expense.id,
        'group_id', v_expense.group_id,
        'sender_id', v_expense.creator_id,
        'amount_paise', v_expense.amount_paise,
        'net_paise', v_payer_record.paid_paise,
        'direction', 'income'
      )
    );
  END LOOP;

  -- Notify creator when a recurring expense runs automatically
  IF v_expense.idempotency_key LIKE 'recurring:%' THEN
    SELECT COALESCE(pg_catalog.sum(ep.amount_paise), 0)
    INTO v_paid_paise
    FROM public.expense_payers AS ep
    WHERE ep.expense_id = v_expense.id
      AND ep.user_id = v_expense.creator_id;

    SELECT COALESCE(pg_catalog.sum(es.amount_paise), 0)
    INTO v_share_paise
    FROM public.expense_shares AS es
    WHERE es.expense_id = v_expense.id
      AND es.user_id = v_expense.creator_id;

    v_net_paise := v_paid_paise - v_share_paise;
    v_creator_body := CASE
      WHEN v_net_paise > 0 THEN
        'Recurring auto-logged • Income +' || public.format_paise_display(v_expense.currency, v_net_paise)
          || ' owed to you (Total ' || public.format_paise_display(v_expense.currency, v_expense.amount_paise) || ')'
      WHEN v_net_paise < 0 THEN
        'Recurring auto-logged • Outcome -' || public.format_paise_display(v_expense.currency, v_net_paise)
          || ' your share (Total ' || public.format_paise_display(v_expense.currency, v_expense.amount_paise) || ')'
      ELSE
        'Recurring auto-logged • Outcome -' || public.format_paise_display(v_expense.currency, v_expense.amount_paise)
    END;

    PERFORM public.insert_user_notification(
      v_expense.creator_id,
      'expense_added'::public.notification_type,
      'Recurring expense: ' || v_expense.title,
      v_creator_body,
      pg_catalog.jsonb_build_object(
        'event', 'recurring_expense',
        'expense_id', v_expense.id,
        'group_id', v_expense.group_id,
        'amount_paise', v_expense.amount_paise,
        'net_paise', v_net_paise,
        'direction', CASE WHEN v_net_paise > 0 THEN 'income' ELSE 'outcome' END
      )
    );
  END IF;

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.notify_on_expense_insert_deferred() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS notify_on_expense_insert_deferred ON public.expenses;
CREATE CONSTRAINT TRIGGER notify_on_expense_insert_deferred
  AFTER INSERT ON public.expenses
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_on_expense_insert_deferred();

-- =============================================================================
-- 5. EXPENSE UPDATE / DELETE -> EXPENSE_UPDATED & EXPENSE_DELETED NOTIFICATIONS
-- =============================================================================
CREATE OR REPLACE FUNCTION public.notify_on_expense_delete_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_creator_name TEXT;
  v_participant RECORD;
  v_net_paise BIGINT;
  v_body TEXT;
BEGIN
  IF OLD.status IS NOT DISTINCT FROM 'deleted' THEN
    RETURN NEW;
  END IF;

  SELECT creator.display_name
  INTO v_creator_name
  FROM public.profiles AS creator
  WHERE creator.id = NEW.creator_id
    AND creator.deleted_at IS NULL;

  v_creator_name := COALESCE(NULLIF(pg_catalog.btrim(v_creator_name), ''), 'Someone');

  -- Case A: Expense soft-deleted (must run BEFORE child rows are deleted in delete_expense/bulk_delete)
  IF NEW.status = 'deleted' AND OLD.status <> 'deleted' THEN
    FOR v_participant IN
      SELECT DISTINCT all_users.user_id
      FROM (
        SELECT ep.user_id FROM public.expense_payers AS ep WHERE ep.expense_id = NEW.id
        UNION
        SELECT es.user_id FROM public.expense_shares AS es WHERE es.expense_id = NEW.id
      ) AS all_users
      WHERE all_users.user_id <> NEW.creator_id
    LOOP
      PERFORM public.insert_user_notification(
        v_participant.user_id,
        'expense_deleted'::public.notification_type,
        v_creator_name || ' deleted "' || OLD.title || '"',
        public.format_paise_display(OLD.currency, OLD.amount_paise) || ' expense was removed',
        pg_catalog.jsonb_build_object(
          'expense_id', NEW.id,
          'group_id', NEW.group_id,
          'sender_id', NEW.creator_id,
          'amount_paise', OLD.amount_paise
        )
      );
    END LOOP;
    RETURN NEW;
  END IF;

  -- Case B: Expense edited (skip approval status-only transitions handled by respond_to_expense_approval)
  IF NEW.status NOT IN ('deleted', 'voided', 'cancelled')
    AND OLD.status NOT IN ('deleted', 'voided', 'cancelled')
    AND (
      NEW.title IS DISTINCT FROM OLD.title
      OR NEW.amount_paise IS DISTINCT FROM OLD.amount_paise
      OR NEW.expense_date IS DISTINCT FROM OLD.expense_date
      OR NEW.notes IS DISTINCT FROM OLD.notes
      OR NEW.category IS DISTINCT FROM OLD.category
      OR NEW.split_method IS DISTINCT FROM OLD.split_method
    ) THEN
    FOR v_participant IN
      SELECT
        u.user_id,
        COALESCE((
          SELECT pg_catalog.sum(ep.amount_paise)
          FROM public.expense_payers AS ep
          WHERE ep.expense_id = NEW.id AND ep.user_id = u.user_id
        ), 0) AS paid_paise,
        COALESCE((
          SELECT pg_catalog.sum(es.amount_paise)
          FROM public.expense_shares AS es
          WHERE es.expense_id = NEW.id AND es.user_id = u.user_id
        ), 0) AS share_paise
      FROM (
        SELECT ep.user_id FROM public.expense_payers AS ep WHERE ep.expense_id = NEW.id
        UNION
        SELECT es.user_id FROM public.expense_shares AS es WHERE es.expense_id = NEW.id
      ) AS u
      WHERE u.user_id <> NEW.creator_id
        -- Avoid duplicate notification if notify_on_expense_approval_insert already ran in this tx
        AND NOT EXISTS (
          SELECT 1
          FROM public.notifications AS n
          WHERE n.user_id = u.user_id
            AND n.data->>'expense_id' = NEW.id::TEXT
            AND n.created_at >= pg_catalog.transaction_timestamp()
        )
    LOOP
      v_net_paise := v_participant.paid_paise - v_participant.share_paise;
      v_body := NEW.title || ' • '
        || CASE
             WHEN v_net_paise > 0 THEN
               'Income +' || public.format_paise_display(NEW.currency, v_net_paise) || ' owed to you'
             WHEN v_net_paise < 0 THEN
               'Outcome -' || public.format_paise_display(NEW.currency, v_net_paise) || ' your share'
             ELSE
               'Total ' || public.format_paise_display(NEW.currency, NEW.amount_paise)
           END
        || CASE WHEN NEW.status = 'pending_approval' THEN ' — re-approval requested' ELSE '' END;

      PERFORM public.insert_user_notification(
        v_participant.user_id,
        'expense_updated'::public.notification_type,
        v_creator_name || ' updated "' || NEW.title || '"',
        v_body,
        pg_catalog.jsonb_build_object(
          'event', 'expense_edited',
          'expense_id', NEW.id,
          'group_id', NEW.group_id,
          'sender_id', NEW.creator_id,
          'amount_paise', NEW.amount_paise,
          'net_paise', v_net_paise,
          'direction', CASE
            WHEN v_net_paise > 0 THEN 'income'
            WHEN v_net_paise < 0 THEN 'outcome'
            ELSE 'neutral'
          END
        )
      );
    END LOOP;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.notify_on_expense_delete_update() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS notify_on_expense_delete_update ON public.expenses;
CREATE TRIGGER notify_on_expense_delete_update
  AFTER UPDATE ON public.expenses
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_on_expense_delete_update();

-- =============================================================================
-- 6. SETTLEMENT EVENTS -> PROPOSE / CONFIRM / REJECT / CANCEL WITH INCOME & OUTCOME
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
  v_formatted_amount TEXT;
  v_title TEXT;
  v_body TEXT;
  v_event TEXT;
  v_direction TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('proposed', 'pending') THEN
      RETURN NEW;
    END IF;

    v_target_user_id := NEW.recipient_id;
    v_actor_id := NEW.payer_id;
    v_notification_type := 'settlement_proposed'::public.notification_type;
    v_event := 'settlement_proposed';
    v_direction := 'income';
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
    v_title := pg_catalog.left(v_actor_name || ' sent a settlement', 100);
    v_body := pg_catalog.left('Income +' || v_formatted_amount || ' — tap to confirm or reject', 300);
  ELSIF v_event = 'settlement_confirmed' THEN
    v_title := pg_catalog.left(v_actor_name || ' confirmed your settlement', 100);
    v_body := pg_catalog.left('Outcome -' || v_formatted_amount || ' settled cleanly', 300);
  ELSIF v_event = 'settlement_cancelled' THEN
    v_title := pg_catalog.left(v_actor_name || ' cancelled settlement', 100);
    v_body := pg_catalog.left(v_formatted_amount || ' pending settlement was cancelled', 300);
  ELSE
    v_title := pg_catalog.left(v_actor_name || ' rejected your settlement', 100);
    v_body := pg_catalog.left(v_formatted_amount || ' settlement was rejected', 300);
  END IF;

  INSERT INTO public.notifications (user_id, type, title, body, data)
  VALUES (
    v_target_user_id,
    v_notification_type,
    v_title,
    v_body,
    pg_catalog.jsonb_build_object(
      'event', v_event,
      'sender_id', v_actor_id,
      'friend_id', v_actor_id,
      'group_id', NEW.group_id,
      'settlement_id', NEW.id,
      'amount_paise', NEW.amount_paise,
      'direction', v_direction
    )
  );

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.notify_on_settlement_event() FROM PUBLIC, anon, authenticated;

-- =============================================================================
-- 7. FRIEND REQUEST EVENTS -> INCLUDE INVITE LINK ACCEPTANCE (INSERT 'accepted')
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
    IF NEW.status = 'pending' THEN
      v_target_user_id := NEW.receiver_id;
      v_actor_id := NEW.sender_id;
      v_notification_type := 'friend_request'::public.notification_type;
    ELSIF NEW.status = 'accepted' THEN
      v_target_user_id := NEW.sender_id;
      v_actor_id := NEW.receiver_id;
      v_notification_type := 'friend_accepted'::public.notification_type;
    ELSE
      RETURN NEW;
    END IF;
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

-- =============================================================================
-- 8. GROUP MEMBERSHIP EVENTS -> MEMBER ADDED / JOINED / REMOVED NOTIFICATIONS
-- =============================================================================
CREATE OR REPLACE FUNCTION public.notify_on_group_member_event()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $function$
DECLARE
  v_group_name TEXT;
  v_caller_id UUID := auth.uid();
  v_actor_name TEXT;
  v_member_name TEXT;
BEGIN
  SELECT g.name
  INTO v_group_name
  FROM public.groups AS g
  WHERE g.id = NEW.group_id;

  v_group_name := COALESCE(NULLIF(pg_catalog.btrim(v_group_name), ''), 'a group');

  -- Member added or rejoined
  IF (
    (TG_OP = 'INSERT' AND NEW.removed_at IS NULL)
    OR (TG_OP = 'UPDATE' AND OLD.removed_at IS NOT NULL AND NEW.removed_at IS NULL)
  ) AND NEW.invited_by IS NOT NULL AND NEW.invited_by <> NEW.user_id THEN
    IF v_caller_id = NEW.user_id THEN
      -- User joined via invite link: notify inviter
      SELECT m.display_name
      INTO v_member_name
      FROM public.profiles AS m
      WHERE m.id = NEW.user_id
        AND m.deleted_at IS NULL;
      v_member_name := COALESCE(NULLIF(pg_catalog.btrim(v_member_name), ''), 'Someone');

      PERFORM public.insert_user_notification(
        NEW.invited_by,
        'group_member_added'::public.notification_type,
        v_member_name || ' joined "' || v_group_name || '"',
        'Joined your group via invite link.',
        pg_catalog.jsonb_build_object(
          'group_id', NEW.group_id,
          'sender_id', NEW.user_id
        )
      );
    ELSE
      -- Admin added friend directly: notify added user
      SELECT a.display_name
      INTO v_actor_name
      FROM public.profiles AS a
      WHERE a.id = NEW.invited_by
        AND a.deleted_at IS NULL;
      v_actor_name := COALESCE(NULLIF(pg_catalog.btrim(v_actor_name), ''), 'Someone');

      PERFORM public.insert_user_notification(
        NEW.user_id,
        'group_member_added'::public.notification_type,
        v_actor_name || ' added you to "' || v_group_name || '"',
        'Tap to view group expenses and balances.',
        pg_catalog.jsonb_build_object(
          'group_id', NEW.group_id,
          'sender_id', NEW.invited_by
        )
      );
    END IF;
    RETURN NEW;
  END IF;

  -- Member removed by an admin (skip self-leave and account deletion)
  IF TG_OP = 'UPDATE'
    AND OLD.removed_at IS NULL
    AND NEW.removed_at IS NOT NULL
    AND v_caller_id IS NOT NULL
    AND v_caller_id <> NEW.user_id THEN
    SELECT a.display_name
    INTO v_actor_name
    FROM public.profiles AS a
    WHERE a.id = v_caller_id
      AND a.deleted_at IS NULL;
    v_actor_name := COALESCE(NULLIF(pg_catalog.btrim(v_actor_name), ''), 'Group admin');

    PERFORM public.insert_user_notification(
      NEW.user_id,
      'group_member_removed'::public.notification_type,
      'Removed from "' || v_group_name || '"',
      v_actor_name || ' removed you from the group.',
      pg_catalog.jsonb_build_object(
        'group_id', NEW.group_id,
        'sender_id', v_caller_id
      )
    );
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.notify_on_group_member_event() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS notify_on_group_member_event ON public.group_members;
CREATE TRIGGER notify_on_group_member_event
  AFTER INSERT OR UPDATE ON public.group_members
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_on_group_member_event();

COMMIT;
