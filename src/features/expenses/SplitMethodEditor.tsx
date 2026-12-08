import { useMemo } from 'react';
import Decimal from 'decimal.js';
import { Check, Minus, Plus } from 'lucide-react';
import { Avatar } from '../../components/ui/Avatar';
import { formatINR, parseINR } from '../../lib/formatINR';
import { equalSplit, sumPercentagesDecimal } from '../../lib/splits';
import type { CoreSplitMethod } from '../../types';
import {
  computeSplitAllocations,
  type SplitEditorState,
  type SplitParticipant,
} from './splitAllocation';

const SPLIT_METHODS: Array<{ id: CoreSplitMethod; label: string }> = [
  { id: 'equal', label: 'Equal' },
  { id: 'unequal', label: 'Exact' },
  { id: 'percentage', label: '%' },
  { id: 'shares', label: 'Shares' },
];

interface SplitMethodEditorProps {
  participants: SplitParticipant[];
  totalPaise: number;
  state: SplitEditorState;
  onChange: (next: SplitEditorState) => void;
}

/**
 * Clean payer & split-method editor supporting Equal, Exact, Percentages, and Shares.
 */
export function SplitMethodEditor({
  participants,
  totalPaise,
  state,
  onChange,
}: SplitMethodEditorProps) {
  const activeSet = useMemo(() => new Set(state.participantIds), [state.participantIds]);
  const participantMap = useMemo(
    () => new Map(participants.map((p) => [p.userId, p])),
    [participants]
  );

  const preview = useMemo(() => computeSplitAllocations(totalPaise, state), [state, totalPaise]);

  const previewByUser = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of preview.shares ?? []) {
      map.set(s.userId, s.amountPaise);
    }
    return map;
  }, [preview.shares]);

  const unequalTotalPaise = useMemo(
    () =>
      state.participantIds.reduce(
        (sum, id) => sum + (parseINR(state.unequalAmounts[id] ?? '0') ?? 0),
        0
      ),
    [state.participantIds, state.unequalAmounts]
  );

  const percentageTotal = useMemo(
    () =>
      sumPercentagesDecimal(
        state.participantIds.map((id) => {
          const parsed = Number.parseFloat(state.percentages[id] ?? '0');
          return Number.isFinite(parsed) ? parsed : 0;
        })
      ),
    [state.participantIds, state.percentages]
  );

  const payerTotalPaise = useMemo(
    () =>
      participants.reduce(
        (sum, p) => sum + (parseINR(state.payerAmounts[p.userId] ?? '0') ?? 0),
        0
      ),
    [participants, state.payerAmounts]
  );

  const toggleParticipant = (userId: string) => {
    const nextIds = activeSet.has(userId)
      ? state.participantIds.filter((id) => id !== userId)
      : [...state.participantIds, userId];
    onChange({ ...state, participantIds: nextIds });
  };

  const splitPayersEvenly = () => {
    if (totalPaise <= 0 || state.participantIds.length === 0) return;
    const eq = equalSplit(totalPaise, state.participantIds).allocations;
    const nextPayerAmounts: Record<string, string> = {};
    for (const alloc of eq) {
      nextPayerAmounts[alloc.userId] = (alloc.amountPaise / 100).toFixed(2);
    }
    onChange({ ...state, multiPayerMode: true, payerAmounts: nextPayerAmounts });
  };

  const fillRemainingPercentage = () => {
    if (state.participantIds.length === 0) return;
    const current = sumPercentagesDecimal(
      state.participantIds.map((id) => Number.parseFloat(state.percentages[id] ?? '0') || 0)
    );
    const remaining = new Decimal(100)
      .minus(current.toString())
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (remaining.lte(0)) return;
    const targetId =
      state.participantIds.find((id) => !(Number.parseFloat(state.percentages[id] ?? '0') > 0)) ??
      state.participantIds[state.participantIds.length - 1]!;
    const currentTarget = Number.parseFloat(state.percentages[targetId] ?? '0') || 0;
    const updated = new Decimal(currentTarget)
      .plus(remaining)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
      .toNumber();
    onChange({
      ...state,
      percentages: { ...state.percentages, [targetId]: String(updated) },
    });
  };

  if (participants.length === 0) return null;

  return (
    <div className="space-y-5">
      {/* Paid by */}
      <div>
        <div className="mb-2 flex items-center justify-between">
          <span className="field-label !mb-0">Paid by</span>
          {participants.length > 1 && (
            <button
              type="button"
              onClick={() => onChange({ ...state, multiPayerMode: !state.multiPayerMode })}
              className="text-xs font-medium text-[rgb(var(--color-accent))]"
            >
              {state.multiPayerMode ? 'Single payer' : 'Multiple payers'}
            </button>
          )}
        </div>

        {!state.multiPayerMode ? (
          <div className="flex flex-wrap gap-2">
            {participants.map((person) => {
              const selected = state.singlePayerId === person.userId;
              return (
                <button
                  key={person.userId}
                  type="button"
                  onClick={() => onChange({ ...state, singlePayerId: person.userId })}
                  aria-pressed={selected}
                  className={`chip cursor-pointer gap-2 py-1.5 pr-3 pl-1.5 text-xs font-medium ${
                    selected
                      ? 'text-primary border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.12)]'
                      : ''
                  }`}
                >
                  <Avatar src={person.avatarUrl} name={person.displayName} size={22} />
                  <span>{person.displayName}</span>
                  {selected && <Check size={12} className="text-[rgb(var(--color-accent))]" />}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]">
            {participants.map((person) => (
              <div
                key={person.userId}
                className="flex items-center justify-between gap-3 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <Avatar src={person.avatarUrl} name={person.displayName} size={28} />
                  <span className="text-primary truncate text-sm">{person.displayName}</span>
                </div>
                <div className="relative w-28">
                  <span className="text-muted pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-xs">
                    ₹
                  </span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={state.payerAmounts[person.userId] ?? ''}
                    onChange={(event) =>
                      onChange({
                        ...state,
                        payerAmounts: {
                          ...state.payerAmounts,
                          [person.userId]: event.target.value,
                        },
                      })
                    }
                    placeholder="0.00"
                    aria-label={`Amount paid by ${person.displayName}`}
                    className="input py-1.5 pr-2.5 pl-6 text-right text-sm tabular-nums"
                  />
                </div>
              </div>
            ))}
            <div className="flex items-center justify-between px-3.5 py-2 text-xs">
              <button
                type="button"
                onClick={splitPayersEvenly}
                className="font-medium text-[rgb(var(--color-accent))]"
              >
                Split payers evenly
              </button>
              <span
                className={`font-medium tabular-nums ${
                  totalPaise > 0 && payerTotalPaise === totalPaise ? 'text-positive' : 'text-muted'
                }`}
              >
                {formatINR(payerTotalPaise)} / {formatINR(totalPaise)}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Split method selector */}
      <div>
        <span className="field-label">Split</span>
        <div className="segmented mb-3 grid-cols-4" role="tablist" aria-label="Split method">
          {SPLIT_METHODS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={state.method === item.id}
              onClick={() => onChange({ ...state, method: item.id })}
              className={`segmented-item text-xs ${
                state.method === item.id ? 'segmented-item-active' : 'text-secondary'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {/* Participant checklist + method-specific inputs */}
        <div className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]">
          {participants.map((person) => {
            const included = activeSet.has(person.userId);
            const computedPaise = previewByUser.get(person.userId);
            const weight = state.shareWeights[person.userId] ?? 1;

            return (
              <div
                key={person.userId}
                className="flex items-center justify-between gap-3 px-3.5 py-2.5"
              >
                <button
                  type="button"
                  onClick={() => toggleParticipant(person.userId)}
                  aria-pressed={included}
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                >
                  <span
                    className={`flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-md border transition-colors ${
                      included
                        ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent))] text-white'
                        : 'border-[rgb(var(--color-border-strong))] bg-transparent'
                    }`}
                  >
                    {included && <Check size={12} strokeWidth={3} />}
                  </span>
                  <Avatar src={person.avatarUrl} name={person.displayName} size={28} />
                  <span
                    className={`truncate text-sm font-medium ${
                      included ? 'text-primary' : 'text-muted'
                    }`}
                  >
                    {person.displayName}
                  </span>
                </button>

                {included && state.method === 'equal' && (
                  <span className="text-secondary text-sm font-medium tabular-nums">
                    {computedPaise !== undefined ? formatINR(computedPaise) : '—'}
                  </span>
                )}

                {included && state.method === 'unequal' && (
                  <div className="relative w-28">
                    <span className="text-muted pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-xs">
                      ₹
                    </span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={state.unequalAmounts[person.userId] ?? ''}
                      onChange={(event) =>
                        onChange({
                          ...state,
                          unequalAmounts: {
                            ...state.unequalAmounts,
                            [person.userId]: event.target.value,
                          },
                        })
                      }
                      placeholder="0.00"
                      aria-label={`Exact share for ${person.displayName}`}
                      className="input py-1.5 pr-2.5 pl-6 text-right text-sm tabular-nums"
                    />
                  </div>
                )}

                {included && state.method === 'percentage' && (
                  <div className="flex items-center gap-2">
                    <div className="relative w-24">
                      <input
                        type="text"
                        inputMode="decimal"
                        value={state.percentages[person.userId] ?? ''}
                        onChange={(event) =>
                          onChange({
                            ...state,
                            percentages: {
                              ...state.percentages,
                              [person.userId]: event.target.value,
                            },
                          })
                        }
                        placeholder="0"
                        aria-label={`Percentage share for ${person.displayName}`}
                        className="input py-1.5 pr-6 pl-2.5 text-right text-sm tabular-nums"
                      />
                      <span className="text-muted pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-xs">
                        %
                      </span>
                    </div>
                  </div>
                )}

                {included && state.method === 'shares' && (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        onChange({
                          ...state,
                          shareWeights: {
                            ...state.shareWeights,
                            [person.userId]: Math.max(1, weight - 1),
                          },
                        })
                      }
                      aria-label={`Decrease shares for ${person.displayName}`}
                      className="btn-ghost h-8 w-8 rounded-lg p-0"
                    >
                      <Minus size={14} />
                    </button>
                    <span className="text-primary w-8 text-center text-sm font-semibold tabular-nums">
                      {weight}x
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        onChange({
                          ...state,
                          shareWeights: {
                            ...state.shareWeights,
                            [person.userId]: Math.min(99, weight + 1),
                          },
                        })
                      }
                      aria-label={`Increase shares for ${person.displayName}`}
                      className="btn-ghost h-8 w-8 rounded-lg p-0"
                    >
                      <Plus size={14} />
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          {state.method === 'unequal' && totalPaise > 0 && (
            <div className="flex items-center justify-between px-3.5 py-2 text-xs">
              <span className="text-muted">Remaining</span>
              <span
                className={`font-semibold tabular-nums ${
                  unequalTotalPaise === totalPaise ? 'text-positive' : 'text-negative'
                }`}
              >
                {formatINR(totalPaise - unequalTotalPaise)}
              </span>
            </div>
          )}

          {state.method === 'percentage' && (
            <div className="flex items-center justify-between px-3.5 py-2 text-xs">
              <button
                type="button"
                onClick={fillRemainingPercentage}
                className="font-medium text-[rgb(var(--color-accent))]"
              >
                Auto-fill to 100%
              </button>
              <span
                className={`font-semibold tabular-nums ${
                  Math.abs(percentageTotal - 100) < 0.01 ? 'text-positive' : 'text-negative'
                }`}
              >
                {percentageTotal}% / 100%
              </span>
            </div>
          )}
        </div>

        {/* Live per-person breakdown for non-equal methods */}
        {state.method !== 'equal' && preview.shares && preview.shares.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {preview.shares.map((s) => (
              <span key={s.userId} className="chip text-[11px] tabular-nums">
                {participantMap.get(s.userId)?.displayName ?? 'Member'}: {formatINR(s.amountPaise)}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
