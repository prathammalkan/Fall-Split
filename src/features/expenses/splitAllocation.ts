import { equalSplit, percentageSplit, sharesSplit, unequalSplit } from '../../lib/splits';
import { parseINR } from '../../lib/formatINR';
import type { CoreSplitMethod } from '../../types';

export interface SplitParticipant {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface SplitEditorState {
  method: CoreSplitMethod;
  participantIds: string[];
  multiPayerMode: boolean;
  singlePayerId: string;
  payerAmounts: Record<string, string>;
  unequalAmounts: Record<string, string>;
  percentages: Record<string, string>;
  shareWeights: Record<string, number>;
}

/**
 * Computes integer-paise participant allocations for the current split editor state.
 */
export function computeSplitAllocations(
  totalPaise: number,
  state: SplitEditorState
): {
  shares: Array<{
    userId: string;
    amountPaise: number;
    percentage: number | null;
    shareWeight: number | null;
  }> | null;
  error: string | null;
} {
  if (totalPaise <= 0) return { shares: null, error: null };
  if (state.participantIds.length === 0) {
    return { shares: null, error: 'Select at least one person to split with.' };
  }

  try {
    switch (state.method) {
      case 'equal': {
        const res = equalSplit(totalPaise, state.participantIds);
        return {
          shares: res.allocations.map((a) => ({
            userId: a.userId,
            amountPaise: a.amountPaise,
            percentage: null,
            shareWeight: null,
          })),
          error: null,
        };
      }
      case 'unequal': {
        const assignments = state.participantIds.map((userId) => ({
          userId,
          amountPaise: parseINR(state.unequalAmounts[userId] ?? '0') ?? 0,
        }));
        const res = unequalSplit(totalPaise, assignments);
        return {
          shares: res.allocations.map((a) => ({
            userId: a.userId,
            amountPaise: a.amountPaise,
            percentage: null,
            shareWeight: null,
          })),
          error: null,
        };
      }
      case 'percentage': {
        const assignments = state.participantIds.map((userId) => {
          const parsed = Number.parseFloat(state.percentages[userId] ?? '0');
          return {
            userId,
            percentage: Number.isFinite(parsed) && parsed >= 0 ? parsed : 0,
          };
        });
        const res = percentageSplit(totalPaise, assignments);
        const pctMap = new Map(assignments.map((a) => [a.userId, a.percentage]));
        return {
          shares: res.allocations.map((a) => ({
            userId: a.userId,
            amountPaise: a.amountPaise,
            percentage: pctMap.get(a.userId) ?? 0,
            shareWeight: null,
          })),
          error: null,
        };
      }
      case 'shares': {
        const assignments = state.participantIds.map((userId) => ({
          userId,
          shares: state.shareWeights[userId] ?? 1,
        }));
        const res = sharesSplit(totalPaise, assignments);
        const weightMap = new Map(assignments.map((a) => [a.userId, a.shares]));
        return {
          shares: res.allocations.map((a) => ({
            userId: a.userId,
            amountPaise: a.amountPaise,
            percentage: null,
            shareWeight: weightMap.get(a.userId) ?? 1,
          })),
          error: null,
        };
      }
    }
  } catch (err) {
    return {
      shares: null,
      error: err instanceof Error ? err.message : 'Check split amounts.',
    };
  }
}
