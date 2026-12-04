import { describe, expect, it } from 'vitest';
import migration from '../../supabase/migrations/20261209100000_complete_transaction_notifications.sql?raw';
import sendWebPushEdgeFn from '../../supabase/functions/send-web-push/index.ts?raw';

describe('20261209100000_complete_transaction_notifications.sql & send-web-push fix', () => {
  it('sets type test_push in send-web-push test mode so Service Worker never suppresses it', () => {
    expect(sendWebPushEdgeFn).toContain("type: 'test_push'");
    expect(sendWebPushEdgeFn).toContain('tag: `fall-split-test-${nowMs}`');
    expect(sendWebPushEdgeFn).toContain('unreadCount');
  });

  it('covers expense income/outcome, approval/dispute, edit/delete, recurring, settlement cancel, friend invite accept, and group member events', () => {
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.format_paise_display(');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.insert_user_notification(');
    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.notify_on_expense_approval_insert('
    );
    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.notify_on_expense_approval_update('
    );
    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.notify_on_expense_insert_deferred('
    );
    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.notify_on_expense_delete_update('
    );
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.notify_on_settlement_event(');
    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.notify_on_friend_request_event('
    );
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.notify_on_group_member_event(');

    // Income / outcome markers
    expect(migration).toContain('Income +');
    expect(migration).toContain('Outcome -');

    // Triggers
    expect(migration).toContain('CREATE CONSTRAINT TRIGGER notify_on_expense_insert_deferred');
    expect(migration).toContain('CREATE TRIGGER notify_on_expense_approval_update');
    expect(migration).toContain('CREATE TRIGGER notify_on_expense_delete_update');
    expect(migration).toContain('CREATE TRIGGER notify_on_group_member_event');

    // Settlement cancellation + invite friend_accepted
    expect(migration).toContain("'cancelled'");
    expect(migration).toContain("ELSIF NEW.status = 'accepted'");
  });
});
