import { registerPlugin } from '@capacitor/core';
import { db } from './supabase';
import { isNativePlatform } from './platform';

interface NativeContactRecord {
  contactId?: string;
  displayName?: string;
  phones?: string[];
  emails?: string[];
}

interface ContactsBridgePlugin {
  getContacts(): Promise<{ denied?: boolean; contacts?: NativeContactRecord[] }>;
}

const ContactsBridge = registerPlugin<ContactsBridgePlugin>('ContactsBridge');

export interface DeviceContactEntry {
  key: string;
  displayName: string;
  primaryPhone: string | null;
  primaryEmail: string | null;
  contactHint: string | null;
  hashes: string[];
}

export interface MatchedContactProfile {
  matched_hash: string;
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  friend_status: 'accepted' | 'pending' | 'none';
  pending_direction: 'sent' | 'received' | null;
}

export interface SuggestedFriendProfile {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  shared_groups_count: number;
  pending_direction: 'sent' | 'received' | null;
}

export interface ContactsPickerResult {
  supported: boolean;
  permissionDenied?: boolean;
  contacts: DeviceContactEntry[];
  error?: string;
}

export function isEmailInput(raw: string): boolean {
  const trimmed = raw.trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
}

export function extractPhoneDigits(raw: string): string {
  return raw.replace(/[^0-9]/g, '');
}

export function isPhoneInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[a-zA-Z@]/.test(trimmed)) return false;
  const digits = extractPhoneDigits(trimmed);
  return digits.length >= 7 && digits.length <= 15;
}

export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function hashEmailContact(email: string): Promise<string | null> {
  const clean = email.trim().toLowerCase();
  if (!clean || !clean.includes('@')) return null;
  return sha256Hex(`email:${clean}`);
}

export async function hashPhoneContact(phone: string): Promise<string | null> {
  const digits = extractPhoneDigits(phone);
  if (digits.length < 7 || digits.length > 15) return null;
  const key = digits.length >= 10 ? `tel10:${digits.slice(-10)}` : `tel:${digits}`;
  return sha256Hex(key);
}

export async function buildContactHashesForInput(query: string): Promise<string[]> {
  const out: string[] = [];
  if (isEmailInput(query)) {
    const h = await hashEmailContact(query);
    if (h) out.push(h);
  } else if (isPhoneInput(query)) {
    const h = await hashPhoneContact(query);
    if (h) out.push(h);
  }
  return out;
}

export async function matchContactHashes(hashes: string[]): Promise<MatchedContactProfile[]> {
  const unique = Array.from(
    new Set(hashes.map((h) => h.trim().toLowerCase()).filter((h) => /^[a-f0-9]{64}$/.test(h)))
  );
  if (unique.length === 0 || typeof db?.rpc !== 'function') return [];

  const results: MatchedContactProfile[] = [];
  const seenUserIds = new Set<string>();

  for (let i = 0; i < unique.length; i += 200) {
    const chunk = unique.slice(i, i + 200);
    const { data, error } = await db.rpc('match_contacts_by_hash', { p_hashes: chunk });
    if (error) throw error;
    for (const row of (data ?? []) as MatchedContactProfile[]) {
      if (!seenUserIds.has(row.id)) {
        seenUserIds.add(row.id);
        results.push(row);
      }
    }
  }

  return results;
}

export function canUseContactsPicker(): boolean {
  if (isNativePlatform()) return true;
  return (
    typeof navigator !== 'undefined' &&
    'contacts' in navigator &&
    typeof (navigator as Navigator & { contacts?: { select?: unknown } }).contacts?.select ===
      'function'
  );
}

interface WebContactItem {
  name?: string[];
  tel?: string[];
  email?: string[];
}

async function normalizeContactRecord(
  key: string,
  rawName: string,
  rawPhones: string[],
  rawEmails: string[]
): Promise<DeviceContactEntry | null> {
  const phones = rawPhones.map((p) => p.trim()).filter(Boolean);
  const emails = rawEmails.map((e) => e.trim().toLowerCase()).filter(Boolean);
  const displayName = rawName.trim();
  if (!displayName && phones.length === 0 && emails.length === 0) return null;

  const hashSet = new Set<string>();
  for (const phone of phones.slice(0, 3)) {
    const h = await hashPhoneContact(phone);
    if (h) hashSet.add(h);
  }
  for (const email of emails.slice(0, 2)) {
    const h = await hashEmailContact(email);
    if (h) hashSet.add(h);
  }

  const primaryPhone = phones[0] ?? null;
  const primaryEmail = emails[0] ?? null;
  const resolvedName = (displayName || primaryPhone || primaryEmail || 'Contact').slice(0, 60);

  return {
    key,
    displayName: resolvedName,
    primaryPhone,
    primaryEmail,
    contactHint: primaryPhone || primaryEmail || null,
    hashes: Array.from(hashSet),
  };
}

export async function pickDeviceContacts(): Promise<ContactsPickerResult> {
  if (isNativePlatform()) {
    try {
      const response = await ContactsBridge.getContacts();
      if (response.denied) {
        return {
          supported: true,
          permissionDenied: true,
          contacts: [],
          error: 'Contacts permission is needed to find friends from your phonebook.',
        };
      }

      const entries: DeviceContactEntry[] = [];
      const rawList = response.contacts ?? [];
      for (let i = 0; i < rawList.length; i++) {
        const c = rawList[i];
        const entry = await normalizeContactRecord(
          c.contactId || `native-${i}`,
          c.displayName ?? '',
          c.phones ?? [],
          c.emails ?? []
        );
        if (entry) entries.push(entry);
      }

      entries.sort((a, b) => a.displayName.localeCompare(b.displayName));
      return { supported: true, contacts: entries };
    } catch (err) {
      return {
        supported: true,
        contacts: [],
        error: err instanceof Error ? err.message : 'Could not read phone contacts.',
      };
    }
  }

  // Android Chrome / Web Contact Picker API
  const nav =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & {
          contacts?: {
            select: (props: string[], opts?: { multiple?: boolean }) => Promise<WebContactItem[]>;
          };
        })
      : null;

  if (!nav?.contacts?.select) {
    return {
      supported: false,
      contacts: [],
      error: 'Phonebook picker is available on Android/iOS apps and supported mobile browsers.',
    };
  }

  try {
    const selected = await nav.contacts.select(['name', 'tel', 'email'], { multiple: true });
    const entries: DeviceContactEntry[] = [];
    for (let idx = 0; idx < selected.length; idx++) {
      const item = selected[idx];
      const entry = await normalizeContactRecord(
        `web-${idx}`,
        item.name?.[0] ?? '',
        item.tel ?? [],
        item.email ?? []
      );
      if (entry) entries.push(entry);
    }
    return { supported: true, contacts: entries };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return { supported: true, contacts: [] };
    }
    return {
      supported: true,
      contacts: [],
      error: err instanceof Error ? err.message : 'Could not access contacts picker.',
    };
  }
}

export function buildWhatsAppUrl(text: string, phoneHint?: string | null): string {
  const digits = phoneHint ? extractPhoneDigits(phoneHint) : '';
  const targetPhone =
    digits.length >= 10 ? (digits.length === 10 ? `91${digits}` : digits) : '';
  const encoded = encodeURIComponent(text);
  return targetPhone ? `https://wa.me/${targetPhone}?text=${encoded}` : `https://wa.me/?text=${encoded}`;
}
