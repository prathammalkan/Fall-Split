import { describe, expect, it } from 'vitest';
import rawMigration from '../../supabase/migrations/20261211100000_final_release_hardening.sql?raw';

const migration = rawMigration.replace(/\r\n/g, '\n');

function getFunctionBlock(fnName: string): string {
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `CREATE OR REPLACE FUNCTION public\\.${escaped}[\\s\\S]*?\\$function\\$;`,
    'm'
  );
  const match = migration.match(pattern);
  if (!match) {
    throw new Error(`Could not find function ${fnName} in final release hardening migration`);
  }
  return match[0];
}

describe('20261211100000 final release hardening migration', () => {
  it('backfills legacy proposed and pending settlements to confirmed', () => {
    expect(migration).toContain("SET status = 'confirmed'");
    expect(migration).toContain("WHERE status IN ('proposed', 'pending')");
  });

  it('defines get_user_group_net_balances with active-account and group-membership scoping', () => {
    const fn = getFunctionBlock('get_user_group_net_balances');
    expect(fn).toContain('public.get_group_balances_internal(g.id)');
    expect(fn).toContain('public.is_active_account()');
    expect(fn).toContain('g.archived_at IS NULL');
    expect(fn).toContain('gm.removed_at IS NULL');
    expect(migration).toContain(
      'REVOKE ALL ON FUNCTION public.get_user_group_net_balances() FROM PUBLIC, anon;'
    );
    expect(migration).toContain(
      'GRANT EXECUTE ON FUNCTION public.get_user_group_net_balances() TO authenticated;'
    );
  });

  it('defines get_counterparty_summary sanitizing deleted users only for connected counterparties', () => {
    const fn = getFunctionBlock('get_counterparty_summary');
    expect(fn).toContain("WHEN profile.deleted_at IS NOT NULL THEN '[Deleted User]'");
    expect(fn).toContain('public.can_access_expense(auth.uid(), e.id)');
    expect(migration).toContain(
      'REVOKE ALL ON FUNCTION public.get_counterparty_summary(UUID) FROM PUBLIC, anon;'
    );
    expect(migration).toContain(
      'GRANT EXECUTE ON FUNCTION public.get_counterparty_summary(UUID) TO authenticated;'
    );
  });

  it('prevents respond_to_expense_approval from disputing or downgrading confirmed expenses', () => {
    const fn = getFunctionBlock('respond_to_expense_approval');
    expect(fn).toContain("IF v_expense.status IN ('confirmed', 'active') THEN");
    expect(fn).toContain("'Confirmed expenses cannot be approved or disputed'");
  });

  it('enhances search_discoverable_profiles to strip leading @ and search display names safely', () => {
    const fn = getFunctionBlock('search_discoverable_profiles');
    expect(fn).toContain("'^@+'");
    expect(fn).toContain("p.username ILIKE (v_escaped || '%')");
    expect(fn).toContain("p.display_name ILIKE ('%' || v_escaped || '%')");
    expect(fn).toContain('LIMIT 15');
  });

  it('caps native_push_tokens at 10 per user and trims expense category/notes', () => {
    const pushFn = getFunctionBlock('upsert_native_push_token');
    expect(pushFn).toContain('LIMIT 10');

    const expenseFn = getFunctionBlock('create_expense_with_records');
    expect(expenseFn).toContain(
      "pg_catalog.btrim(COALESCE(NULLIF(p_expense->>'category', 'null'), ''))"
    );
    expect(expenseFn).toContain(
      "pg_catalog.btrim(COALESCE(NULLIF(p_expense->>'notes', 'null'), ''))"
    );
  });
});
