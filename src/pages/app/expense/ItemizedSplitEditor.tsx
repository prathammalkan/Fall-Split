import { useState } from 'react';
import { Plus, X, ChevronDown, FileText } from 'lucide-react';
import { evaluateAmountExpression } from '../../../lib/money';
import { formatINR } from '../../../lib/formatINR';
import { parseReceiptText } from '../../../lib/receiptParser';
import { equalSplit, type calculateItemizedWithExtras } from '../../../lib/splits';
import { AmountExpressionInput } from '../../../components/ui/AmountExpressionInput';
import type { Profile } from '../../../types';

const QUICK_GST_PERCENTS = [5, 12, 18] as const;

export interface ItemizedParticipant {
  userId: string;
  profile: Profile;
}

export interface ItemizedLineItem {
  id: string;
  name: string;
  quantity: number;
  quantityStr?: string;
  unitPriceStr: string;
  participants: { userId: string; amountPaise: number; amountStr?: string }[];
}

export interface ItemizedSplitEditorProps {
  participants: ItemizedParticipant[];
  lineItems: ItemizedLineItem[];
  discountStr: string;
  taxStr: string;
  taxMode: 'percent' | 'paise';
  tipStr: string;
  tipMode: 'paise' | 'percent';
  applyTaxBeforeDiscount: boolean;
  itemizedResult: ReturnType<typeof calculateItemizedWithExtras> | null;
  itemizedError: string | null;
  computeLineItemTotalPaise: (unitPricePaise: number, quantity: number) => number;
  formatPaiseForInput: (paise: number) => string;
  onSetLineItems: React.Dispatch<React.SetStateAction<ItemizedLineItem[]>>;
  onUpdateLineItem: (
    itemId: string,
    changes: Partial<Pick<ItemizedLineItem, 'name' | 'quantity' | 'quantityStr' | 'unitPriceStr'>>
  ) => void;
  onToggleLineItemParticipant: (itemId: string, userId: string) => void;
  onSetLineItemAllParticipants: (itemId: string, selectAll: boolean) => void;
  onUpdateLineItemAllocation: (
    itemId: string,
    userId: string,
    amountPaise: number,
    amountStr?: string
  ) => void;
  onChangeDiscountStr: (value: string) => void;
  onChangeTaxStr: (value: string) => void;
  onChangeTaxMode: (mode: 'percent' | 'paise') => void;
  onChangeTipStr: (value: string) => void;
  onChangeTipMode: (mode: 'paise' | 'percent') => void;
  onChangeApplyTaxBeforeDiscount: (value: boolean) => void;
}

export function ItemizedSplitEditor({
  participants,
  lineItems,
  discountStr,
  taxStr,
  taxMode,
  tipStr,
  tipMode,
  applyTaxBeforeDiscount,
  itemizedResult,
  itemizedError,
  computeLineItemTotalPaise,
  formatPaiseForInput,
  onSetLineItems,
  onUpdateLineItem,
  onToggleLineItemParticipant,
  onSetLineItemAllParticipants,
  onUpdateLineItemAllocation,
  onChangeDiscountStr,
  onChangeTaxStr,
  onChangeTaxMode,
  onChangeTipStr,
  onChangeTipMode,
  onChangeApplyTaxBeforeDiscount,
}: ItemizedSplitEditorProps) {
  const [showReceiptPaste, setShowReceiptPaste] = useState(false);
  const [receiptPasteText, setReceiptPasteText] = useState('');
  const [receiptParseFeedback, setReceiptParseFeedback] = useState<string | null>(null);

  const participantIdSet = new Set(participants.map((p) => p.userId));

  const handleParseReceiptPaste = () => {
    setReceiptParseFeedback(null);
    const parsed = parseReceiptText(receiptPasteText);
    const hasExtras =
      (parsed.discountPaise ?? 0) > 0 ||
      (parsed.taxPercent ?? 0) > 0 ||
      (parsed.taxPaise ?? 0) > 0 ||
      (parsed.tipPercent ?? 0) > 0 ||
      (parsed.tipPaise ?? 0) > 0;

    if (parsed.items.length === 0 && !hasExtras) {
      setReceiptParseFeedback('No line items or bill totals detected. Check the pasted text.');
      return;
    }

    const participantIds = participants.map((p) => p.userId);
    if (parsed.items.length > 0) {
      const importedItems: ItemizedLineItem[] = parsed.items.map((pi) => {
        const exactMatch =
          computeLineItemTotalPaise(pi.unitPricePaise, pi.quantity) === pi.totalPaise;
        const quantity = exactMatch ? pi.quantity : 1;
        const unitPricePaise = exactMatch ? pi.unitPricePaise : pi.totalPaise;
        const itemTotal = computeLineItemTotalPaise(unitPricePaise, quantity);
        const itemParticipants =
          itemTotal > 0 && participantIds.length > 0
            ? equalSplit(itemTotal, participantIds).allocations
            : [];
        return {
          id: crypto.randomUUID(),
          name: pi.name,
          quantity,
          quantityStr: String(quantity),
          unitPriceStr: formatPaiseForInput(unitPricePaise),
          participants: itemParticipants,
        };
      });
      onSetLineItems(importedItems);
    }

    onChangeDiscountStr(
      parsed.discountPaise !== null && parsed.discountPaise > 0
        ? formatPaiseForInput(parsed.discountPaise)
        : ''
    );

    if (parsed.taxPercent !== null && parsed.taxPercent > 0) {
      onChangeTaxMode('percent');
      onChangeTaxStr(String(parsed.taxPercent));
    } else if (parsed.taxPaise !== null && parsed.taxPaise > 0) {
      onChangeTaxMode('paise');
      onChangeTaxStr(formatPaiseForInput(parsed.taxPaise));
    } else {
      onChangeTaxStr('');
    }

    if (parsed.tipPercent !== null && parsed.tipPercent > 0) {
      onChangeTipMode('percent');
      onChangeTipStr(String(parsed.tipPercent));
    } else if (parsed.tipPaise !== null && parsed.tipPaise > 0) {
      onChangeTipMode('paise');
      onChangeTipStr(formatPaiseForInput(parsed.tipPaise));
    } else {
      onChangeTipStr('');
    }

    setReceiptParseFeedback(
      `Imported ${parsed.items.length} item${parsed.items.length === 1 ? '' : 's'} from receipt text.`
    );
    setShowReceiptPaste(false);
  };

  const getRowValidationError = (item: ItemizedLineItem, idx: number): string | null => {
    const trimmedName = item.name.trim();
    const label = trimmedName ? `"${trimmedName}"` : `#${idx + 1}`;
    if (!trimmedName) {
      return `Item ${idx + 1}: enter an item name.`;
    }
    const unitEval = evaluateAmountExpression(item.unitPriceStr);
    if (unitEval.paise === null || unitEval.paise <= 0) {
      return `Item ${label}: enter a unit price greater than ₹0.`;
    }
    if (!Number.isFinite(item.quantity) || item.quantity <= 0) {
      return `Item ${label}: quantity must be greater than 0.`;
    }
    const totalPaise = computeLineItemTotalPaise(unitEval.paise, item.quantity);
    if (totalPaise <= 0) {
      return `Item ${label}: total must be greater than ₹0.`;
    }
    const validParticipants = item.participants.filter((p) => participantIdSet.has(p.userId));
    if (validParticipants.length === 0) {
      return `Item ${label}: select at least one participant.`;
    }
    const assignedSum = validParticipants.reduce((sum, p) => sum + p.amountPaise, 0);
    if (assignedSum !== totalPaise) {
      return `Item ${label}: participant shares (${formatINR(assignedSum)}) must equal ${formatINR(totalPaise)}.`;
    }
    return null;
  };

  return (
    <div className="space-y-3">
      {/* Collapsible Smart Receipt Text Paste */}
      <div className="rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-3">
        <button
          type="button"
          onClick={() => setShowReceiptPaste((v) => !v)}
          aria-expanded={showReceiptPaste}
          className="text-primary flex w-full items-center justify-between text-xs font-semibold"
        >
          <span className="flex items-center gap-1.5">
            <FileText size={14} className="text-[rgb(var(--color-accent))]" aria-hidden="true" />
            Paste bill text
          </span>
          <ChevronDown
            size={14}
            aria-hidden="true"
            className={`transition-transform ${showReceiptPaste ? 'rotate-180' : ''}`}
          />
        </button>
        {receiptParseFeedback && (
          <p className="mt-1.5 text-xs text-[rgb(var(--color-positive))]" aria-live="polite">
            {receiptParseFeedback}
          </p>
        )}
        {showReceiptPaste && (
          <div className="mt-2.5 space-y-2">
            <textarea
              aria-label="Paste bill text"
              value={receiptPasteText}
              onChange={(e) => setReceiptPasteText(e.target.value)}
              rows={4}
              className="input text-xs"
              placeholder={'2x Paneer Tikka 480\nNaan 120\nDiscount 50\nGST 5%\nTip 40'}
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setReceiptPasteText('');
                  setReceiptParseFeedback(null);
                }}
                className="btn-secondary px-3 py-1.5 text-xs"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={handleParseReceiptPaste}
                disabled={!receiptPasteText.trim()}
                className="btn-primary px-3 py-1.5 text-xs"
              >
                Parse bill
              </button>
            </div>
          </div>
        )}
      </div>

      {lineItems.map((item, idx) => {
        const unitPaise = evaluateAmountExpression(item.unitPriceStr).paise ?? 0;
        const itemTotalPaise = computeLineItemTotalPaise(unitPaise, item.quantity);
        const itemAssignedSum = item.participants.reduce((s, p) => s + p.amountPaise, 0);
        const rowError = getRowValidationError(item, idx);
        const nameInputId = `item-name-${item.id}`;
        const unitPriceInputId = `item-unit-price-${item.id}`;
        const qtyInputId = `item-qty-${item.id}`;

        return (
          <div key={item.id} className="card space-y-2">
            <div className="flex items-center gap-2">
              <input
                id={nameInputId}
                type="text"
                value={item.name}
                onChange={(e) => onUpdateLineItem(item.id, { name: e.target.value })}
                className="input flex-1 text-sm"
                placeholder={`Item ${idx + 1}`}
                aria-label={`Item ${idx + 1} name`}
              />
              <button
                type="button"
                onClick={() =>
                  lineItems.length > 1 &&
                  onSetLineItems((prev) => prev.filter((x) => x.id !== item.id))
                }
                disabled={lineItems.length <= 1}
                className="text-muted disabled:opacity-30"
                aria-label={`Remove item ${idx + 1}`}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label htmlFor={unitPriceInputId} className="text-muted mb-1 block text-xs">
                  Unit price (₹)
                </label>
                <AmountExpressionInput
                  id={unitPriceInputId}
                  compact
                  className="text-sm"
                  value={item.unitPriceStr}
                  onChange={(val) => onUpdateLineItem(item.id, { unitPriceStr: val })}
                  aria-label={`Unit price for ${item.name || `item ${idx + 1}`}`}
                  placeholder="0.00"
                />
              </div>
              <div>
                <label htmlFor={qtyInputId} className="text-muted mb-1 block text-xs">
                  Qty
                </label>
                <input
                  id={qtyInputId}
                  type="number"
                  inputMode="decimal"
                  aria-label={`Quantity for ${item.name || `item ${idx + 1}`}`}
                  value={item.quantityStr ?? String(item.quantity)}
                  onChange={(e) => {
                    const raw = e.target.value;
                    const parsed = parseFloat(raw);
                    onUpdateLineItem(item.id, {
                      quantityStr: raw,
                      quantity: Number.isFinite(parsed) && parsed > 0 ? parsed : 0,
                    });
                  }}
                  className="input text-sm"
                  min="0.01"
                  step="any"
                />
              </div>
            </div>
            <div>
              <div className="mb-1 flex items-center justify-between">
                <p className="text-muted text-xs">Split this item with</p>
                {participants.length > 1 && (
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => onSetLineItemAllParticipants(item.id, true)}
                      className="text-xs font-medium text-[rgb(var(--color-accent))]"
                    >
                      All
                    </button>
                    {item.participants.length > 0 && (
                      <button
                        type="button"
                        onClick={() => onSetLineItemAllParticipants(item.id, false)}
                        className="text-muted text-xs"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                )}
              </div>
              <div className="space-y-1">
                {participants.map((participant) => {
                  const allocation = item.participants.find(
                    (entry) => entry.userId === participant.userId
                  );
                  const checkboxId = `item-${item.id}-participant-${participant.userId}`;
                  return (
                    <div key={participant.userId} className="flex items-center gap-2">
                      <label
                        htmlFor={checkboxId}
                        className="text-primary flex flex-1 cursor-pointer items-center gap-2 text-sm"
                      >
                        <input
                          id={checkboxId}
                          type="checkbox"
                          checked={Boolean(allocation)}
                          onChange={() => onToggleLineItemParticipant(item.id, participant.userId)}
                        />
                        {participant.profile.display_name}
                      </label>
                      {allocation && (
                        <AmountExpressionInput
                          compact
                          wrapperClassName="w-28"
                          className="text-sm"
                          aria-label={`${participant.profile.display_name} share for ${item.name || `item ${idx + 1}`}`}
                          value={
                            allocation.amountStr ??
                            (allocation.amountPaise > 0
                              ? (allocation.amountPaise / 100).toString()
                              : '')
                          }
                          onChange={(raw) => {
                            onUpdateLineItemAllocation(
                              item.id,
                              participant.userId,
                              evaluateAmountExpression(raw).paise ?? 0,
                              raw
                            );
                          }}
                          placeholder="0.00"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
              <p
                className={`mt-1 text-right text-xs tabular-nums ${
                  itemTotalPaise > 0 && itemAssignedSum === itemTotalPaise
                    ? 'text-[rgb(var(--color-positive))]'
                    : 'text-muted'
                }`}
              >
                {formatINR(itemAssignedSum)} / {formatINR(itemTotalPaise)}
              </p>
              {rowError && (
                <p role="alert" className="mt-1 text-xs text-[rgb(var(--color-negative))]">
                  {rowError}
                </p>
              )}
            </div>
          </div>
        );
      })}

      <button
        type="button"
        onClick={() =>
          onSetLineItems((prev) => [
            ...prev,
            {
              id: crypto.randomUUID(),
              name: '',
              quantity: 1,
              unitPriceStr: '',
              participants: [],
            },
          ])
        }
        className="btn-secondary w-full text-sm"
      >
        <Plus size={14} aria-hidden="true" /> Add item
      </button>

      {/* Discount, Tax / GST, Tip / Service Charge */}
      <div className="card space-y-3">
        <p className="section-title">Discount, Tax & Tip</p>

        <div>
          <label htmlFor="itemized-discount" className="text-muted mb-1 block text-xs">
            Discount (₹)
          </label>
          <AmountExpressionInput
            id="itemized-discount"
            compact
            className="text-sm"
            value={discountStr}
            onChange={onChangeDiscountStr}
            placeholder="0.00"
          />
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <label htmlFor="itemized-tax" className="text-muted text-xs">
              Tax / GST ({taxMode === 'percent' ? '%' : '₹'})
            </label>
            <div className="flex items-center gap-1">
              {taxMode === 'percent' &&
                QUICK_GST_PERCENTS.map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    aria-pressed={taxStr === String(pct)}
                    onClick={() => onChangeTaxStr(String(pct))}
                    className={`chip px-2 py-0.5 text-[11px] ${
                      taxStr === String(pct)
                        ? 'border-[rgb(var(--color-accent))] text-[rgb(var(--color-accent))]'
                        : ''
                    }`}
                  >
                    {pct}%
                  </button>
                ))}
              <button
                type="button"
                onClick={() => {
                  onChangeTaxMode(taxMode === 'percent' ? 'paise' : 'percent');
                  onChangeTaxStr('');
                }}
                className="chip px-2 py-0.5 text-[11px] font-semibold"
              >
                {taxMode === 'percent' ? 'Use ₹' : 'Use %'}
              </button>
            </div>
          </div>
          {taxMode === 'percent' ? (
            <div className="relative">
              <input
                id="itemized-tax"
                type="number"
                inputMode="decimal"
                min="0"
                max="100"
                step="0.01"
                value={taxStr}
                onChange={(e) => onChangeTaxStr(e.target.value)}
                className="input pr-7 text-sm"
                placeholder="0"
              />
              <span className="text-muted absolute top-1/2 right-3 -translate-y-1/2 text-xs">
                %
              </span>
            </div>
          ) : (
            <AmountExpressionInput
              id="itemized-tax"
              compact
              className="text-sm"
              value={taxStr}
              onChange={onChangeTaxStr}
              placeholder="0.00"
            />
          )}
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <label htmlFor="itemized-tip" className="text-muted text-xs">
              Tip / Service Charge ({tipMode === 'percent' ? '%' : '₹'})
            </label>
            <button
              type="button"
              onClick={() => {
                onChangeTipMode(tipMode === 'paise' ? 'percent' : 'paise');
                onChangeTipStr('');
              }}
              className="chip px-2 py-0.5 text-[11px] font-semibold"
            >
              {tipMode === 'paise' ? 'Use %' : 'Use ₹'}
            </button>
          </div>
          {tipMode === 'percent' ? (
            <div className="relative">
              <input
                id="itemized-tip"
                type="number"
                inputMode="decimal"
                min="0"
                max="100"
                step="0.01"
                value={tipStr}
                onChange={(e) => onChangeTipStr(e.target.value)}
                className="input pr-7 text-sm"
                placeholder="0"
              />
              <span className="text-muted absolute top-1/2 right-3 -translate-y-1/2 text-xs">
                %
              </span>
            </div>
          ) : (
            <AmountExpressionInput
              id="itemized-tip"
              compact
              className="text-sm"
              value={tipStr}
              onChange={onChangeTipStr}
              placeholder="0.00"
            />
          )}
        </div>

        <label
          htmlFor="itemized-tax-before-discount"
          className="text-secondary flex cursor-pointer items-center gap-2 text-xs"
        >
          <input
            id="itemized-tax-before-discount"
            type="checkbox"
            checked={applyTaxBeforeDiscount}
            onChange={(e) => onChangeApplyTaxBeforeDiscount(e.target.checked)}
          />
          Tax before discount
        </label>

        <div aria-live="polite">
          {itemizedError && (
            <p className="text-xs text-[rgb(var(--color-negative))]">{itemizedError}</p>
          )}

          {itemizedResult && (
            <div className="border-app space-y-1 border-t pt-2.5 text-xs">
              <div className="flex justify-between">
                <span className="text-muted">Items subtotal</span>
                <span className="text-primary font-medium tabular-nums">
                  {formatINR(itemizedResult.itemSubtotalPaise)}
                </span>
              </div>
              {itemizedResult.discountPaise > 0 && (
                <div className="flex justify-between">
                  <span className="text-muted">Discount</span>
                  <span className="font-medium text-[rgb(var(--color-positive))] tabular-nums">
                    -{formatINR(itemizedResult.discountPaise)}
                  </span>
                </div>
              )}
              {itemizedResult.taxPaise > 0 && (
                <div className="flex justify-between">
                  <span className="text-muted">Tax / GST</span>
                  <span className="text-primary font-medium tabular-nums">
                    +{formatINR(itemizedResult.taxPaise)}
                  </span>
                </div>
              )}
              {itemizedResult.tipPaise > 0 && (
                <div className="flex justify-between">
                  <span className="text-muted">Tip / Service Charge</span>
                  <span className="text-primary font-medium tabular-nums">
                    +{formatINR(itemizedResult.tipPaise)}
                  </span>
                </div>
              )}
              <div className="border-app flex justify-between border-t pt-1.5 text-sm font-bold">
                <span className="text-primary">Receipt total</span>
                <span className="text-primary tabular-nums">
                  {formatINR(itemizedResult.grandTotalPaise)}
                </span>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
