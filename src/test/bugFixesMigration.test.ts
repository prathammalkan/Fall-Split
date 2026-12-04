import { describe, expect, it } from 'vitest';
import bugFixesMigration from '../../supabase/migrations/20261206120000_bug_fixes_and_grants.sql?raw';
import notifPrefsGrantMigration from '../../supabase/migrations/20261207120000_notification_prefs_upsert_grant.sql?raw';
import sendWebPushEdgeFn from '../../supabase/functions/send-web-push/index.ts?raw';
import deleteAccountEdgeFn from '../../supabase/functions/delete-account/index.ts?raw';

describe('Bug fixes & grants migration contract (20261206120000)', () => {
  it('restores column-scoped grants on notification_preferences and SELECT/DELETE on push_subscriptions', () => {
    expect(bugFixesMigration).toContain(
      'GRANT SELECT ON TABLE public.notification_preferences TO authenticated;'
    );
    expect(bugFixesMigration).toContain(
      'ON TABLE public.notification_preferences TO authenticated;'
    );
    expect(bugFixesMigration).toContain(
      'GRANT SELECT, DELETE ON TABLE public.push_subscriptions TO authenticated;'
    );
    expect(notifPrefsGrantMigration).toContain(
      'GRANT UPDATE (user_id) ON TABLE public.notification_preferences TO authenticated;'
    );
    expect(bugFixesMigration).not.toMatch(/GRANT\s+ALL/i);
  });

  it('defines SECURITY DEFINER upsert_push_subscription and delete_push_subscription RPCs', () => {
    expect(bugFixesMigration).toContain(
      'CREATE OR REPLACE FUNCTION public.upsert_push_subscription('
    );
    expect(bugFixesMigration).toContain(
      'CREATE OR REPLACE FUNCTION public.delete_push_subscription(p_endpoint TEXT)'
    );
    expect(bugFixesMigration).toContain('ON CONFLICT (endpoint) DO UPDATE');
    expect(bugFixesMigration).not.toMatch(
      /SET[\s\S]*?updated_at\s*=[\s\S]*?RETURNING id INTO v_sub_id/
    );
  });

  it('isolates per-rule errors inside process_due_recurring_expenses so one failure pauses only that rule', () => {
    expect(bugFixesMigration).toContain(
      "WHEN SQLSTATE '42501' OR SQLSTATE '23514' OR SQLSTATE '22023' THEN"
    );
    expect(bugFixesMigration).toContain('UPDATE public.recurring_expenses');
    expect(bugFixesMigration).toContain('SET active = FALSE');
  });

  it('extends delete_account() to delete idempotency_records and clear receipt_url', () => {
    expect(bugFixesMigration).toContain('DELETE FROM public.idempotency_records');
    expect(bugFixesMigration).toContain('SET receipt_url = NULL');
    expect(bugFixesMigration).toContain("NOTIFY pgrst, 'reload schema';");
  });

  it('keeps explicit allowlisted origins in both delete-account and send-web-push Edge Functions', () => {
    for (const fnSrc of [deleteAccountEdgeFn, sendWebPushEdgeFn]) {
      expect(fnSrc).not.toContain("'Access-Control-Allow-Origin': '*'");
      expect(fnSrc).toContain('DEFAULT_ALLOWED_ORIGINS');
      expect(fnSrc).toContain("Deno.env.get('ALLOWED_ORIGINS')");
    }
    expect(deleteAccountEdgeFn).toContain(".from('receipts')");
    expect(deleteAccountEdgeFn).toContain('.remove(paths)');
  });
});
