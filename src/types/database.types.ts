// Complete database type definitions for Fall Split
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type Database = {
  public: {
    Tables: {
      profiles: {
        Row: {
          id: string;
          username: string;
          display_name: string;
          avatar_url: string | null;
          bio: string | null;
          upi_id: string | null;
          created_at: string;
          updated_at: string;
          deleted_at: string | null;
        };
        Insert: {
          id: string;
          username: string;
          display_name: string;
          avatar_url?: string | null;
          bio?: string | null;
          upi_id?: string | null;
          created_at?: string;
          updated_at?: string;
          deleted_at?: string | null;
        };
        Update: {
          username?: string;
          display_name?: string;
          avatar_url?: string | null;
          bio?: string | null;
          upi_id?: string | null;
          updated_at?: string;
          deleted_at?: string | null;
        };
      };
      friend_requests: {
        Row: {
          id: string;
          sender_id: string;
          receiver_id: string;
          status: 'pending' | 'accepted' | 'rejected' | 'cancelled' | 'blocked';
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          sender_id: string;
          receiver_id: string;
          status?: 'pending' | 'accepted' | 'rejected' | 'cancelled' | 'blocked';
        };
        Update: {
          status?: 'pending' | 'accepted' | 'rejected' | 'cancelled' | 'blocked';
          updated_at?: string;
        };
      };
      invitation_tokens: {
        Row: {
          id: string;
          token: string;
          type: 'friend' | 'group';
          creator_id: string;
          target_id: string | null;
          target_guest_id: string | null;
          max_uses: number;
          use_count: number;
          expires_at: string | null;
          created_at: string;
          revoked_at: string | null;
        };
        Insert: {
          id?: string;
          token?: string;
          type: 'friend' | 'group';
          creator_id: string;
          target_id?: string | null;
          target_guest_id?: string | null;
          max_uses?: number;
          use_count?: number;
          expires_at?: string | null;
          revoked_at?: string | null;
        };
        Update: {
          use_count?: number;
          revoked_at?: string | null;
        };
      };
      groups: {
        Row: {
          id: string;
          name: string;
          description: string | null;
          type: 'trip' | 'household' | 'event' | 'custom';
          currency: string;
          creator_id: string;
          avatar_url: string | null;
          archived_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          name: string;
          description?: string | null;
          type?: 'trip' | 'household' | 'event' | 'custom';
          currency?: string;
          creator_id: string;
          avatar_url?: string | null;
          archived_at?: string | null;
        };
        Update: {
          name?: string;
          description?: string | null;
          type?: 'trip' | 'household' | 'event' | 'custom';
          currency?: string;
          avatar_url?: string | null;
          archived_at?: string | null;
          updated_at?: string;
        };
      };
      group_members: {
        Row: {
          id: string;
          group_id: string;
          user_id: string;
          role: 'admin' | 'member';
          invited_by: string | null;
          joined_at: string;
          removed_at: string | null;
        };
        Insert: {
          id?: string;
          group_id: string;
          user_id: string;
          role?: 'admin' | 'member';
          invited_by?: string | null;
          removed_at?: string | null;
        };
        Update: {
          role?: 'admin' | 'member';
          removed_at?: string | null;
        };
      };
      expenses: {
        Row: {
          id: string;
          title: string;
          description: string | null;
          amount_paise: number;
          currency: string;
          split_method: 'equal' | 'unequal' | 'percentage' | 'shares' | 'itemized' | 'manual';
          group_id: string | null;
          creator_id: string;
          expense_date: string;
          category: string | null;
          notes: string | null;
          receipt_url: string | null;
          status:
            | 'active'
            | 'voided'
            | 'deleted'
            | 'pending_approval'
            | 'disputed'
            | 'confirmed'
            | 'cancelled';
          idempotency_key: string | null;
          created_at: string;
          updated_at: string;
          voided_at: string | null;
          voided_by: string | null;
          void_reason: string | null;
        };
        Insert: {
          id?: string;
          title: string;
          description?: string | null;
          amount_paise: number;
          currency?: string;
          split_method?: 'equal' | 'unequal' | 'percentage' | 'shares' | 'itemized' | 'manual';
          group_id?: string | null;
          creator_id: string;
          expense_date?: string;
          category?: string | null;
          notes?: string | null;
          receipt_url?: string | null;
          status?: 'active' | 'voided' | 'deleted';
          idempotency_key?: string | null;
        };
        Update: {
          title?: string;
          description?: string | null;
          amount_paise?: number;
          currency?: string;
          split_method?: 'equal' | 'unequal' | 'percentage' | 'shares' | 'itemized' | 'manual';
          expense_date?: string;
          category?: string | null;
          notes?: string | null;
          receipt_url?: string | null;
          status?: 'active' | 'voided' | 'deleted';
          voided_at?: string | null;
          voided_by?: string | null;
          void_reason?: string | null;
          updated_at?: string;
        };
      };
      expense_payers: {
        Row: {
          id: string;
          expense_id: string;
          user_id: string;
          amount_paise: number;
        };
        Insert: {
          id?: string;
          expense_id: string;
          user_id: string;
          amount_paise: number;
        };
        Update: {
          amount_paise?: number;
        };
      };
      expense_shares: {
        Row: {
          id: string;
          expense_id: string;
          user_id: string;
          amount_paise: number;
          share_weight: number | null;
          percentage: number | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          expense_id: string;
          user_id: string;
          amount_paise: number;
          share_weight?: number | null;
          percentage?: number | null;
        };
        Update: {
          amount_paise?: number;
          share_weight?: number | null;
          percentage?: number | null;
          updated_at?: string;
        };
      };
      expense_items: {
        Row: {
          id: string;
          expense_id: string;
          name: string;
          quantity: number;
          unit_price_paise: number;
          total_paise: number;
          item_type: string;
          sort_order: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          expense_id: string;
          name: string;
          quantity?: number;
          unit_price_paise: number;
          total_paise: number;
          item_type?: string;
          sort_order?: number;
        };
        Update: {
          name?: string;
          quantity?: number;
          unit_price_paise?: number;
          total_paise?: number;
          item_type?: string;
          sort_order?: number;
        };
      };
      expense_item_allocations: {
        Row: {
          id: string;
          item_id: string;
          user_id: string;
          amount_paise: number;
        };
        Insert: {
          id?: string;
          item_id: string;
          user_id: string;
          amount_paise: number;
        };
        Update: {
          amount_paise?: number;
        };
      };
      expense_history: {
        Row: {
          id: string;
          expense_id: string;
          changed_by: string;
          change_type: string;
          previous_data: Json | null;
          new_data: Json | null;
          changed_at: string;
        };
        Insert: {
          id?: string;
          expense_id: string;
          changed_by: string;
          change_type: string;
          previous_data?: Json | null;
          new_data?: Json | null;
          changed_at?: string;
        };
        Update: Record<string, never>;
      };
      expense_approvals: {
        Row: {
          id: string;
          expense_id: string;
          user_id: string;
          status: 'pending' | 'approved' | 'disputed';
          dispute_reason: string | null;
          dispute_category: string | null;
          created_at: string;
          updated_at: string;
          responded_at: string | null;
        };
        Insert: {
          id?: string;
          expense_id: string;
          user_id: string;
          status?: 'pending' | 'approved' | 'disputed';
          dispute_reason?: string | null;
          dispute_category?: string | null;
          created_at?: string;
          updated_at?: string;
          responded_at?: string | null;
        };
        Update: {
          status?: 'pending' | 'approved' | 'disputed';
          dispute_reason?: string | null;
          dispute_category?: string | null;
          responded_at?: string | null;
        };
      };
      settlements: {
        Row: {
          id: string;
          payer_id: string;
          recipient_id: string;
          amount_paise: number;
          currency: string;
          group_id: string | null;
          status: 'proposed' | 'pending' | 'confirmed' | 'rejected' | 'disputed' | 'cancelled';
          payment_method: string | null;
          upi_ref: string | null;
          notes: string | null;
          idempotency_key: string | null;
          proposed_at: string;
          confirmed_at: string | null;
          rejected_at: string | null;
          cancelled_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          payer_id: string;
          recipient_id: string;
          amount_paise: number;
          currency?: string;
          group_id?: string | null;
          status?: 'proposed' | 'pending' | 'confirmed' | 'rejected' | 'disputed' | 'cancelled';
          payment_method?: string | null;
          upi_ref?: string | null;
          notes?: string | null;
          idempotency_key?: string | null;
        };
        Update: {
          status?: 'proposed' | 'pending' | 'confirmed' | 'rejected' | 'disputed' | 'cancelled';
          upi_ref?: string | null;
          notes?: string | null;
          confirmed_at?: string | null;
          rejected_at?: string | null;
          cancelled_at?: string | null;
          updated_at?: string;
        };
      };
      notifications: {
        Row: {
          id: string;
          user_id: string;
          type:
            | 'friend_request'
            | 'friend_accepted'
            | 'expense_added'
            | 'expense_updated'
            | 'expense_deleted'
            | 'settlement_proposed'
            | 'settlement_confirmed'
            | 'settlement_rejected'
            | 'group_invitation'
            | 'group_member_added'
            | 'group_member_removed'
            | 'debt_reminder'
            | 'balance_summary';
          title: string;
          body: string;
          data: Json | null;
          read_at: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          type:
            | 'friend_request'
            | 'friend_accepted'
            | 'expense_added'
            | 'expense_updated'
            | 'expense_deleted'
            | 'settlement_proposed'
            | 'settlement_confirmed'
            | 'settlement_rejected'
            | 'group_invitation'
            | 'group_member_added'
            | 'group_member_removed'
            | 'debt_reminder'
            | 'balance_summary';
          title: string;
          body: string;
          data?: Json | null;
          read_at?: string | null;
        };
        Update: {
          read_at?: string | null;
        };
      };
      notification_preferences: {
        Row: {
          user_id: string;
          push_enabled: boolean;
          email_enabled: boolean;
          expense_notifications: boolean;
          settlement_notifications: boolean;
          friend_notifications: boolean;
          reminder_enabled: boolean;
          reminder_day: number;
          updated_at: string;
        };
        Insert: {
          user_id: string;
          push_enabled?: boolean;
          email_enabled?: boolean;
          expense_notifications?: boolean;
          settlement_notifications?: boolean;
          friend_notifications?: boolean;
          reminder_enabled?: boolean;
          reminder_day?: number;
        };
        Update: {
          push_enabled?: boolean;
          email_enabled?: boolean;
          expense_notifications?: boolean;
          settlement_notifications?: boolean;
          friend_notifications?: boolean;
          reminder_enabled?: boolean;
          reminder_day?: number;
          updated_at?: string;
        };
      };
      push_subscriptions: {
        Row: {
          id: string;
          user_id: string;
          endpoint: string;
          p256dh: string;
          auth: string;
          user_agent: string | null;
          created_at: string;
          last_used_at: string | null;
        };
        Insert: {
          id?: string;
          user_id: string;
          endpoint: string;
          p256dh: string;
          auth: string;
          user_agent?: string | null;
          last_used_at?: string | null;
        };
        Update: {
          last_used_at?: string | null;
        };
      };
      idempotency_records: {
        Row: {
          key: string;
          user_id: string;
          operation: string;
          result_id: string | null;
          created_at: string;
          expires_at: string;
        };
        Insert: {
          key: string;
          user_id: string;
          operation: string;
          result_id?: string | null;
          expires_at?: string;
        };
        Update: {
          result_id?: string | null;
        };
      };
      activity_log: {
        Row: {
          id: string;
          user_id: string;
          actor_id: string | null;
          entity_type: string;
          entity_id: string | null;
          action: string;
          metadata: Json | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          actor_id?: string | null;
          entity_type: string;
          entity_id?: string | null;
          action: string;
          metadata?: Json | null;
        };
        Update: Record<string, never>;
      };
      recurring_expenses: {
        Row: {
          id: string;
          creator_id: string;
          group_id: string | null;
          title: string;
          amount_paise: number;
          category: string | null;
          notes: string | null;
          split_method: 'equal' | 'unequal' | 'percentage' | 'shares' | 'itemized' | 'manual';
          payers_json: Json;
          shares_json: Json;
          frequency: 'weekly' | 'biweekly' | 'monthly' | 'yearly';
          next_run_date: string;
          last_run_at: string | null;
          active: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          creator_id: string;
          group_id?: string | null;
          title: string;
          amount_paise: number;
          category?: string | null;
          notes?: string | null;
          split_method?: 'equal' | 'unequal' | 'percentage' | 'shares' | 'itemized' | 'manual';
          payers_json?: Json;
          shares_json?: Json;
          frequency: 'weekly' | 'biweekly' | 'monthly' | 'yearly';
          next_run_date: string;
          last_run_at?: string | null;
          active?: boolean;
        };
        Update: {
          title?: string;
          amount_paise?: number;
          category?: string | null;
          notes?: string | null;
          frequency?: 'weekly' | 'biweekly' | 'monthly' | 'yearly';
          next_run_date?: string;
          active?: boolean;
          updated_at?: string;
        };
      };
      expense_comments: {
        Row: {
          id: string;
          expense_id: string;
          author_id: string;
          body: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          expense_id: string;
          author_id: string;
          body: string;
        };
        Update: Record<string, never>;
      };
      guest_contacts: {
        Row: {
          id: string;
          owner_id: string;
          display_name: string;
          contact_hint: string | null;
          contact_hash: string | null;
          claimed_by: string | null;
          claimed_at: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          owner_id: string;
          display_name: string;
          contact_hint?: string | null;
          contact_hash?: string | null;
          claimed_by?: string | null;
          claimed_at?: string | null;
        };
        Update: {
          display_name?: string;
          contact_hint?: string | null;
          contact_hash?: string | null;
          claimed_by?: string | null;
          claimed_at?: string | null;
        };
      };
      guest_expenses: {
        Row: {
          id: string;
          owner_id: string;
          guest_id: string;
          title: string;
          total_paise: number;
          guest_share_paise: number;
          paid_by_owner: boolean;
          expense_date: string;
          group_id: string | null;
          category: string | null;
          notes: string | null;
          linked_expense_id: string | null;
          promoted_expense_id: string | null;
          settled_at: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          owner_id: string;
          guest_id: string;
          title: string;
          total_paise: number;
          guest_share_paise: number;
          paid_by_owner?: boolean;
          expense_date?: string;
          group_id?: string | null;
          category?: string | null;
          notes?: string | null;
          linked_expense_id?: string | null;
          promoted_expense_id?: string | null;
          settled_at?: string | null;
        };
        Update: {
          settled_at?: string | null;
          promoted_expense_id?: string | null;
        };
      };
      native_push_tokens: {
        Row: {
          id: string;
          user_id: string;
          platform: 'android' | 'ios';
          token: string;
          device_label: string | null;
          last_used_at: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          platform: 'android' | 'ios';
          token: string;
          device_label?: string | null;
          last_used_at?: string;
          created_at?: string;
        };
        Update: {
          device_label?: string | null;
          last_used_at?: string;
        };
      };
    };
    Views: {
      discoverable_profiles: {
        Row: {
          id: string;
          username: string;
          display_name: string;
          avatar_url: string | null;
        };
        Relationships: [];
      };
    };
    Functions: {
      are_friends: {
        Args: { user_a: string; user_b: string };
        Returns: boolean;
      };
      is_group_member: {
        Args: { p_user_id: string; p_group_id: string };
        Returns: boolean;
      };
      is_group_admin: {
        Args: { p_user_id: string; p_group_id: string };
        Returns: boolean;
      };
      can_access_expense: {
        Args: { p_user_id: string; p_expense_id: string };
        Returns: boolean;
      };
      delete_expense: {
        Args: { p_expense_id: string };
        Returns: string;
      };
      accept_invitation: {
        Args: { p_token: string };
        Returns: {
          success?: boolean;
          error?: string;
          type?: string;
          friendId?: string;
          groupId?: string;
          claimedGuestName?: string | null;
          promotedCount?: number;
        };
      };
      get_invitation_preview: {
        Args: { p_token: string };
        Returns: Json;
      };
      get_friend_balances: {
        Args: Record<string, never>;
        Returns: {
          other_user_id: string;
          net_paise: number;
          owed_to_paise: number;
          owing_paise: number;
        }[];
      };
      get_profile_for_user: {
        Args: { p_user_id: string };
        Returns: {
          id: string;
          username: string;
          display_name: string;
          avatar_url: string | null;
          bio: string | null;
          upi_id: string | null;
          created_at: string;
          updated_at: string;
          deleted_at: string | null;
        }[];
      };
      get_settlement_recipient_upis: {
        Args: Record<string, never>;
        Returns: { settlement_id: string; upi_id: string | null }[];
      };
      leave_group: {
        Args: { p_group_id: string };
        Returns: undefined;
      };
      delete_account: {
        Args: Record<string, never>;
        Returns: Json;
      };
      create_expense_with_records: {
        Args: { p_expense: Json; p_payers: Json; p_shares: Json };
        Returns: string;
      };
      create_itemized_expense_with_records: {
        Args: { p_expense: Json; p_payers: Json; p_shares: Json; p_items: Json };
        Returns: string;
      };
      propose_settlement: {
        Args: {
          p_recipient_id: string;
          p_amount_paise: number;
          p_idempotency_key: string;
          p_group_id?: string | null;
        };
        Returns: string;
      };
      respond_to_settlement: {
        Args: { p_settlement_id: string; p_action: string };
        Returns: string;
      };
      cancel_settlement: {
        Args: { p_settlement_id: string };
        Returns: string;
      };
      respond_to_expense_approval: {
        Args: {
          p_expense_id: string;
          p_action: 'approve' | 'dispute';
          p_dispute_reason?: string | null;
          p_dispute_category?: string | null;
        };
        Returns: Json;
      };
      get_group_balances: {
        Args: { p_group_id: string };
        Returns: {
          other_user_id: string;
          net_paise: number;
          owed_to_paise: number;
          owing_paise: number;
        }[];
      };
      get_group_member_balances: {
        Args: { p_group_id: string };
        Returns: {
          from_user_id: string;
          to_user_id: string;
          amount_paise: number;
        }[];
      };
      create_group_with_owner: {
        Args: {
          p_name: string;
          p_description: string | null;
          p_type: 'trip' | 'household' | 'event' | 'custom';
        };
        Returns: string;
      };
      update_group_details: {
        Args: {
          p_group_id: string;
          p_name: string;
          p_description?: string | null;
          p_type?: 'trip' | 'household' | 'event' | 'custom';
        };
        Returns: boolean;
      };
      add_friend_to_group: {
        Args: { p_group_id: string; p_friend_id: string };
        Returns: boolean;
      };
      set_group_member_role: {
        Args: { p_group_id: string; p_member_id: string; p_role: 'admin' | 'member' };
        Returns: boolean;
      };
      remove_group_member: {
        Args: { p_group_id: string; p_member_id: string };
        Returns: boolean;
      };
      delete_group: {
        Args: { p_group_id: string };
        Returns: boolean;
      };
      archive_group: {
        Args: { p_group_id: string; p_archived?: boolean };
        Returns: boolean;
      };
      send_friend_request: {
        Args: { p_receiver_id: string };
        Returns: string;
      };
      unfriend: {
        Args: { p_friend_id: string };
        Returns: boolean;
      };
      search_discoverable_profiles: {
        Args: { p_prefix: string };
        Returns: {
          id: string;
          username: string;
          display_name: string;
          avatar_url: string | null;
        }[];
      };
      create_recurring_expense: {
        Args: {
          p_title: string;
          p_amount_paise: number;
          p_frequency: 'weekly' | 'biweekly' | 'monthly' | 'yearly';
          p_next_run_date: string;
          p_group_id?: string | null;
          p_category?: string | null;
          p_notes?: string | null;
          p_split_method?: string;
          p_payers?: Json;
          p_shares?: Json;
        };
        Returns: string;
      };
      update_recurring_expense: {
        Args: {
          p_recurring_id: string;
          p_title: string;
          p_amount_paise: number;
          p_frequency: 'weekly' | 'biweekly' | 'monthly' | 'yearly';
          p_next_run_date: string;
          p_category?: string | null;
          p_notes?: string | null;
        };
        Returns: boolean;
      };
      process_due_recurring_expenses: {
        Args: Record<string, never>;
        Returns: number;
      };
      set_recurring_expense_active: {
        Args: { p_id: string; p_active: boolean };
        Returns: boolean;
      };
      delete_recurring_expense: {
        Args: { p_id: string };
        Returns: boolean;
      };
      add_expense_comment: {
        Args: { p_expense_id: string; p_body: string };
        Returns: string;
      };
      delete_expense_comment: {
        Args: { p_comment_id: string };
        Returns: boolean;
      };
      create_guest_contact: {
        Args: {
          p_display_name: string;
          p_contact_hint?: string | null;
          p_contact_hash?: string | null;
        };
        Returns: string;
      };
      add_guest_expense: {
        Args: {
          p_guest_id: string;
          p_title: string;
          p_total_paise: number;
          p_guest_share_paise: number;
          p_paid_by_owner?: boolean;
          p_expense_date?: string;
          p_group_id?: string | null;
          p_category?: string | null;
          p_notes?: string | null;
          p_linked_expense_id?: string | null;
        };
        Returns: string;
      };
      set_my_phone_contact: {
        Args: { p_phone: string | null };
        Returns: boolean;
      };
      match_contacts_by_hash: {
        Args: { p_hashes: string[] };
        Returns: {
          matched_hash: string;
          id: string;
          username: string;
          display_name: string;
          avatar_url: string | null;
          friend_status: string;
          pending_direction: string | null;
        }[];
      };
      get_suggested_friends: {
        Args: Record<string, never>;
        Returns: {
          id: string;
          username: string;
          display_name: string;
          avatar_url: string | null;
          shared_groups_count: number;
          pending_direction: string | null;
        }[];
      };
      get_or_create_invite_token: {
        Args: {
          p_type?: 'friend' | 'group';
          p_target_id?: string | null;
          p_target_guest_id?: string | null;
          p_force_new?: boolean;
        };
        Returns: string;
      };
      settle_guest_expense: {
        Args: { p_guest_expense_id: string };
        Returns: boolean;
      };
      delete_guest_contact: {
        Args: { p_guest_id: string };
        Returns: boolean;
      };
      attach_expense_receipt: {
        Args: { p_expense_id: string; p_receipt_path: string };
        Returns: boolean;
      };
      detach_expense_receipt: {
        Args: { p_expense_id: string };
        Returns: boolean;
      };
      send_payment_reminder: {
        Args: { p_friend_id: string; p_group_id?: string | null };
        Returns: boolean;
      };
      update_expense_with_records: {
        Args: {
          p_expense_id: string;
          p_expected_updated_at: string;
          p_title: string;
          p_amount_paise: number;
          p_expense_date: string;
          p_notes: string | null;
          p_category: string | null;
          p_split_method?: string | null;
          p_payers?: Json | null;
          p_shares?: Json | null;
        };
        Returns: string;
      };
      bulk_delete_my_expenses: {
        Args: { p_expense_ids: string[] };
        Returns: Json;
      };
      upsert_push_subscription: {
        Args: {
          p_endpoint: string;
          p_p256dh: string;
          p_auth: string;
          p_user_agent?: string | null;
        };
        Returns: string;
      };
      delete_push_subscription: {
        Args: { p_endpoint: string };
        Returns: undefined;
      };
      upsert_native_push_token: {
        Args: {
          p_platform: string;
          p_token: string;
          p_device_label?: string | null;
        };
        Returns: string;
      };
      delete_native_push_token: {
        Args: {
          p_platform: string;
          p_token: string;
        };
        Returns: undefined;
      };
      record_instant_settlement: {
        Args: {
          p_other_user_id: string;
          p_amount_paise: number;
          p_idempotency_key: string;
          p_direction?: 'paid' | 'received';
          p_group_id?: string | null;
        };
        Returns: string;
      };
      get_user_group_net_balances: {
        Args: Record<string, never>;
        Returns: {
          group_id: string;
          net_paise: number;
        }[];
      };
      get_counterparty_summary: {
        Args: { p_user_id: string };
        Returns: {
          id: string;
          username: string;
          display_name: string;
          avatar_url: string | null;
          bio: string | null;
          upi_id: string | null;
          created_at: string;
          updated_at: string;
          deleted_at: string | null;
        }[];
      };
    };
    Enums: {
      friendship_status: 'pending' | 'accepted' | 'rejected' | 'cancelled' | 'blocked';
      invitation_type: 'friend' | 'group';
      group_type: 'trip' | 'household' | 'event' | 'custom';
      member_role: 'admin' | 'member';
      split_method: 'equal' | 'unequal' | 'percentage' | 'shares' | 'itemized' | 'manual';
      expense_status:
        | 'active'
        | 'voided'
        | 'deleted'
        | 'pending_approval'
        | 'disputed'
        | 'confirmed'
        | 'cancelled';
      settlement_status:
        'proposed' | 'pending' | 'confirmed' | 'rejected' | 'disputed' | 'cancelled';
      notification_type:
        | 'friend_request'
        | 'friend_accepted'
        | 'expense_added'
        | 'expense_updated'
        | 'expense_deleted'
        | 'settlement_proposed'
        | 'settlement_confirmed'
        | 'settlement_rejected'
        | 'group_invitation'
        | 'group_member_added'
        | 'group_member_removed'
        | 'debt_reminder'
        | 'balance_summary';
    };
    CompositeTypes: Record<string, never>;
  };
};

export type Tables<T extends keyof Database['public']['Tables']> =
  Database['public']['Tables'][T]['Row'];
export type TablesInsert<T extends keyof Database['public']['Tables']> =
  Database['public']['Tables'][T]['Insert'];
export type TablesUpdate<T extends keyof Database['public']['Tables']> =
  Database['public']['Tables'][T]['Update'];
export type Enums<T extends keyof Database['public']['Enums']> = Database['public']['Enums'][T];
