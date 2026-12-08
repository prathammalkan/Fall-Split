/**
 * rateLimiting.test.ts
 *
 * Verifies on-device rate-limit configurations for search, mutations, and auth.
 */

import { describe, expect, it } from 'vitest';
import { RATE_LIMITS } from '../lib/rateLimiter';

describe('Rate limiting — application-level policies', () => {
  it('configures conservative on-device limits across search, mutations, and auth', () => {
    expect(RATE_LIMITS.usernameSearch.maxRequests).toBeLessThanOrEqual(15);
    expect(RATE_LIMITS.friendRequest.maxRequests).toBeLessThanOrEqual(10);
    expect(RATE_LIMITS.inviteGenerate.maxRequests).toBeLessThanOrEqual(10);
    expect(RATE_LIMITS.groupCreate.maxRequests).toBeLessThanOrEqual(10);
    expect(RATE_LIMITS.expenseCreate.maxRequests).toBeLessThanOrEqual(15);
    expect(RATE_LIMITS.settlementPropose.maxRequests).toBeLessThanOrEqual(10);
    expect(RATE_LIMITS.authSignIn.maxRequests).toBe(5);
    expect(RATE_LIMITS.authMagicLink.windowMs).toBe(60_000);
    expect(RATE_LIMITS.authPasswordReset.windowMs).toBe(60_000);
  });
});
