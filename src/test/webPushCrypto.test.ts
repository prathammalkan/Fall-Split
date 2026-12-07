import { describe, expect, it } from 'vitest';
import {
  base64UrlDecode,
  base64UrlEncode,
  computePushUrl,
  createVapidJwt,
  encryptWebPushPayload,
} from '../../supabase/functions/send-web-push/crypto.ts';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function decryptRfc8291Payload(params: {
  encrypted: Uint8Array;
  subscriberPrivateKey: CryptoKey;
  subscriberPublicKeyRaw: Uint8Array<ArrayBuffer>;
  authSecret: Uint8Array<ArrayBuffer>;
}): Promise<string> {
  const { encrypted, subscriberPrivateKey, subscriberPublicKeyRaw, authSecret } = params;
  expect(encrypted.byteLength).toBeGreaterThan(86 + 16);

  const salt = encrypted.slice(0, 16);
  const view = new DataView(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength);
  const recordSize = view.getUint32(16, false);
  const idLen = encrypted[20];

  expect(recordSize).toBe(4096);
  expect(idLen).toBe(65);

  const asPub = encrypted.slice(21, 86);
  expect(asPub[0]).toBe(0x04);
  const ciphertext = encrypted.slice(86);

  const asPublicKey = await globalThis.crypto.subtle.importKey(
    'raw',
    asPub,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const ecdhSecretBits = await globalThis.crypto.subtle.deriveBits(
    { name: 'ECDH', public: asPublicKey },
    subscriberPrivateKey,
    256
  );

  const ecdhHkdfKey = await globalThis.crypto.subtle.importKey(
    'raw',
    ecdhSecretBits,
    'HKDF',
    false,
    ['deriveBits']
  );

  const keyInfo = concatBytes(textEncoder.encode('WebPush: info\0'), subscriberPublicKeyRaw, asPub);

  const ikmBits = await globalThis.crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: authSecret,
      info: keyInfo,
    },
    ecdhHkdfKey,
    256
  );

  const ikmHkdfKey = await globalThis.crypto.subtle.importKey('raw', ikmBits, 'HKDF', false, [
    'deriveBits',
  ]);

  const [cekBits, nonceBits] = await Promise.all([
    globalThis.crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info: textEncoder.encode('Content-Encoding: aes128gcm\0'),
      },
      ikmHkdfKey,
      128
    ),
    globalThis.crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info: textEncoder.encode('Content-Encoding: nonce\0'),
      },
      ikmHkdfKey,
      96
    ),
  ]);

  const cekKey = await globalThis.crypto.subtle.importKey(
    'raw',
    cekBits,
    { name: 'AES-GCM' },
    false,
    ['decrypt']
  );

  const decryptedBuffer = await globalThis.crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: new Uint8Array(nonceBits),
      tagLength: 128,
    },
    cekKey,
    ciphertext
  );

  const padded = new Uint8Array(decryptedBuffer);
  // Strip trailing 0x00 padding (RFC 8188) and assert 0x02 final record delimiter
  let end = padded.byteLength - 1;
  while (end >= 0 && padded[end] === 0x00) {
    end--;
  }
  expect(end).toBeGreaterThanOrEqual(0);
  expect(padded[end]).toBe(0x02);

  return textDecoder.decode(padded.subarray(0, end));
}

describe('webPushCrypto (RFC 8291 / RFC 8292)', () => {
  it('encodes and decodes base64url without padding', () => {
    const sample = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const encoded = base64UrlEncode(sample);
    expect(encoded).not.toContain('=');
    expect(encoded).not.toContain('+');
    expect(encoded).not.toContain('/');
    expect(Array.from(base64UrlDecode(encoded))).toEqual(Array.from(sample));

    expect(() => base64UrlDecode('not valid base64!')).toThrow();
    expect(() => base64UrlDecode('')).toThrow();
  });

  it('creates a valid ES256 VAPID JWT verifiable with Web Crypto P-256 public key', async () => {
    const vapidKeyPair = await globalThis.crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const privateJwk = await globalThis.crypto.subtle.exportKey('jwk', vapidKeyPair.privateKey);

    const beforeSec = Math.floor(Date.now() / 1000);
    const jwt = await createVapidJwt({
      audience: 'https://fcm.googleapis.com',
      subject: 'mailto:alerts@fallsplit.app',
      privateJwk,
    });

    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);

    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    const header = JSON.parse(textDecoder.decode(base64UrlDecode(headerB64))) as {
      typ: string;
      alg: string;
    };
    const payload = JSON.parse(textDecoder.decode(base64UrlDecode(payloadB64))) as {
      aud: string;
      sub: string;
      exp: number;
    };

    expect(header).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(payload.aud).toBe('https://fcm.googleapis.com');
    expect(payload.sub).toBe('mailto:alerts@fallsplit.app');
    expect(payload.exp).toBeGreaterThan(beforeSec);
    expect(payload.exp).toBeLessThanOrEqual(beforeSec + 24 * 60 * 60 + 5);

    const sigBytes = base64UrlDecode(sigB64);
    expect(sigBytes.byteLength).toBe(64);

    const signingInput = concatBytes(textEncoder.encode(`${headerB64}.${payloadB64}`));
    const verified = await globalThis.crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      vapidKeyPair.publicKey,
      sigBytes,
      signingInput
    );
    expect(verified).toBe(true);

    // Tampering payload invalidates signature
    const tamperedInput = concatBytes(
      textEncoder.encode(
        `${headerB64}.${base64UrlEncode(textEncoder.encode('{"aud":"https://evil.example"}'))}`
      )
    );
    const tamperedVerified = await globalThis.crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      vapidKeyPair.publicKey,
      sigBytes,
      tamperedInput
    );
    expect(tamperedVerified).toBe(false);
  });

  it('rejects invalid VAPID JWT inputs', async () => {
    const kp = await globalThis.crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const privateJwk = await globalThis.crypto.subtle.exportKey('jwk', kp.privateKey);

    await expect(
      createVapidJwt({
        audience: 'ftp://invalid.example',
        subject: 'mailto:alerts@fallsplit.app',
        privateJwk,
      })
    ).rejects.toThrow();

    await expect(
      createVapidJwt({
        audience: 'https://fcm.googleapis.com',
        subject: 'invalid-subject',
        privateJwk,
      })
    ).rejects.toThrow();
  });

  it('encrypts Web Push payload with RFC 8291 aes128gcm and decrypts back to exact JSON', async () => {
    const subscriberKeyPair = await globalThis.crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits']
    );
    const uaPubRaw = new Uint8Array(
      await globalThis.crypto.subtle.exportKey('raw', subscriberKeyPair.publicKey)
    );
    const authSecret = globalThis.crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));

    const originalPayload = {
      title: 'Dinner split added',
      body: 'Ananya added ₹1,250.50 for "Team Dinner 🍕"',
      url: '/expenses/exp-123',
      tag: 'notification-1',
    };
    const payloadText = JSON.stringify(originalPayload);

    const encrypted = await encryptWebPushPayload({
      payloadText,
      p256dhBase64Url: base64UrlEncode(uaPubRaw),
      authBase64Url: base64UrlEncode(authSecret),
    });

    const decryptedText = await decryptRfc8291Payload({
      encrypted,
      subscriberPrivateKey: subscriberKeyPair.privateKey,
      subscriberPublicKeyRaw: uaPubRaw,
      authSecret,
    });

    expect(decryptedText).toBe(payloadText);
    expect(JSON.parse(decryptedText)).toEqual(originalPayload);

    // Ephemeral sender keys & salt should differ between encryptions
    const encrypted2 = await encryptWebPushPayload({
      payloadText,
      p256dhBase64Url: base64UrlEncode(uaPubRaw),
      authBase64Url: base64UrlEncode(authSecret),
    });
    expect(base64UrlEncode(encrypted.slice(0, 16))).not.toBe(
      base64UrlEncode(encrypted2.slice(0, 16))
    );
    expect(base64UrlEncode(encrypted.slice(21, 86))).not.toBe(
      base64UrlEncode(encrypted2.slice(21, 86))
    );
  });

  it('rejects malformed subscriber keys or oversized payloads', async () => {
    const validKey = new Uint8Array(65);
    validKey[0] = 0x04;
    const validAuth = new Uint8Array(16);

    await expect(
      encryptWebPushPayload({
        payloadText: 'hello',
        p256dhBase64Url: base64UrlEncode(new Uint8Array(32)),
        authBase64Url: base64UrlEncode(validAuth),
      })
    ).rejects.toThrow();

    await expect(
      encryptWebPushPayload({
        payloadText: 'hello',
        p256dhBase64Url: base64UrlEncode(validKey),
        authBase64Url: base64UrlEncode(new Uint8Array(8)),
      })
    ).rejects.toThrow();

    await expect(
      encryptWebPushPayload({
        payloadText: 'x'.repeat(4100),
        p256dhBase64Url: base64UrlEncode(validKey),
        authBase64Url: base64UrlEncode(validAuth),
      })
    ).rejects.toThrow();
  });

  it('maps notification types and metadata safely to relative push URLs', () => {
    expect(computePushUrl('expense_added', { expense_id: 'exp-123' })).toBe('/expenses/exp-123');
    expect(computePushUrl('expense_updated', { expenseId: 'exp_456', group_id: 'grp-1' })).toBe(
      '/expenses/exp_456'
    );
    expect(computePushUrl('expense_added', { group_id: 'grp-1' })).toBe('/groups/grp-1');
    expect(computePushUrl('expense_added', null)).toBe('/notifications');

    expect(computePushUrl('settlement_proposed', { settlement_id: 'set-1' })).toBe('/settlements');
    expect(computePushUrl('settlement_confirmed', {})).toBe('/settlements');
    expect(computePushUrl('settlement_rejected', { friend_id: 'usr-1' })).toBe('/settlements');

    expect(computePushUrl('friend_request', { sender_id: 'usr-2' })).toBe('/friends');
    expect(computePushUrl('friend_accepted', { friend_id: 'usr-3' })).toBe('/friends/usr-3');
    expect(computePushUrl('friend_accepted', {})).toBe('/notifications');

    expect(computePushUrl('debt_reminder', { sender_id: 'usr-4', group_id: 'grp-2' })).toBe(
      '/friends/usr-4'
    );
    expect(computePushUrl('debt_reminder', { group_id: 'grp-2' })).toBe('/groups/grp-2');
    expect(computePushUrl('debt_reminder', null)).toBe('/notifications');
    expect(computePushUrl('group_member_added', { group_id: 'grp-3' })).toBe('/groups/grp-3');
    expect(computePushUrl('group_member_removed', { group_id: 'grp-3' })).toBe('/groups');

    // Unsafe IDs must never inject paths, protocols, or query strings
    expect(computePushUrl('expense_added', { expense_id: '../admin' })).toBe('/notifications');
    expect(computePushUrl('friend_request', { friend_id: '//evil.com' })).toBe('/friends');
    expect(computePushUrl('friend_accepted', { friend_id: '//evil.com' })).toBe('/notifications');
    expect(computePushUrl('expense_updated', { expense_id: 'abc?x=1' })).toBe('/notifications');
  });
});
