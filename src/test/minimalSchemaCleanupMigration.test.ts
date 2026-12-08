import { describe, expect, it } from 'vitest';
import rawMigration from '../../supabase/migrations/20261214000000_minimal_core_schema_cleanup.sql?raw';

const sql = rawMigration.replace(/\r\n/g, '\n');

describe('20261214000000_minimal_core_schema_cleanup.sql', () => {
  it('wraps schema cleanup atomically and reloads PostgREST schema cache', () => {
    expect(sql).toMatch(/^BEGIN;/m);
    expect(sql).toMatch(/^NOTIFY pgrst, 'reload schema';$/m);
    expect(sql).toMatch(/^COMMIT;$/m);
  });

  it('drops unused non-core tables and columns cleanly', () => {
    for (const table of [
      'guest_expenses',
      'guest_contacts',
      'recurring_expenses',
      'expense_comments',
      'expense_item_allocations',
      'expense_item_participants',
      'expense_items',
      'expense_history',
    ]) {
      expect(sql).toContain(`DROP TABLE IF EXISTS public.${table} CASCADE;`);
    }

    expect(sql).toContain('DROP COLUMN IF EXISTS email_hash');
    expect(sql).toContain('DROP COLUMN IF EXISTS phone_hash');
    expect(sql).toContain('DROP COLUMN IF EXISTS target_guest_id');
    expect(sql).toContain('DROP COLUMN IF EXISTS receipt_url');
  });

  it('drops legacy contact hash sync trigger and non-core RPC functions', () => {
    expect(sql).toContain('DROP TRIGGER IF EXISTS on_auth_user_contact_sync ON auth.users;');
    for (const fn of [
      'match_contacts_by_hash',
      'set_my_phone_contact',
      'create_guest_contact',
      'add_guest_expense',
      'create_recurring_expense',
      'process_due_recurring_expenses',
      'add_expense_comment',
      'attach_expense_receipt',
      'create_itemized_expense_with_records',
      'bulk_delete_my_expenses',
    ]) {
      expect(sql).toContain(`DROP FUNCTION IF EXISTS public.${fn}`);
    }
  });

  it('updates surviving triggers and RPCs without dangling bloat references and enforces SECURITY DEFINER + search_path', () => {
    const fnBodiesStart = sql.indexOf('CREATE OR REPLACE FUNCTION public.handle_new_user()');
    const dropSectionStart = sql.indexOf('-- 5. DROP CUT FEATURE RPCS');
    expect(fnBodiesStart).toBeGreaterThan(-1);
    expect(dropSectionStart).toBeGreaterThan(fnBodiesStart);

    const updatedFunctionsBlock = sql.slice(fnBodiesStart, dropSectionStart);
    expect(updatedFunctionsBlock).not.toMatch(
      /expense_history|expense_items|guest_contacts|guest_expenses|recurring_expenses|target_guest_id|email_hash|phone_hash|receipt_url/
    );

    const securityDefiners = updatedFunctionsBlock.match(/SECURITY DEFINER/g) ?? [];
    const searchPaths = updatedFunctionsBlock.match(/SET search_path = pg_catalog/g) ?? [];
    expect(securityDefiners.length).toBeGreaterThanOrEqual(10);
    expect(searchPaths.length).toBe(securityDefiners.length);
    expect(updatedFunctionsBlock).toContain('CREATE OR REPLACE FUNCTION public.delete_group(');
    expect(updatedFunctionsBlock).toContain(
      'CREATE OR REPLACE FUNCTION public.respond_to_expense_approval('
    );
  });
});
