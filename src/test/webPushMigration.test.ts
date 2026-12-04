import { describe, expect, it } from 'vitest';
import rawMigration from '../../supabase/migrations/20261205120000_web_push_triggers.sql?raw';

const migration = rawMigration.replace(/\r\n/g, '\n');

const EXPECTED_TRIGGER_FUNCTIONS = [
  'notify_on_expense_approval_insert',
  'notify_on_settlement_event',
  'notify_on_friend_request_event',
  'dispatch_web_push_on_notification',
] as const;

function getFunctionBlock(fnName: string): string {
  const marker = `CREATE OR REPLACE FUNCTION public.${fnName}()`;
  const start = migration.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const rest = migration.slice(start);
  const end = rest.indexOf('$function$;');
  expect(end).toBeGreaterThan(-1);
  return rest.slice(0, end + '$function$;'.length);
}

describe('Web Push triggers migration contract (20261205120000)', () => {
  it('wraps the entire migration in an explicit transaction and avoids dynamic SQL execution', () => {
    expect(migration).toMatch(/^\s*(?:--[^\n]*\n\s*)*BEGIN;/);
    expect(migration.trimEnd().endsWith('COMMIT;')).toBe(true);
    expect(migration).not.toMatch(/(?<!GRANT\s)\bEXECUTE\s+(?!ON\b|FUNCTION\b)/i);
  });

  it('enables pg_net in the extensions schema', () => {
    expect(migration).toContain('CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;');
  });

  it('hardens all trigger functions with SECURITY DEFINER, pinned search_path, row_security=off, and REVOKE ALL', () => {
    for (const fnName of EXPECTED_TRIGGER_FUNCTIONS) {
      const fnBlock = getFunctionBlock(fnName);
      expect(fnBlock).toContain('RETURNS TRIGGER');
      expect(fnBlock).toContain('LANGUAGE plpgsql');
      expect(fnBlock).toContain('SECURITY DEFINER');
      expect(fnBlock).toContain('SET search_path = pg_catalog, public, pg_temp');
      expect(fnBlock).toContain('SET row_security = off');

      expect(migration).toContain(
        `REVOKE ALL ON FUNCTION public.${fnName}() FROM PUBLIC, anon, authenticated;`
      );
      expect(migration).not.toMatch(
        new RegExp(`GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+public\\.${fnName}\\b`, 'i')
      );
    }
  });

  it('drops existing triggers before creating replacement triggers on target tables', () => {
    expect(migration).toMatch(
      /DROP TRIGGER IF EXISTS notify_on_expense_approval_insert ON public\.expense_approvals;\s*CREATE TRIGGER notify_on_expense_approval_insert\s+AFTER INSERT ON public\.expense_approvals\s+FOR EACH ROW\s+EXECUTE FUNCTION public\.notify_on_expense_approval_insert\(\);/
    );
    expect(migration).toMatch(
      /DROP TRIGGER IF EXISTS notify_on_settlement_event ON public\.settlements;\s*CREATE TRIGGER notify_on_settlement_event\s+AFTER INSERT OR UPDATE OF status ON public\.settlements\s+FOR EACH ROW\s+EXECUTE FUNCTION public\.notify_on_settlement_event\(\);/
    );
    expect(migration).toMatch(
      /DROP TRIGGER IF EXISTS notify_on_friend_request_event ON public\.friend_requests;\s*CREATE TRIGGER notify_on_friend_request_event\s+AFTER INSERT OR UPDATE OF status ON public\.friend_requests\s+FOR EACH ROW\s+EXECUTE FUNCTION public\.notify_on_friend_request_event\(\);/
    );
    expect(migration).toMatch(
      /DROP TRIGGER IF EXISTS dispatch_web_push_on_notification ON public\.notifications;\s*CREATE TRIGGER dispatch_web_push_on_notification\s+AFTER INSERT ON public\.notifications\s+FOR EACH ROW\s+EXECUTE FUNCTION public\.dispatch_web_push_on_notification\(\);/
    );
  });

  it('creates expense_added notifications on pending expense_approvals insert for active recipients', () => {
    const fn = getFunctionBlock('notify_on_expense_approval_insert');
    expect(fn).toContain("IF NEW.status IS DISTINCT FROM 'pending' THEN");
    expect(fn).toContain('SELECT e.title, e.amount_paise, e.creator_id');
    expect(fn).toContain('FROM public.expenses AS e');
    expect(fn).toContain('WHERE recipient.id = NEW.user_id');
    expect(fn).toContain('AND recipient.deleted_at IS NULL');
    expect(fn).toContain("'expense_added'::public.notification_type");
    expect(fn).toContain("v_creator_name || ' added an expense'");
    expect(fn).toContain("'expense_id', NEW.expense_id");
    expect(fn).toContain("'sender_id', v_creator_id");
  });

  it('creates settlement_proposed, settlement_confirmed, and settlement_rejected notifications for active recipients', () => {
    const fn = getFunctionBlock('notify_on_settlement_event');
    expect(fn).toContain("IF NEW.status NOT IN ('proposed', 'pending') THEN");
    expect(fn).toContain('v_target_user_id := NEW.recipient_id;');
    expect(fn).toContain('v_actor_id := NEW.payer_id;');
    expect(fn).toContain("'settlement_proposed'::public.notification_type");
    expect(fn).toContain('IF OLD.status IS NOT DISTINCT FROM NEW.status');
    expect(fn).toContain("NEW.status NOT IN ('confirmed', 'rejected')");
    expect(fn).toContain('v_target_user_id := NEW.payer_id;');
    expect(fn).toContain('v_actor_id := NEW.recipient_id;');
    expect(fn).toContain("'settlement_confirmed'::public.notification_type");
    expect(fn).toContain("'settlement_rejected'::public.notification_type");
    expect(fn).toContain('WHERE recipient.id = v_target_user_id');
    expect(fn).toContain('AND recipient.deleted_at IS NULL');
    expect(fn).toContain("'sender_id', v_actor_id");
    expect(fn).toContain("'friend_id', v_actor_id");
    expect(fn).toContain("'settlement_id', NEW.id");
  });

  it('creates friend_request and friend_accepted notifications for active recipients', () => {
    const fn = getFunctionBlock('notify_on_friend_request_event');
    expect(fn).toContain("IF NEW.status IS DISTINCT FROM 'pending' THEN");
    expect(fn).toContain('v_target_user_id := NEW.receiver_id;');
    expect(fn).toContain('v_actor_id := NEW.sender_id;');
    expect(fn).toContain("'friend_request'::public.notification_type");
    expect(fn).toContain("IF OLD.status IS DISTINCT FROM 'pending'");
    expect(fn).toContain("OR NEW.status IS DISTINCT FROM 'accepted' THEN");
    expect(fn).toContain('v_target_user_id := NEW.sender_id;');
    expect(fn).toContain('v_actor_id := NEW.receiver_id;');
    expect(fn).toContain("'friend_accepted'::public.notification_type");
    expect(fn).toContain('WHERE recipient.id = v_target_user_id');
    expect(fn).toContain('AND recipient.deleted_at IS NULL');
    expect(fn).toContain("'friend_id', v_actor_id");
    expect(fn).toContain("'sender_id', v_actor_id");
  });

  it('dispatches web push via Vault secrets and pg_net wrapped in an exception-safe block without hardcoded secrets', () => {
    const fn = getFunctionBlock('dispatch_web_push_on_notification');
    expect(fn).toContain('FROM vault.decrypted_secrets');
    expect(fn).toContain("WHERE ds.name = 'push_webhook_url'");
    expect(fn).toContain("WHERE ds.name = 'push_webhook_secret'");
    expect(fn).toContain('IF v_url IS NULL OR v_secret IS NULL THEN');
    expect(fn).toContain('PERFORM net.http_post(');
    expect(fn).toContain('url := v_url');
    expect(fn).toContain("body := pg_catalog.jsonb_build_object('notificationId', NEW.id)");
    expect(fn).toContain("'Content-Type', 'application/json'");
    expect(fn).toContain("'X-Push-Webhook-Secret', v_secret");
    expect(fn).toContain('timeout_milliseconds := 5000');
    expect(fn).toMatch(
      /BEGIN\s+PERFORM net\.http_post\([\s\S]*?\);\s+EXCEPTION\s+WHEN OTHERS THEN\s+RETURN NEW;\s+END;/
    );
    expect(migration).not.toMatch(/https?:\/\//i);
  });
});
