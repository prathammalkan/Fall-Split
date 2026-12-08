import { describe, expect, it, vi } from 'vitest';
import { completeAccountDeletion } from './accountDeletion';

describe('completeAccountDeletion', () => {
  it('reports partial completion and stops before sign-out when Auth deletion fails', async () => {
    const signOut = vi.fn().mockResolvedValue({ error: null });
    const result = await completeAccountDeletion({
      anonymizeProfile: vi.fn().mockResolvedValue({ error: null }),
      deleteAuthUser: vi.fn().mockResolvedValue({ error: new Error('delete failed') }),
      signOut,
    });

    expect(result.error?.message).toContain('account deletion could not be completed');
    expect(result.partialFailure).toBe(true);
    expect(signOut).not.toHaveBeenCalled();
  });

  it('stops before Auth deletion when profile anonymization fails', async () => {
    const deleteAuthUser = vi.fn();
    const result = await completeAccountDeletion({
      anonymizeProfile: vi.fn().mockResolvedValue({ error: new Error('anonymize failed') }),
      deleteAuthUser,
      signOut: vi.fn(),
    });

    expect(result.error?.message).toBe('anonymize failed');
    expect(result.partialFailure).toBeUndefined();
    expect(deleteAuthUser).not.toHaveBeenCalled();
  });

  it('reports partial completion when local sign-out fails after Auth deletion', async () => {
    const result = await completeAccountDeletion({
      anonymizeProfile: vi.fn().mockResolvedValue({ error: null }),
      deleteAuthUser: vi.fn().mockResolvedValue({ error: null }),
      signOut: vi.fn().mockResolvedValue({ error: new Error('sign-out failed') }),
    });

    expect(result.error?.message).toContain('Auth-user deletion completed');
    expect(result.partialFailure).toBe(true);
  });

  it('reports success after anonymization, Auth deletion, and sign-out succeed', async () => {
    const result = await completeAccountDeletion({
      anonymizeProfile: vi.fn().mockResolvedValue({ error: null }),
      deleteAuthUser: vi.fn().mockResolvedValue({ error: null }),
      signOut: vi.fn().mockResolvedValue({ error: null }),
    });

    expect(result).toEqual({ error: null });
  });
});
