export interface AccountDeletionResult {
  error: Error | null;
  partialFailure?: boolean;
}

export interface AccountDeletionOperations {
  anonymizeProfile: () => Promise<AccountDeletionResult>;
  deleteAuthUser: () => Promise<AccountDeletionResult>;
  signOut: () => Promise<AccountDeletionResult>;
}

function normalizeError(error: unknown, fallback: string): Error {
  return error instanceof Error ? error : new Error(fallback);
}

export async function completeAccountDeletion(
  operations: AccountDeletionOperations
): Promise<AccountDeletionResult> {
  let anonymizeResult: AccountDeletionResult;
  try {
    anonymizeResult = await operations.anonymizeProfile();
  } catch (error) {
    return { error: normalizeError(error, 'Account anonymization failed') };
  }
  if (anonymizeResult.error) return anonymizeResult;

  let deletionError: Error | null;
  try {
    deletionError = (await operations.deleteAuthUser()).error;
  } catch (error) {
    deletionError = normalizeError(error, 'Auth-user deletion failed');
  }

  if (deletionError) {
    return {
      error: new Error(
        `Profile data was anonymized, but account deletion could not be completed: ${deletionError.message}.`
      ),
      partialFailure: true,
    };
  }

  let signOutError: Error | null;
  try {
    signOutError = (await operations.signOut()).error;
  } catch (error) {
    signOutError = normalizeError(error, 'Sign-out failed');
  }

  if (signOutError) {
    return {
      error: new Error(
        `Auth-user deletion completed, but sign-out failed: ${signOutError.message}.`
      ),
      partialFailure: true,
    };
  }

  return { error: null };
}
