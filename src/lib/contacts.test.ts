import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildContactHashesForInput,
  buildWhatsAppUrl,
  hashEmailContact,
  hashPhoneContact,
  isEmailInput,
  isPhoneInput,
  matchContactHashes,
} from './contacts';
import { db } from './supabase';

describe('contacts helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('detects emails and phones cleanly', () => {
    expect(isEmailInput('Rohan.Test@gmail.com')).toBe(true);
    expect(isEmailInput('rohan')).toBe(false);

    expect(isPhoneInput('+91 98765 43210')).toBe(true);
    expect(isPhoneInput('9876543210')).toBe(true);
    expect(isPhoneInput('123')).toBe(false);
    expect(isPhoneInput('rahul123456')).toBe(false);
  });

  it('produces identical SHA-256 hashes regardless of whitespace, casing, or country code', async () => {
    const e1 = await hashEmailContact('  Alice@Example.COM ');
    const e2 = await hashEmailContact('alice@example.com');
    expect(e1).toBe(e2);
    expect(e1).toMatch(/^[a-f0-9]{64}$/);

    const p1 = await hashPhoneContact('+91 (98765)-43210');
    const p2 = await hashPhoneContact('9876543210');
    expect(p1).toBe(p2);
    expect(p1).toMatch(/^[a-f0-9]{64}$/);

    const qHashes = await buildContactHashesForInput('Alice@Example.com');
    expect(qHashes).toEqual([e1]);
  });

  it('chunks large hash lists in batches of 200 and deduplicates matched profiles', async () => {
    const rpcSpy = vi.mocked(db.rpc).mockResolvedValue({
      data: [
        {
          matched_hash: 'a'.repeat(64),
          id: 'u-1',
          username: 'anuj',
          display_name: 'Anuj',
          avatar_url: null,
          friend_status: 'none',
          pending_direction: null,
        },
      ],
      error: null,
    } as never);

    const hashes = Array.from({ length: 205 }, (_, i) => i.toString(16).padStart(64, '0'));
    const res = await matchContactHashes(hashes);

    expect(rpcSpy).toHaveBeenCalledTimes(2);
    expect(res).toHaveLength(1);
    expect(res[0]!.display_name).toBe('Anuj');
  });

  it('formats WhatsApp share URLs cleanly for 10-digit phones and generic links', () => {
    expect(buildWhatsAppUrl('Join Fall Split', '98765 43210')).toBe(
      'https://wa.me/919876543210?text=Join%20Fall%20Split'
    );
    expect(buildWhatsAppUrl('Hello')).toBe('https://wa.me/?text=Hello');
  });
});
