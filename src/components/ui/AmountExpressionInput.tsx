import { useMemo } from 'react';
import { evaluateAmountExpression, formatINR } from '../../lib/money';

export interface AmountExpressionInputProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  'aria-label'?: string;
  className?: string;
  wrapperClassName?: string;
  disabled?: boolean;
  showCurrencySymbol?: boolean;
  compact?: boolean;
}

/**
 * Reusable monetary input supporting arithmetic expressions (e.g. "450+120+80", "1200/3", "850+18%")
 * backed by evaluateAmountExpression(). Shows a live "= ₹X.XX" preview pill when evaluating an expression.
 */
export function AmountExpressionInput({
  id,
  value,
  onChange,
  placeholder = '0.00',
  'aria-label': ariaLabel,
  className = '',
  wrapperClassName = '',
  disabled = false,
  showCurrencySymbol = true,
  compact = false,
}: AmountExpressionInputProps) {
  const result = useMemo(() => evaluateAmountExpression(value), [value]);
  const hasInput = value.trim() !== '';
  const hasError = hasInput && result.paise === null && Boolean(result.error);
  const showPreview = hasInput && result.isExpression && result.paise !== null;

  const basePadding = showCurrencySymbol ? (compact ? 'pl-6' : 'pl-8') : '';
  const inputClasses = `input ${basePadding} ${className}`.trim();

  return (
    <div className={wrapperClassName}>
      <div className="relative">
        {showCurrencySymbol && (
          <span
            aria-hidden="true"
            className={`text-secondary pointer-events-none absolute top-1/2 -translate-y-1/2 font-semibold ${
              compact ? 'left-2 text-sm' : 'left-3 text-xl'
            }`}
          >
            ₹
          </span>
        )}
        <input
          id={id}
          type="text"
          inputMode="decimal"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          aria-label={ariaLabel}
          aria-invalid={hasError || undefined}
          disabled={disabled}
          className={inputClasses}
        />
      </div>

      {showPreview && result.paise !== null && (
        <div className="mt-1.5 flex items-center">
          <span className="inline-flex items-center rounded-full bg-[rgb(var(--color-accent)/0.12)] px-2.5 py-0.5 text-xs font-semibold text-[rgb(var(--color-accent))] tabular-nums">
            = {formatINR(result.paise)}
          </span>
        </div>
      )}

      {hasError && <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">{result.error}</p>}
    </div>
  );
}
