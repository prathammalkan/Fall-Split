import { describe, expect, it } from 'vitest';
import hardeningMigration from '../../supabase/migrations/20261202120000_hardening_and_fixes.sql?raw';
import deleteAccountEdgeFn from '../../supabase/functions/delete-account/index.ts?raw';

describe('Hardening and fixes migration contract (20261202120000)', () => {
  it('restores STABLE volatility on expense_pair_allocations and adds updated_at trigger on expense_approvals', () => {
    expect(hardeningMigration).toMatch(
      /CREATE OR REPLACE FUNCTION public\.expense_pair_allocations[\s\S]*?LANGUAGE plpgsql\s+STABLE/
    );
    expect(hardeningMigration).toContain('CREATE TRIGGER set_updated_at_expense_approvals');
    expect(hardeningMigration).toContain('BEFORE UPDATE ON public.expense_approvals');
  });

  it('fixes shareWeight camelCase parsing, participant authorization, and idempotency guards in create_expense_with_records', () => {
    expect(hardeningMigration).toContain('expected."shareWeight"');
    expect(hardeningMigration).toContain('"shareWeight" NUMERIC');
    expect(hardeningMigration).not.toContain('expected.share_weight');
    expect(hardeningMigration).toContain('public.are_friends(v_user_id, p.user_id)');
    expect(hardeningMigration).toContain('prof.deleted_at IS NOT NULL');
    expect(hardeningMigration).toContain(
      "ELSIF v_expense.status IN ('deleted', 'voided', 'cancelled') THEN"
    );
    expect(hardeningMigration).toContain('Existing payer records conflict with the retry payload');
    expect(hardeningMigration).toContain(
      'Existing participant-share records conflict with the retry payload'
    );
    expect(hardeningMigration).toContain(
      'Persisted payer and participant records do not reconcile with the expense total'
    );
  });

  it('blocks update_expense_with_records, delete_expense, and bulk_delete_my_expenses on pending or subsequent confirmed settlements', () => {
    expect(hardeningMigration).toContain(
      'Cannot edit expense while a related settlement is pending or confirmed'
    );
    expect(hardeningMigration).toContain(
      'Cannot delete expense while a related settlement is pending or confirmed'
    );
    const confirmedLockMatches = hardeningMigration.match(
      /s\.status = 'confirmed'\s+AND v_expense\.status IN \('active', 'confirmed'\)/g
    );
    expect(confirmedLockMatches?.length).toBe(3);
  });

  it('drops stray settlements policies and updates expenses_creator_update for confirmed status', () => {
    expect(hardeningMigration).toContain(
      'DROP POLICY IF EXISTS "settlements_payer_insert" ON public.settlements;'
    );
    expect(hardeningMigration).toContain(
      'DROP POLICY IF EXISTS "settlements_parties_update" ON public.settlements;'
    );
    expect(hardeningMigration).toContain("AND status IN ('active', 'confirmed')");
  });

  it('extends delete_account() to purge push_subscriptions, notifications, notification_preferences, and pending expense_approvals', () => {
    expect(hardeningMigration).toContain('DELETE FROM public.push_subscriptions');
    expect(hardeningMigration).toContain('DELETE FROM public.notifications');
    expect(hardeningMigration).toContain('DELETE FROM public.notification_preferences');
    expect(hardeningMigration).toContain('DELETE FROM public.expense_approvals');
  });

  it('enforces explicit fail-closed origin allowlist CORS in delete-account Edge Function', () => {
    expect(deleteAccountEdgeFn).not.toContain("'Access-Control-Allow-Origin': '*'");
    expect(deleteAccountEdgeFn).toContain("const configured = Deno.env.get('ALLOWED_ORIGINS')");
    expect(deleteAccountEdgeFn).toContain('DEFAULT_ALLOWED_ORIGINS');
    expect(deleteAccountEdgeFn).toContain('if (!origin || !allowed.has(origin))');
  });
});
