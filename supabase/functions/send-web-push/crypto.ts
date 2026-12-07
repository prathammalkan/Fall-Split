/**
 * Pure Web Crypto RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256 JWT) implementation.
 * Uses only standard Web APIs (`crypto.subtle`, `TextEncoder`, `atob`, `btoa`) so it
 * executes identically in Supabase Edge Runtime (Deno) and Vitest.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const BASE64URL_RE = /^[A-Za-z0-9_-]*={0,2}$/;
const SAFE_ROUTE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const WEBPUSH_INFO_PREFIX = textEncoder.encode('WebPush: info\0');
const CEK_INFO = textEncoder.encode('Content-Encoding: aes128gcm\0');
const NONCE_INFO = textEncoder.encode('Content-Encoding: nonce\0');

const RECORD_SIZE = 4096;
const AES_GCM_TAG_BYTES = 16;
const P256_UNCOMPRESSED_KEY_BYTES = 65;
const AUTH_SECRET_BYTES = 16;
const SALT_BYTES = 16;
const DEFAULT_VAPID_TTL_SECONDS = 12 * 60 * 60;
const MAX_VAPID_TTL_SECONDS = 24 * 60 * 60;

export interface VapidJwtParams {
  audience: string;
  subject: string;
  privateJwk: JsonWebKey | string;
  expirationSeconds?: number;
}

export interface EncryptWebPushParams {
  payloadText: string;
  p256dhBase64Url: string;
  authBase64Url: string;
}

function toOwnedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const totalLength = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/**
 * Encode raw bytes or an ArrayBuffer into an unpadded base64url string.
 */
export function base64UrlEncode(input: Uint8Array | ArrayBuffer): string {
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input;
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Decode a base64url string into a Uint8Array backed by an ArrayBuffer.
 */
export function base64UrlDecode(input: string): Uint8Array<ArrayBuffer> {
  const trimmed = input.trim();
  if (!trimmed || !BASE64URL_RE.test(trimmed)) {
    throw new Error('Invalid base64url input');
  }

  const unpadded = trimmed.replace(/=+$/, '');
  if (unpadded.length % 4 === 1) {
    throw new Error('Invalid base64url length');
  }

  const padding = '='.repeat((4 - (unpadded.length % 4)) % 4);
  const base64 = (unpadded + padding).replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64);

  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function parsePrivateJwk(privateJwk: JsonWebKey | string): JsonWebKey {
  let parsed: unknown = privateJwk;
  if (typeof privateJwk === 'string') {
    try {
      parsed = JSON.parse(privateJwk);
    } catch {
      throw new Error('Invalid VAPID private JWK JSON');
    }
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('VAPID private JWK must be an object');
  }

  const jwk = parsed as JsonWebKey;
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.d) {
    throw new Error('VAPID private JWK must be an EC P-256 private key');
  }
  return jwk;
}

function normalizeDerIntegerTo32Bytes(slice: Uint8Array): Uint8Array {
  let start = 0;
  while (start < slice.length - 1 && slice[start] === 0x00) {
    start++;
  }
  const stripped = slice.subarray(start);
  if (stripped.length > 32) {
    throw new Error('Invalid ECDSA P-256 signature coordinate length');
  }
  const padded = new Uint8Array(32);
  padded.set(stripped, 32 - stripped.length);
  return padded;
}

function normalizeEcdsaP256Signature(sig: Uint8Array): Uint8Array<ArrayBuffer> {
  // Web Crypto ECDSA returns 64-byte IEEE P1363 (r || s).
  if (sig.byteLength === 64) {
    return toOwnedBytes(sig);
  }

  // Fallback for ASN.1 DER-encoded ECDSA signatures if an implementation ever returns DER.
  if (sig.byteLength >= 8 && sig[0] === 0x30) {
    let offset = 1;
    let seqLen = sig[offset++]!;
    if ((seqLen & 0x80) !== 0) {
      const lenBytes = seqLen & 0x7f;
      if (lenBytes === 0 || lenBytes > 2 || offset + lenBytes > sig.byteLength) {
        throw new Error('Invalid DER ECDSA signature length');
      }
      seqLen = 0;
      for (let i = 0; i < lenBytes; i++) {
        seqLen = (seqLen << 8) | sig[offset++]!;
      }
    }
    if (offset + seqLen !== sig.byteLength) {
      throw new Error('Truncated DER ECDSA signature');
    }
    if (sig[offset++] !== 0x02) {
      throw new Error('Expected DER INTEGER for r');
    }
    const rLen = sig[offset++]!;
    if (offset + rLen > sig.byteLength) {
      throw new Error('Invalid DER r length');
    }
    const rBytes = normalizeDerIntegerTo32Bytes(sig.subarray(offset, offset + rLen));
    offset += rLen;

    if (sig[offset++] !== 0x02) {
      throw new Error('Expected DER INTEGER for s');
    }
    const sLen = sig[offset++]!;
    if (offset + sLen !== sig.byteLength) {
      throw new Error('Invalid DER s length');
    }
    const sBytes = normalizeDerIntegerTo32Bytes(sig.subarray(offset, offset + sLen));
    return concatBytes(rBytes, sBytes);
  }

  throw new Error(`Unexpected ECDSA P-256 signature length: ${sig.byteLength}`);
}

/**
 * Create a compact RFC 8292 VAPID ES256 JWT (`header.payload.signature`).
 */
export async function createVapidJwt(params: VapidJwtParams): Promise<string> {
  const audience = params.audience.trim();
  const subject = params.subject.trim();
  if (!audience) {
    throw new Error('VAPID audience is required');
  }
  const parsedAudience = new URL(audience);
  if (parsedAudience.protocol !== 'https:' && parsedAudience.protocol !== 'http:') {
    throw new Error('VAPID audience must be an HTTP(S) origin');
  }
  if (!subject || (!subject.startsWith('mailto:') && !subject.startsWith('https://'))) {
    throw new Error('VAPID subject must be a mailto: or https:// URI');
  }

  const jwk = parsePrivateJwk(params.privateJwk);
  const ttl = Math.min(
    MAX_VAPID_TTL_SECONDS,
    Math.max(60, Math.floor(params.expirationSeconds ?? DEFAULT_VAPID_TTL_SECONDS))
  );
  const exp = Math.floor(Date.now() / 1000) + ttl;

  const headerEncoded = base64UrlEncode(textEncoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payloadEncoded = base64UrlEncode(
    textEncoder.encode(JSON.stringify({ aud: parsedAudience.origin, exp, sub: subject }))
  );
  const signingInput = `${headerEncoded}.${payloadEncoded}`;

  const signingKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  const rawSignature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    signingKey,
    toOwnedBytes(textEncoder.encode(signingInput))
  );

  const p1363Signature = normalizeEcdsaP256Signature(new Uint8Array(rawSignature));
  return `${signingInput}.${base64UrlEncode(p1363Signature)}`;
}

/**
 * Encrypt a UTF-8 Web Push payload according to RFC 8291 (`aes128gcm`, single record).
 * Output layout: `salt(16) || uint32BE(4096) || uint8(65) || asPub(65) || ciphertext`.
 */
export async function encryptWebPushPayload(
  params: EncryptWebPushParams
): Promise<Uint8Array<ArrayBuffer>> {
  const uaPub = base64UrlDecode(params.p256dhBase64Url);
  if (uaPub.byteLength !== P256_UNCOMPRESSED_KEY_BYTES || uaPub[0] !== 0x04) {
    throw new Error('Subscriber p256dh key must be a 65-byte uncompressed P-256 point');
  }

  const authSecret = base64UrlDecode(params.authBase64Url);
  if (authSecret.byteLength !== AUTH_SECRET_BYTES) {
    throw new Error('Subscriber auth secret must be 16 bytes');
  }

  const plaintext = textEncoder.encode(params.payloadText);
  // Single RFC 8188 record: plaintext + 1-byte delimiter (0x02) + 16-byte GCM tag <= 4096
  const maxPlaintextBytes = RECORD_SIZE - AES_GCM_TAG_BYTES - 1;
  if (plaintext.byteLength > maxPlaintextBytes) {
    throw new Error(`Web Push payload exceeds single-record limit (${maxPlaintextBytes} bytes)`);
  }

  const asKeyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );

  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));
  if (asPub.byteLength !== P256_UNCOMPRESSED_KEY_BYTES || asPub[0] !== 0x04) {
    throw new Error('Generated ephemeral P-256 public key has unexpected format');
  }

  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPub,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const ecdhSecretBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: uaPublicKey },
    asKeyPair.privateKey,
    256
  );

  // RFC 8291 §3.3: PRK_key = HMAC-SHA-256(auth_secret, ecdh_secret)
  // IKM = HMAC-SHA-256(PRK_key, "WebPush: info\0" || ua_public || as_public || 0x01)
  const ecdhHkdfKey = await crypto.subtle.importKey('raw', ecdhSecretBits, 'HKDF', false, [
    'deriveBits',
  ]);
  const keyInfo = concatBytes(WEBPUSH_INFO_PREFIX, uaPub, asPub);
  const ikmBits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: authSecret,
      info: keyInfo,
    },
    ecdhHkdfKey,
    256
  );

  const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(SALT_BYTES)));

  // RFC 8291 §3.4 / RFC 8188 §2.2-2.3: derive 16-byte CEK and 12-byte NONCE
  const ikmHkdfKey = await crypto.subtle.importKey('raw', ikmBits, 'HKDF', false, ['deriveBits']);
  const [cekBits, nonceBits] = await Promise.all([
    crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info: CEK_INFO,
      },
      ikmHkdfKey,
      128
    ),
    crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info: NONCE_INFO,
      },
      ikmHkdfKey,
      96
    ),
  ]);

  const aesKey = await crypto.subtle.importKey('raw', cekBits, { name: 'AES-GCM' }, false, [
    'encrypt',
  ]);
  const paddedPlaintext = concatBytes(plaintext, new Uint8Array([0x02]));
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: new Uint8Array(nonceBits),
      tagLength: 128,
    },
    aesKey,
    paddedPlaintext
  );

  // RFC 8188 header: salt(16) || rs(uint32BE=4096) || idlen(uint8=65) || keyid(65)
  const header = new Uint8Array(new ArrayBuffer(SALT_BYTES + 4 + 1 + P256_UNCOMPRESSED_KEY_BYTES));
  header.set(salt, 0);
  const view = new DataView(header.buffer);
  view.setUint32(SALT_BYTES, RECORD_SIZE, false);
  header[SALT_BYTES + 4] = P256_UNCOMPRESSED_KEY_BYTES;
  header.set(asPub, SALT_BYTES + 5);

  return concatBytes(header, new Uint8Array(ciphertext));
}

function safeRouteId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!SAFE_ROUTE_ID_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Map a notification type and JSONB metadata object safely to an in-app relative route.
 */
export function computePushUrl(type: string, data?: unknown): string {
  const obj =
    typeof data === 'object' && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};

  const expenseId = safeRouteId(obj.expense_id ?? obj.expenseId);
  const groupId = safeRouteId(obj.group_id ?? obj.groupId);
  const friendId = safeRouteId(
    obj.friend_id ?? obj.friendId ?? obj.sender_id ?? obj.senderId ?? obj.user_id ?? obj.userId
  );

  switch (type) {
    case 'expense_added':
    case 'expense_updated':
      if (expenseId) return `/expenses/${expenseId}`;
      if (groupId) return `/groups/${groupId}`;
      return '/notifications';

    case 'expense_deleted':
      return groupId ? `/groups/${groupId}` : '/notifications';

    case 'settlement_proposed':
    case 'settlement_confirmed':
    case 'settlement_rejected':
      return '/settlements';

    case 'friend_request':
      return '/friends';

    case 'friend_accepted':
      return friendId ? `/friends/${friendId}` : '/notifications';

    case 'debt_reminder':
      if (friendId) return `/friends/${friendId}`;
      if (groupId) return `/groups/${groupId}`;
      return '/notifications';

    case 'group_invitation':
    case 'group_member_added':
      return groupId ? `/groups/${groupId}` : '/notifications';

    case 'group_member_removed':
      return '/groups';

    default:
      if (expenseId) return `/expenses/${expenseId}`;
      if (groupId) return `/groups/${groupId}`;
      if (friendId) return `/friends/${friendId}`;
      return '/notifications';
  }
}

/**
 * Decode UTF-8 bytes to string (useful for diagnostics and tests).
 */
export function utf8Decode(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}
