import { describe, expect, it } from 'vitest';
import rawMigration from '../../supabase/migrations/20261204120000_splitwise_parity_features.sql?raw';

const migration = rawMigration.replace(/\r\n/g, '\n');

const EXPECTED_RPCS = [
  'create_recurring_expense',
  'process_due_recurring_expenses',
  'set_recurring_expense_active',
  'delete_recurring_expense',
  'add_expense_comment',
  'delete_expense_comment',
  'create_guest_contact',
  'add_guest_expense',
  'settle_guest_expense',
  'delete_guest_contact',
  'attach_expense_receipt',
  'send_payment_reminder',
  'archive_group',
  'update_expense_with_records',
  'delete_account',
] as const;

function getFunctionBlock(fnName: string): string {
  const marker = `CREATE OR REPLACE FUNCTION public.${fnName}`;
  const start = migration.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const rest = migration.slice(start);
  const end = rest.indexOf('$function$;');
  expect(end).toBeGreaterThan(-1);
  return rest.slice(0, end + '$function$;'.length);
}

describe('Splitwise parity features migration contract (20261204120000)', () => {
  it('wraps the entire migration in an explicit transaction and avoids dynamic SQL execution', () => {
    expect(migration).toMatch(/^\s*(?:--[^\n]*\n\s*)*BEGIN;/);
    expect(migration.trimEnd().endsWith('COMMIT;')).toBe(true);
    expect(migration).not.toMatch(/(?<!GRANT\s)\bEXECUTE\s+(?!ON\b|FUNCTION\b)/i);
  });

  it('hardens every RPC with SECURITY DEFINER, pinned search_path, row_security=off, active-account guard, and authenticated-only execute', () => {
    for (const fnName of EXPECTED_RPCS) {
      const fnBlock = getFunctionBlock(fnName);
      expect(fnBlock).toContain('SECURITY DEFINER');
      expect(fnBlock).toContain('SET search_path = pg_catalog, public, pg_temp');
      expect(fnBlock).toContain('SET row_security = off');
      expect(fnBlock).toContain('NOT public.is_active_account()');
      expect(fnBlock).toContain("USING ERRCODE = '42501'");

      expect(migration).toMatch(
        new RegExp(`REVOKE ALL ON FUNCTION public\\.${fnName}\\([\\s\\S]*?\\) FROM PUBLIC, anon;`)
      );
      expect(migration).toMatch(
        new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fnName}\\([\\s\\S]*?\\) TO authenticated;`)
      );
    }
  });

  it('creates recurring_expenses with RLS, updated_at trigger, and deterministic catch-up processing capped at 12 occurrences', () => {
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS public.recurring_expenses');
    expect(migration).toContain("frequency IN ('weekly', 'biweekly', 'monthly', 'yearly')");
    expect(migration).toContain('CREATE TRIGGER set_updated_at_recurring_expenses');
    expect(migration).toContain('ON public.recurring_expenses');
    expect(migration).toContain('USING (creator_id = (SELECT auth.uid()))');
    expect(migration).toContain(
      'GRANT SELECT ON TABLE public.recurring_expenses TO authenticated;'
    );

    const processFn = getFunctionBlock('process_due_recurring_expenses');
    expect(processFn).toContain('WHERE r.creator_id = v_user_id');
    expect(processFn).toContain('AND r.active = TRUE');
    expect(processFn).toContain('AND r.next_run_date <= CURRENT_DATE');
    expect(processFn).toContain('WHILE v_run_date <= CURRENT_DATE AND v_rule_runs < 12 LOOP');
    expect(processFn).toContain("'recurring:' || v_rule.id::TEXT || ':' || v_run_date::TEXT");
    expect(processFn).toContain('PERFORM public.create_expense_with_records(');
    expect(processFn).toContain("INTERVAL '7 days'");
    expect(processFn).toContain("INTERVAL '14 days'");
    expect(processFn).toContain("INTERVAL '1 month'");
    expect(processFn).toContain("INTERVAL '1 year'");
    expect(processFn).toContain('last_run_at = NOW()');
  });

  it('creates expense_comments with participant RLS, index, notification fanout, and grants expense_history SELECT', () => {
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS public.expense_comments');
    expect(migration).toContain('CREATE INDEX IF NOT EXISTS idx_expense_comments_expense_id');
    expect(migration).toContain(
      'USING (public.can_access_expense((SELECT auth.uid()), expense_id))'
    );
    expect(migration).toContain('GRANT SELECT ON TABLE public.expense_comments TO authenticated;');
    expect(migration).toContain('GRANT SELECT ON TABLE public.expense_history TO authenticated;');

    const addCommentFn = getFunctionBlock('add_expense_comment');
    expect(addCommentFn).toContain('public.can_access_expense(v_user_id, p_expense_id)');
    expect(addCommentFn).toContain('INSERT INTO public.expense_comments');
    expect(addCommentFn).toContain('INSERT INTO public.notifications');
    expect(addCommentFn).toContain('WHERE participants.participant_id <> v_user_id');

    const deleteCommentFn = getFunctionBlock('delete_expense_comment');
    expect(deleteCommentFn).toContain('DELETE FROM public.expense_comments');
    expect(deleteCommentFn).toContain('AND author_id = v_user_id');
  });

  it('creates isolated guest_contacts and guest_expenses with owner-only RLS and active account policies', () => {
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS public.guest_contacts');
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS public.guest_expenses');
    expect(migration).toContain('guest_share_paise > 0 AND guest_share_paise <= total_paise');
    expect(migration).toContain('ON public.guest_contacts');
    expect(migration).toContain('ON public.guest_expenses');
    expect(migration).toContain('USING (owner_id = (SELECT auth.uid()))');
    expect(migration).toContain(
      'GRANT SELECT ON TABLE public.guest_contacts, public.guest_expenses TO authenticated;'
    );

    const addGuestExpFn = getFunctionBlock('add_guest_expense');
    expect(addGuestExpFn).toContain('WHERE gc.id = p_guest_id');
    expect(addGuestExpFn).toContain('AND gc.owner_id = v_user_id');

    const settleGuestFn = getFunctionBlock('settle_guest_expense');
    expect(settleGuestFn).toContain('SET settled_at = COALESCE(settled_at, NOW())');
    expect(settleGuestFn).toContain('AND owner_id = v_user_id');

    const deleteGuestFn = getFunctionBlock('delete_guest_contact');
    expect(deleteGuestFn).toContain('DELETE FROM public.guest_contacts');
    expect(deleteGuestFn).toContain('AND owner_id = v_user_id');
  });

  it('provisions private receipts storage bucket, folder/participant policies, and receipt path traversal guard', () => {
    expect(migration).toContain('INSERT INTO storage.buckets');
    expect(migration).toContain("'receipts'");
    expect(migration).toContain('5242880');
    expect(migration).toContain("ARRAY['image/webp', 'image/jpeg', 'image/png']");
    expect(migration).toContain('ON CONFLICT (id) DO NOTHING');
    expect(migration).toContain('(storage.foldername(name))[1] = (SELECT auth.uid())::text');
    expect(migration).toContain('e.receipt_url = name');
    expect(migration).toContain('public.can_access_expense((SELECT auth.uid()), e.id)');

    const attachFn = getFunctionBlock('attach_expense_receipt');
    expect(attachFn).toContain("pg_catalog.starts_with(v_path, v_user_id::text || '/')");
    expect(attachFn).toContain("pg_catalog.strpos(v_path, '..') > 0");
    expect(attachFn).toContain("pg_catalog.strpos(v_path, '\\') > 0");
    expect(attachFn).toContain('v_expense.creator_id <> v_user_id');
    expect(attachFn).toContain('SET receipt_url = v_path');
  });

  it('enforces 12h payment reminder cooldown, admin-only group archiving, 10-arg expense updates, and delete_account() cleanup', () => {
    const reminderFn = getFunctionBlock('send_payment_reminder');
    expect(reminderFn).toContain("n.type = 'debt_reminder'");
    expect(reminderFn).toContain("n.data->>'sender_id' = v_user_id::text");
    expect(reminderFn).toContain("NOW() - INTERVAL '12 hours'");
    expect(reminderFn).toContain("RAISE EXCEPTION 'Reminder already sent recently'");
    expect(reminderFn).toContain('public.are_friends(v_user_id, p_friend_id)');

    const archiveFn = getFunctionBlock('archive_group');
    expect(archiveFn).toContain('public.is_group_admin(v_user_id, p_group_id)');
    expect(archiveFn).toContain('SET archived_at = CASE WHEN p_archived THEN NOW() ELSE NULL END');

    expect(migration).toContain(
      'DROP FUNCTION IF EXISTS public.update_expense_with_records(\n  UUID, TIMESTAMPTZ, TEXT, BIGINT, DATE, TEXT, TEXT\n);'
    );
    const updateFn = getFunctionBlock('update_expense_with_records');
    expect(updateFn).toContain('p_split_method TEXT DEFAULT NULL');
    expect(updateFn).toContain('p_payers JSONB DEFAULT NULL');
    expect(updateFn).toContain('p_shares JSONB DEFAULT NULL');
    expect(updateFn).toContain(
      'DELETE FROM public.expense_payers WHERE expense_id = p_expense_id;'
    );
    expect(updateFn).toContain(
      'DELETE FROM public.expense_shares WHERE expense_id = p_expense_id;'
    );
    expect(updateFn).toContain(
      'Persisted payer and participant records do not reconcile with the expense total'
    );
    expect(updateFn).toContain("v_new_status := 'pending_approval'::public.expense_status;");

    const deleteAccountFn = getFunctionBlock('delete_account');
    expect(deleteAccountFn).toContain('DELETE FROM public.push_subscriptions');
    expect(deleteAccountFn).toContain('DELETE FROM public.notifications');
    expect(deleteAccountFn).toContain('DELETE FROM public.notification_preferences');
    expect(deleteAccountFn).toContain('DELETE FROM public.recurring_expenses');
    expect(deleteAccountFn).toContain('DELETE FROM public.guest_expenses');
    expect(deleteAccountFn).toContain('DELETE FROM public.guest_contacts');
    expect(deleteAccountFn).toContain('DELETE FROM public.expense_approvals');
    expect(deleteAccountFn).toContain("display_name = '[Deleted User]'");
  });
});
