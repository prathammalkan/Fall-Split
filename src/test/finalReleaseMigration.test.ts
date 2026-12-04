// @ts-expect-error Vitest runs under Node.js where node:fs is available
import { readFileSync } from 'node:fs';
// @ts-expect-error Vitest runs under Node.js where node:path is available
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import rawMigration from '../../supabase/migrations/20261208120000_final_release_readiness.sql?raw';
import sendWebPushEdgeFn from '../../supabase/functions/send-web-push/index.ts?raw';
import deleteAccountEdgeFn from '../../supabase/functions/delete-account/index.ts?raw';
import webPushCrypto from '../../supabase/functions/send-web-push/crypto.ts?raw';
import databaseTypes from '../types/database.types.ts?raw';

// @ts-expect-error Vitest provides Node's global process
const envExample = readFileSync(resolve(process.cwd(), '.env.example'), 'utf8');

const migration = rawMigration.replace(/\r\n/g, '\n');

function getFunctionBlock(fnName: string): string {
  const marker = `CREATE OR REPLACE FUNCTION public.${fnName}`;
  const start = migration.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const rest = migration.slice(start);
  const end = rest.indexOf('$function$;');
  expect(end).toBeGreaterThan(-1);
  return rest.slice(0, end + '$function$;'.length);
}

const AUTHENTICATED_RPCS = [
  'upsert_push_subscription',
  'get_group_member_balances',
  'propose_settlement',
  'respond_to_settlement',
  'update_group_details',
  'add_friend_to_group',
  'set_group_member_role',
  'remove_group_member',
  'delete_group',
  'leave_group',
  'accept_invitation',
  'create_expense_with_records',
  'update_expense_with_records',
  'send_friend_request',
  'unfriend',
  'create_recurring_expense',
  'update_recurring_expense',
  'detach_expense_receipt',
  'search_discoverable_profiles',
  'send_payment_reminder',
  'add_expense_comment',
] as const;

const INTERNAL_FUNCTIONS = [
  'compute_expense_pair_allocations',
  'expense_pair_allocations',
  'notify_on_expense_approval_insert',
  'notify_on_settlement_event',
  'notify_on_friend_request_event',
] as const;

describe('Final release readiness migration & Edge Function contracts (20261208120000)', () => {
  it('wraps the migration in an explicit transaction with schema reload and avoids dynamic EXECUTE', () => {
    expect(migration).toMatch(/^\s*(?:--[^\n]*\n\s*)*BEGIN;/);
    expect(migration.trimEnd().endsWith('COMMIT;')).toBe(true);
    expect(migration).toContain("NOTIFY pgrst, 'reload schema';");
    expect(migration).not.toMatch(/(?<!GRANT\s)\bEXECUTE\s+(?!ON\b|FUNCTION\b)/i);
  });

  it('hardens all authenticated RPCs and internal functions with SECURITY DEFINER, pinned search_path, row_security=off, and explicit grants', () => {
    for (const fnName of AUTHENTICATED_RPCS) {
      const fnBlock = getFunctionBlock(fnName);
      expect(fnBlock).toContain('SECURITY DEFINER');
      expect(fnBlock).toContain('SET search_path = pg_catalog, public');
      expect(fnBlock).toContain('SET row_security = off');
      expect(fnBlock).toContain('public.is_active_account()');
      expect(fnBlock).toContain("ERRCODE = '42501'");
      expect(migration).toMatch(
        new RegExp(`REVOKE ALL ON FUNCTION public\\.${fnName}\\([\\s\\S]*?\\) FROM PUBLIC, anon;`)
      );
      expect(migration).toMatch(
        new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fnName}\\([\\s\\S]*?\\) TO authenticated;`)
      );
    }

    for (const fnName of INTERNAL_FUNCTIONS) {
      const fnBlock = getFunctionBlock(fnName);
      expect(fnBlock).toContain('SECURITY DEFINER');
      expect(fnBlock).toContain('SET search_path = pg_catalog, public, pg_temp');
      expect(fnBlock).toContain('SET row_security = off');
      expect(migration).toMatch(
        new RegExp(
          `REVOKE ALL ON FUNCTION public\\.${fnName}\\([\\s\\S]*?\\) FROM PUBLIC, anon, authenticated;`
        )
      );
    }
  });

  it('hardens upsert_push_subscription against SSRF hosts/ports/userinfo and caps subscriptions to 10 per user', () => {
    const fn = getFunctionBlock('upsert_push_subscription');
    expect(fn).toContain("v_endpoint !~ '^https://'");
    expect(fn).toContain("v_endpoint ~ '^https://[^/@]*@'");
    expect(fn).toContain("v_endpoint ~ '^https://[^/:]+:[0-9]+'");
    expect(fn).toContain("v_port <> '443'");
    expect(fn).toContain("v_authority ~ '^\\['");
    expect(fn).toContain("v_host = 'localhost'");
    expect(fn).toContain('\\.(local|internal|localhost)$');
    expect(fn).toContain('^(127|10|0)\\.');
    expect(fn).toContain('^192\\.168\\.');
    expect(fn).toContain('^169\\.254\\.');
    expect(fn).toContain('^172\\.(1[6-9]|2[0-9]|3[0-1])\\.');
    expect(fn).toContain('^100\\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\\.');
    expect(fn).toContain('LIMIT 9');
  });

  it('hardens send-web-push Edge Function against SSRF, redirects, oversized payloads, deactivated test callers, and amplification', () => {
    expect(sendWebPushEdgeFn).toContain('function isSafePushEndpoint(raw: string): boolean');
    expect(sendWebPushEdgeFn).toContain("url.protocol !== 'https:'");
    expect(sendWebPushEdgeFn).toContain("url.port !== '' && url.port !== '443'");
    expect(sendWebPushEdgeFn).toContain("host.endsWith('.internal')");
    expect(sendWebPushEdgeFn).toContain('MAX_REQUEST_BODY_BYTES = 16384');
    expect(sendWebPushEdgeFn).toContain('status: number');
    expect(sendWebPushEdgeFn).toContain("jsonResponse({ error: 'Payload too large' }, 413");
    expect(sendWebPushEdgeFn).toContain("redirect: 'error'");
    expect(sendWebPushEdgeFn).toContain('AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS)');
    expect(sendWebPushEdgeFn).toContain('MAX_SUBSCRIPTIONS_PER_USER = 10');
    expect(sendWebPushEdgeFn).toContain('TEST_PUSH_COOLDOWN_MS = 5000');
    expect(sendWebPushEdgeFn).toContain('if (!callerProfile || callerProfile.deleted_at)');
    expect(sendWebPushEdgeFn).toContain("Deno.env.get('DENO_DEPLOYMENT_ID')");
    expect(sendWebPushEdgeFn).toContain('DEFAULT_ALLOWED_ORIGINS');
    expect(sendWebPushEdgeFn).toContain("Deno.env.get('ALLOWED_ORIGINS')");

    expect(webPushCrypto).toMatch(/case 'friend_request':\s*return '\/friends';/);
  });

  it('fixes delete-account >100 storage receipt pagination bug and aborts Auth deletion on storage failure', () => {
    expect(deleteAccountEdgeFn).toContain('.list(userId, { limit, offset: 0 })');
    expect(deleteAccountEdgeFn).toContain('obj.id !== null');
    expect(deleteAccountEdgeFn).toContain('attemptedPaths');
    expect(deleteAccountEdgeFn).toContain(
      'const { error: removeError } = await adminClient.storage'
    );
    expect(deleteAccountEdgeFn).toContain('Auth-user deletion was not attempted.');
    expect(deleteAccountEdgeFn).not.toContain('offset += limit');
  });

  it('revokes direct UPDATE on public.expenses and drops expenses_creator_update policy', () => {
    expect(migration).toContain('REVOKE UPDATE ON TABLE public.expenses FROM authenticated;');
    expect(migration).toContain(
      'DROP POLICY IF EXISTS "expenses_creator_update" ON public.expenses;'
    );
  });

  it('supports group settlements in propose_settlement and respond_to_settlement and provides get_group_member_balances', () => {
    expect(migration).toContain(
      'DROP FUNCTION IF EXISTS public.propose_settlement(UUID, BIGINT, TEXT);'
    );
    const proposeFn = getFunctionBlock('propose_settlement');
    expect(proposeFn).toContain('p_group_id UUID DEFAULT NULL');
    expect(proposeFn).toContain('v_group.archived_at IS NOT NULL');
    expect(proposeFn).toContain('public.is_group_member(v_payer_id, p_group_id)');
    expect(proposeFn).toContain('FROM public.get_group_balances(p_group_id)');

    const respondFn = getFunctionBlock('respond_to_settlement');
    expect(respondFn).toContain('IF v_settlement.group_id IS NOT NULL THEN');
    expect(respondFn).toContain('FROM public.get_group_balances(v_settlement.group_id)');

    const memberBalancesFn = getFunctionBlock('get_group_member_balances');
    expect(memberBalancesFn).toContain('FROM_USER_ID'.toLowerCase());
    expect(memberBalancesFn).toContain('compute_expense_pair_allocations');
    expect(memberBalancesFn).toContain("s.status = 'confirmed'");
  });

  it('adds group & friend management RPCs and enforces archived/blocked/unsettled-balance guards', () => {
    const updateGroupFn = getFunctionBlock('update_group_details');
    expect(updateGroupFn).toContain('public.is_group_admin(v_user_id, p_group_id)');
    expect(updateGroupFn).toContain('BETWEEN 1 AND 60');
    expect(updateGroupFn).toContain('> 240');
    expect(updateGroupFn).toContain('v_group.archived_at IS NOT NULL');

    const addFriendFn = getFunctionBlock('add_friend_to_group');
    expect(addFriendFn).toContain('public.are_friends(v_user_id, p_friend_id)');
    expect(addFriendFn).toContain('prof.deleted_at IS NULL');
    expect(addFriendFn).toContain('v_member_count >= 50');

    const setRoleFn = getFunctionBlock('set_group_member_role');
    expect(setRoleFn).toContain("p_role NOT IN ('admin', 'member')");
    expect(setRoleFn).toContain('v_admin_count <= 1');

    const removeMemberFn = getFunctionBlock('remove_group_member');
    expect(removeMemberFn).toContain('p_member_id = v_user_id');
    expect(removeMemberFn).toContain('public.get_group_member_balances(p_group_id)');
    expect(removeMemberFn).toContain("s.status IN ('proposed', 'pending')");

    const deleteGroupFn = getFunctionBlock('delete_group');
    expect(deleteGroupFn).toContain("e.status NOT IN ('deleted', 'cancelled', 'voided')");
    expect(deleteGroupFn).toContain("s.status IN ('proposed', 'pending')");
    expect(deleteGroupFn).toContain('DELETE FROM public.groups');

    const leaveGroupFn = getFunctionBlock('leave_group');
    expect(leaveGroupFn).toContain(
      'Cannot leave group with unsettled balances or pending settlements'
    );
    expect(leaveGroupFn).toContain('Promote another member to admin before leaving this group');

    const acceptInviteFn = getFunctionBlock('accept_invitation');
    expect(acceptInviteFn).toContain("v_existing_req.status = 'blocked'");
    expect(acceptInviteFn).toContain('v_group.archived_at IS NOT NULL');

    const createExpFn = getFunctionBlock('create_expense_with_records');
    expect(createExpFn).toContain('Cannot create an expense in an archived group');

    const updateExpFn = getFunctionBlock('update_expense_with_records');
    expect(updateExpFn).toContain('Cannot edit an expense in an archived group');

    const sendFriendFn = getFunctionBlock('send_friend_request');
    expect(sendFriendFn).toContain("v_existing.status = 'blocked'");
    expect(sendFriendFn).toContain("v_existing.status IN ('accepted', 'pending')");

    const unfriendFn = getFunctionBlock('unfriend');
    expect(unfriendFn).toContain('public.get_friend_balances()');
    expect(unfriendFn).toContain("s.status IN ('proposed', 'pending')");
  });

  it('enforces recurring bounds, receipt detach, profile discovery narrowing, preference opt-outs, and comment guards', () => {
    const createRecFn = getFunctionBlock('create_recurring_expense');
    expect(createRecFn).toContain("p_next_run_date < (CURRENT_DATE - INTERVAL '1 day')::DATE");
    expect(createRecFn).toContain('v_active_rule_count >= 50');

    const updateRecFn = getFunctionBlock('update_recurring_expense');
    expect(updateRecFn).toContain('v_rule.creator_id <> v_user_id');

    const detachFn = getFunctionBlock('detach_expense_receipt');
    expect(detachFn).toContain('SET receipt_url = NULL');

    const searchFn = getFunctionBlock('search_discoverable_profiles');
    expect(searchFn).toContain('pg_catalog.char_length(v_prefix) < 2');
    expect(searchFn).toContain('LIMIT 15');

    expect(migration).toContain(
      'DROP POLICY IF EXISTS "profiles_username_search" ON public.profiles;'
    );
    expect(migration).toContain('CREATE POLICY "profiles_connected_select"');
    expect(migration).toContain('profiles_bio_length');
    expect(migration).toContain('profiles_upi_id_length');

    const reminderFn = getFunctionBlock('send_payment_reminder');
    expect(reminderFn).toContain("INTERVAL '24 hours'");
    expect(reminderFn).toContain('np.reminder_enabled');
    expect(reminderFn).toContain('RETURN FALSE;');

    expect(getFunctionBlock('notify_on_expense_approval_insert')).toContain(
      'np.expense_notifications = FALSE'
    );
    expect(getFunctionBlock('notify_on_settlement_event')).toContain(
      'np.settlement_notifications = FALSE'
    );
    expect(getFunctionBlock('notify_on_friend_request_event')).toContain(
      'np.friend_notifications = FALSE'
    );

    const commentFn = getFunctionBlock('add_expense_comment');
    expect(commentFn).toContain("v_expense_status IN ('voided', 'cancelled', 'deleted')");
    expect(commentFn).toContain("INTERVAL '1 minute'");
    expect(commentFn).toContain('COALESCE(np.expense_notifications, TRUE) = TRUE');
  });

  it('cleans up .env.example and keeps database.types.ts in sync with new RPCs', () => {
    expect(envExample).not.toContain('VITE_SENTRY_DSN');
    expect(envExample).not.toContain('VITE_POSTHOG_KEY');
    expect(envExample).not.toContain('RESEND_API_KEY');
    expect(envExample).not.toContain('SUPABASE_JWT_SECRET');
    expect(envExample).toContain('ALLOWED_ORIGINS');
    expect(envExample).toContain('VAPID_PRIVATE_JWK');
    expect(envExample).toContain('PUSH_WEBHOOK_SECRET');

    for (const rpcName of [
      'get_group_member_balances',
      'update_group_details',
      'add_friend_to_group',
      'set_group_member_role',
      'remove_group_member',
      'delete_group',
      'send_friend_request',
      'unfriend',
      'update_recurring_expense',
      'detach_expense_receipt',
      'search_discoverable_profiles',
    ]) {
      expect(databaseTypes).toContain(`${rpcName}:`);
    }
    expect(databaseTypes).toContain('p_group_id?: string | null;');
  });
});
