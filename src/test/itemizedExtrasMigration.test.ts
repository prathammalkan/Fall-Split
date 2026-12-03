import { describe, expect, it } from 'vitest';
import migration from '../../supabase/migrations/20261203120000_itemized_extras_and_edit_status.sql?raw';

describe('itemized extras & edit status migration source contract', () => {
  it('allows negative unit_price/total strictly for discount items', () => {
    expect(migration).toMatch(
      /item_type IN \('item', 'discount', 'tax', 'tip', 'service_charge'\)/
    );
    expect(migration).toMatch(/norm\.normalized_type = 'discount'/);
    expect(migration).toMatch(/norm\.normalized_type <> 'discount'/);
  });

  it('pins search_path and restricts RPC execution to authenticated users', () => {
    expect(migration).toMatch(/SET search_path = pg_catalog, public, pg_temp/);
    expect(migration).toMatch(
      /REVOKE ALL ON FUNCTION public\.create_itemized_expense_with_records\([\s\S]*?\) FROM PUBLIC, anon;/
    );
    expect(migration).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.create_itemized_expense_with_records\([\s\S]*?\) TO authenticated;/
    );
    expect(migration).toMatch(
      /REVOKE ALL ON FUNCTION public\.update_expense_with_records\([\s\S]*?\) FROM PUBLIC, anon;/
    );
    expect(migration).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.update_expense_with_records\([\s\S]*?\) TO authenticated;/
    );
  });

  it('allows creator edits across active/confirmed/pending_approval/disputed statuses', () => {
    expect(migration).toMatch(
      /v_expense\.status NOT IN \('active', 'confirmed', 'pending_approval', 'disputed'\)/
    );
  });
});
