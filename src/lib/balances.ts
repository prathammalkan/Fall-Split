/**
 * Fall Split — Balance calculations
 *
 * Sign convention:
 *   positive net_balance → user is owed money (others owe them)
 *   negative net_balance → user owes money
 *   zero                 → settled
 *
 * Balances are DERIVED from ledger records (expenses + settlements).
 * They are never stored independently to avoid drift.
 */

import type { PairBalance, SimplifiedDebt } from '../types';

export interface RawLedgerEntry {
  payerUserId: string;
  participantUserId: string;
  amountPaise: number; // what participant owes payer for this expense
  groupId?: string | null;
}

export interface SettledEntry {
  payerUserId: string; // person who paid
  recipientUserId: string; // person who received
  amountPaise: number;
  groupId?: string | null;
}

export function allocateExpensePayerShares(
  shares: { userId: string; amountPaise: number }[],
  payers: { userId: string; amountPaise: number }[]
): { payerUserId: string; participantUserId: string; amountPaise: number }[] {
  const validateUniqueAmounts = (
    entries: { userId: string; amountPaise: number }[],
    label: string
  ) => {
    const ids = new Set<string>();
    for (const entry of entries) {
      if (ids.has(entry.userId)) throw new Error(`${label} IDs must be unique`);
      ids.add(entry.userId);
      if (!Number.isSafeInteger(entry.amountPaise) || entry.amountPaise < 0) {
        throw new Error(`${label} amounts must be non-negative safe integers`);
      }
    }
  };

  validateUniqueAmounts(shares, 'Participant');
  validateUniqueAmounts(payers, 'Payer');
  if (shares.length === 0 || payers.length === 0) {
    throw new Error('An expense requires at least one participant and payer');
  }

  const totalShare = shares.reduce((sum, item) => sum + BigInt(item.amountPaise), 0n);
  const totalPaid = payers.reduce((sum, item) => sum + BigInt(item.amountPaise), 0n);
  if (totalShare <= 0n || totalShare !== totalPaid) {
    throw new Error('Payer totals must equal participant shares');
  }

  const orderedShares = [...shares].sort((a, b) =>
    a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0
  );
  const orderedPayers = [...payers].sort((a, b) =>
    a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0
  );
  const shareCount = orderedShares.length;
  const payerCount = orderedPayers.length;
  const base = Array.from({ length: shareCount }, () => Array<bigint>(payerCount).fill(0n));
  const remainders = Array.from({ length: shareCount }, () => Array<bigint>(payerCount).fill(0n));
  const selected = Array.from({ length: shareCount }, () => Array<boolean>(payerCount).fill(false));
  const rowNeeds = Array<number>(shareCount).fill(0);
  const columnNeeds = Array<number>(payerCount).fill(0);
  for (let row = 0; row < shareCount; row++) {
    let rowBase = 0n;
    for (let column = 0; column < payerCount; column++) {
      const numerator =
        BigInt(orderedShares[row]!.amountPaise) * BigInt(orderedPayers[column]!.amountPaise);
      base[row]![column] = numerator / totalPaid;
      remainders[row]![column] = numerator % totalPaid;
      rowBase += base[row]![column]!;
    }
    rowNeeds[row] = Number(BigInt(orderedShares[row]!.amountPaise) - rowBase);
  }

  for (let column = 0; column < payerCount; column++) {
    const columnBase = base.reduce((sum, row) => sum + row[column]!, 0n);
    columnNeeds[column] = Number(BigInt(orderedPayers[column]!.amountPaise) - columnBase);
  }

  for (let startRow = 0; startRow < shareCount; startRow++) {
    while (rowNeeds[startRow]! > 0) {
      const nodeCount = shareCount + payerCount;
      const parent = Array<number>(nodeCount).fill(-1);
      const queue = [startRow];
      parent[startRow] = startRow;
      let head = 0;
      let endpoint = -1;

      while (head < queue.length && endpoint === -1) {
        const node = queue[head++]!;
        if (node < shareCount) {
          const candidateColumns = Array.from({ length: payerCount }, (_, index) => index)
            .filter((column) => remainders[node]![column]! > 0n && !selected[node]![column])
            .sort((a, b) => {
              const left = remainders[node]![a]!;
              const right = remainders[node]![b]!;
              if (left !== right) return left > right ? -1 : 1;
              const leftId = orderedPayers[a]!.userId;
              const rightId = orderedPayers[b]!.userId;
              return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
            });
          for (const column of candidateColumns) {
            const columnNode = shareCount + column;
            if (parent[columnNode] !== -1) continue;
            parent[columnNode] = node;
            queue.push(columnNode);
            if (columnNeeds[column]! > 0) {
              endpoint = columnNode;
              break;
            }
          }
        } else {
          const column = node - shareCount;
          for (let row = 0; row < shareCount; row++) {
            if (!selected[row]![column] || parent[row] !== -1) continue;
            parent[row] = node;
            queue.push(row);
          }
        }
      }

      if (endpoint === -1) throw new Error('Could not reconcile integer-paise expense allocation');

      let columnNode = endpoint;
      while (true) {
        const rowNode = parent[columnNode]!;
        const column = columnNode - shareCount;
        selected[rowNode]![column] = true;
        if (rowNode === startRow) break;
        const previousColumnNode = parent[rowNode]!;
        selected[rowNode]![previousColumnNode - shareCount] = false;
        columnNode = previousColumnNode;
      }

      rowNeeds[startRow] = rowNeeds[startRow]! - 1;
      const endpointColumn = endpoint - shareCount;
      columnNeeds[endpointColumn] = columnNeeds[endpointColumn]! - 1;
    }
  }

  if (columnNeeds.some((amount) => amount !== 0)) {
    throw new Error('Could not reconcile payer totals to participant shares');
  }

  return orderedShares.flatMap((share, row) =>
    orderedPayers.map((payer, column) => ({
      payerUserId: payer.userId,
      participantUserId: share.userId,
      amountPaise: Number(base[row]![column]! + (selected[row]![column] ? 1n : 0n)),
    }))
  );
}

/**
 * Calculate pair balances from ledger entries and settlements.
 * Returns a map: "userA:userB" → net paise (positive = userA is owed by userB)
 *
 * This is O(n) and should be called server-side or with pre-fetched data.
 */
export function calculatePairBalances(
  ledgerEntries: RawLedgerEntry[],
  settlements: SettledEntry[],
  groupId?: string | null
): PairBalance[] {
  // Map key: `${min(a,b)}:${max(a,b)}` → net paise from smaller-id perspective
  const pairMap = new Map<string, { userA: string; userB: string; netPaise: number }>();

  function getPairKey(a: string, b: string): string {
    return a < b ? `${a}:${b}` : `${b}:${a}`;
  }

  function getOrCreate(a: string, b: string) {
    const key = getPairKey(a, b);
    if (!pairMap.has(key)) {
      const userA = a < b ? a : b;
      const userB = a < b ? b : a;
      pairMap.set(key, { userA, userB, netPaise: 0 });
    }
    return pairMap.get(key)!;
  }

  // Process ledger entries (expense shares)
  // participant owes payer → payer's balance increases, participant's decreases
  for (const entry of ledgerEntries) {
    if (!Number.isSafeInteger(entry.amountPaise)) {
      throw new Error(
        `calculatePairBalances: ledger entry amountPaise must be a safe integer, got ${entry.amountPaise}`
      );
    }
    if (entry.payerUserId === entry.participantUserId) continue; // skip self
    if (groupId !== undefined && entry.groupId !== groupId) continue;

    const pair = getOrCreate(entry.payerUserId, entry.participantUserId);
    // If payer is userA: payer is owed → positive
    const sign = pair.userA === entry.payerUserId ? 1 : -1;
    const nextNet = pair.netPaise + sign * entry.amountPaise;
    if (!Number.isSafeInteger(nextNet)) {
      throw new Error('calculatePairBalances: pair balance exceeds safe integer paise range');
    }
    pair.netPaise = nextNet;
  }

  // Process confirmed settlements
  // settlement: payer paid recipient → reduces recipient's debt to payer
  for (const s of settlements) {
    if (!Number.isSafeInteger(s.amountPaise)) {
      throw new Error(
        `calculatePairBalances: settlement amountPaise must be a safe integer, got ${s.amountPaise}`
      );
    }
    if (s.payerUserId === s.recipientUserId) continue;
    if (groupId !== undefined && s.groupId !== groupId) continue;

    const pair = getOrCreate(s.payerUserId, s.recipientUserId);
    // B (payer/debtor) pays A (recipient/creditor):
    // A was owed → now owed less → netPaise for userA decreases.
    // When userA === recipient: sign = -1 (reduces what userA is owed)
    // When userA === payer:     sign = +1 (reduces what userA owes, i.e. increases their net)
    const sign = pair.userA === s.recipientUserId ? -1 : 1;
    const nextNet = pair.netPaise + sign * s.amountPaise;
    if (!Number.isSafeInteger(nextNet)) {
      throw new Error('calculatePairBalances: pair balance exceeds safe integer paise range');
    }
    pair.netPaise = nextNet;
  }

  // Convert to PairBalance array from each user's perspective
  const results: PairBalance[] = [];
  for (const [, pair] of pairMap) {
    if (pair.netPaise === 0) continue; // settled pair, omit
    if (!Number.isSafeInteger(pair.netPaise) || !Number.isSafeInteger(-pair.netPaise)) {
      throw new Error('calculatePairBalances: pair balance exceeds safe integer paise range');
    }
    results.push({
      userId: pair.userA,
      otherUserId: pair.userB,
      netPaise: pair.netPaise, // positive = userA is owed
      groupId,
    });
    results.push({
      userId: pair.userB,
      otherUserId: pair.userA,
      netPaise: -pair.netPaise, // flip sign for userB
      groupId,
    });
  }

  return results;
}

interface BalanceNode {
  userId: string;
  netPaise: number;
}

interface HeapNode {
  userId: string;
  amount: number;
}

class MaxHeap {
  private data: HeapNode[] = [];

  get size(): number {
    return this.data.length;
  }

  push(node: HeapNode): void {
    this.data.push(node);
    this.bubbleUp(this.data.length - 1);
  }

  pop(): HeapNode | undefined {
    if (this.data.length === 0) return undefined;
    const top = this.data[0]!;
    const last = this.data.pop()!;
    if (this.data.length > 0) {
      this.data[0] = last;
      this.sinkDown(0);
    }
    return top;
  }

  private hasHigherPriority(a: HeapNode, b: HeapNode): boolean {
    if (a.amount !== b.amount) return a.amount > b.amount;
    return a.userId < b.userId;
  }

  private bubbleUp(index: number): void {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.hasHigherPriority(this.data[i]!, this.data[parent]!)) {
        const tmp = this.data[i]!;
        this.data[i] = this.data[parent]!;
        this.data[parent] = tmp;
        i = parent;
      } else {
        break;
      }
    }
  }

  private sinkDown(index: number): void {
    let i = index;
    const n = this.data.length;
    while (true) {
      const left = (i << 1) + 1;
      const right = left + 1;
      let best = i;
      if (left < n && this.hasHigherPriority(this.data[left]!, this.data[best]!)) {
        best = left;
      }
      if (right < n && this.hasHigherPriority(this.data[right]!, this.data[best]!)) {
        best = right;
      }
      if (best === i) break;
      const tmp = this.data[i]!;
      this.data[i] = this.data[best]!;
      this.data[best] = tmp;
      i = best;
    }
  }
}

function settleWithMaxHeap(nodes: BalanceNode[], out: SimplifiedDebt[]): void {
  const creditors = new MaxHeap();
  const debtors = new MaxHeap();

  for (const node of nodes) {
    if (node.netPaise > 0) {
      creditors.push({ userId: node.userId, amount: node.netPaise });
    } else if (node.netPaise < 0) {
      debtors.push({ userId: node.userId, amount: -node.netPaise });
    }
  }

  while (creditors.size > 0 && debtors.size > 0) {
    const creditor = creditors.pop()!;
    const debtor = debtors.pop()!;
    const amount = Math.min(creditor.amount, debtor.amount);

    out.push({
      fromUserId: debtor.userId,
      toUserId: creditor.userId,
      amountPaise: amount,
    });

    if (creditor.amount > amount) {
      creditors.push({ userId: creditor.userId, amount: creditor.amount - amount });
    }
    if (debtor.amount > amount) {
      debtors.push({ userId: debtor.userId, amount: debtor.amount - amount });
    }
  }
}

/**
 * Simplify debts to minimize the number of transactions.
 *
 * 1. Validates every netPaise is a safe integer and BigInt sum === 0n.
 * 2. Cancels exact +v/-v pairs deterministically.
 * 3. For n <= 16 remaining non-zero balances, runs exact O(n * 2^n) bitmask DP
 *    to partition into the maximum number of minimal zero-sum components, settling
 *    each component C in |C| - 1 transfers.
 * 4. For n > 16, settles remaining balances using a dynamic max-heap.
 */
export function simplifyDebts(balances: { userId: string; netPaise: number }[]): SimplifiedDebt[] {
  if (balances.length === 0) {
    return [];
  }

  let total = 0n;
  const seen = new Set<string>();
  for (const b of balances) {
    if (typeof b.userId !== 'string' || b.userId.trim() === '' || seen.has(b.userId)) {
      throw new Error('simplifyDebts: userId must be unique and non-empty');
    }
    seen.add(b.userId);
    if (typeof b.netPaise !== 'number' || !Number.isSafeInteger(b.netPaise)) {
      throw new Error(
        `simplifyDebts: netPaise must be a safe integer for ${b.userId}, got ${b.netPaise}`
      );
    }
    total += BigInt(b.netPaise);
  }
  if (total !== 0n) {
    throw new Error(`simplifyDebts: balances don't sum to zero (sum = ${total.toString()})`);
  }

  const creditors: BalanceNode[] = [];
  const debtors: BalanceNode[] = [];
  for (const b of balances) {
    if (b.netPaise > 0) creditors.push({ userId: b.userId, netPaise: b.netPaise });
    else if (b.netPaise < 0) debtors.push({ userId: b.userId, netPaise: b.netPaise });
  }

  const byAmountDescThenUserId = (a: BalanceNode, b: BalanceNode) => {
    const absDiff = Math.abs(b.netPaise) - Math.abs(a.netPaise);
    if (absDiff !== 0) return absDiff;
    return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
  };
  creditors.sort(byAmountDescThenUserId);
  debtors.sort(byAmountDescThenUserId);

  const debtorBuckets = new Map<number, BalanceNode[]>();
  for (const d of debtors) {
    const amount = -d.netPaise;
    const bucket = debtorBuckets.get(amount);
    if (bucket) bucket.push(d);
    else debtorBuckets.set(amount, [d]);
  }

  const result: SimplifiedDebt[] = [];
  const remainingCreditors: BalanceNode[] = [];
  const matchedDebtorIndices = new Map<number, number>();

  for (const c of creditors) {
    const bucket = debtorBuckets.get(c.netPaise);
    const nextIdx = matchedDebtorIndices.get(c.netPaise) ?? 0;
    if (bucket && nextIdx < bucket.length) {
      const d = bucket[nextIdx]!;
      matchedDebtorIndices.set(c.netPaise, nextIdx + 1);
      result.push({
        fromUserId: d.userId,
        toUserId: c.userId,
        amountPaise: c.netPaise,
      });
    } else {
      remainingCreditors.push(c);
    }
  }

  const remainingDebtors: BalanceNode[] = [];
  for (const [amount, bucket] of debtorBuckets) {
    const startIdx = matchedDebtorIndices.get(amount) ?? 0;
    for (let i = startIdx; i < bucket.length; i++) {
      remainingDebtors.push(bucket[i]!);
    }
  }

  const remaining = [...remainingCreditors, ...remainingDebtors].sort(byAmountDescThenUserId);
  if (remaining.length === 0) {
    return result;
  }

  if (remaining.length <= 16) {
    const n = remaining.length;
    const totalMasks = 1 << n;
    const vals = remaining.map((node) => BigInt(node.netPaise));
    const subsetSum = new Array<bigint>(totalMasks).fill(0n);
    const dp = new Int8Array(totalMasks);
    const parentItem = new Uint8Array(totalMasks);

    for (let mask = 1; mask < totalMasks; mask++) {
      const lsb = mask & -mask;
      const bitIndex = Math.clz32(lsb) ^ 31;
      subsetSum[mask] = subsetSum[mask ^ lsb]! + vals[bitIndex]!;

      let bestCount = -1;
      let bestItem = 0;
      for (let i = 0; i < n; i++) {
        if ((mask & (1 << i)) === 0) continue;
        const prevMask = mask ^ (1 << i);
        const candidate = dp[prevMask]!;
        if (candidate > bestCount) {
          bestCount = candidate;
          bestItem = i;
        }
      }
      dp[mask] = bestCount + (subsetSum[mask] === 0n ? 1 : 0);
      parentItem[mask] = bestItem;
    }

    const components: BalanceNode[][] = [];
    let mask = totalMasks - 1;
    let currentComponent: BalanceNode[] = [];
    while (mask > 0) {
      if (subsetSum[mask] === 0n && currentComponent.length > 0) {
        components.push(currentComponent);
        currentComponent = [];
      }
      const itemIndex = parentItem[mask]!;
      currentComponent.push(remaining[itemIndex]!);
      mask ^= 1 << itemIndex;
    }
    if (currentComponent.length > 0) {
      components.push(currentComponent);
    }

    for (const component of components) {
      settleWithMaxHeap(component, result);
    }
    return result;
  }

  settleWithMaxHeap(remaining, result);
  return result;
}

/**
 * Calculate a user's aggregate balance from pair balances
 */
export function aggregateBalance(
  pairBalances: PairBalance[],
  userId: string
): {
  netPaise: number;
  owedToPaise: number;
  owingPaise: number;
} {
  let owedToPaise = 0;
  let owingPaise = 0;

  for (const pb of pairBalances) {
    if (pb.userId !== userId) continue;
    if (pb.netPaise > 0) owedToPaise += pb.netPaise;
    else if (pb.netPaise < 0) owingPaise += -pb.netPaise;
  }

  return {
    netPaise: owedToPaise - owingPaise,
    owedToPaise,
    owingPaise,
  };
}
