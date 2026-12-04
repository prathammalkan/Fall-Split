import { describe, expect, it } from 'vitest';
import { parseReceiptText } from './receiptParser';

describe('receiptParser', () => {
  it('returns an empty result for blank input', () => {
    const res = parseReceiptText('   \n  ');
    expect(res.items).toEqual([]);
    expect(res.itemSubtotalPaise).toBe(0);
    expect(res.taxPaise).toBeNull();
    expect(res.discountPaise).toBeNull();
    expect(res.tipPaise).toBeNull();
    expect(res.grandTotalPaise).toBeNull();
  });

  it('extracts itemized lines with quantities, currency symbols, and paise precision', () => {
    const res = parseReceiptText(
      [
        'Margherita Pizza 299',
        '2x Coke 120',
        'Coke x2 60',
        'Uber Auto ₹185.50',
        '7-Up ₹40',
        'Paneer Tikka .... Rs. 1,299.00',
      ].join('\n')
    );

    expect(res.items).toEqual([
      { name: 'Margherita Pizza', quantity: 1, unitPricePaise: 29900, totalPaise: 29900 },
      { name: 'Coke', quantity: 2, unitPricePaise: 6000, totalPaise: 12000 },
      { name: 'Coke', quantity: 2, unitPricePaise: 3000, totalPaise: 6000 },
      { name: 'Uber Auto', quantity: 1, unitPricePaise: 18550, totalPaise: 18550 },
      { name: '7-Up', quantity: 1, unitPricePaise: 4000, totalPaise: 4000 },
      { name: 'Paneer Tikka', quantity: 1, unitPricePaise: 129900, totalPaise: 129900 },
    ]);
    expect(res.itemSubtotalPaise).toBe(200350);
  });

  it('skips header, address, date/time, payment, and thank-you noise', () => {
    const res = parseReceiptText(
      [
        'TAX INVOICE',
        '12 MG Road, Bengaluru 560001',
        'Phone: 9876543210',
        'GSTIN: 29ABCDE1234F1Z5',
        'Date: 04/12/2026 14:30',
        'Table 5',
        'Item Qty Amount',
        '----------------',
        'Masala Dosa 150',
        'Filter Coffee 60',
        '----------------',
        'SUBTOTAL 210',
        'Paid via UPI 210',
        'THANK YOU! VISIT AGAIN',
      ].join('\n')
    );

    expect(res.items).toEqual([
      { name: 'Masala Dosa', quantity: 1, unitPricePaise: 15000, totalPaise: 15000 },
      { name: 'Filter Coffee', quantity: 1, unitPricePaise: 6000, totalPaise: 6000 },
    ]);
    expect(res.subtotalPaise).toBe(21000);
    expect(res.grandTotalPaise).toBeNull();
    expect(res.skippedLines.length).toBeGreaterThan(5);
  });

  it('parses GST percentage without mistaking percentage digits for currency amount', () => {
    const res = parseReceiptText(['Pasta 400', 'GST 18%', 'TOTAL 472'].join('\n'));
    expect(res.taxPercent).toBe(18);
    expect(res.taxPaise).toBeNull();
    expect(res.grandTotalPaise).toBe(47200);
  });

  it('sums CGST and SGST percentages and amounts without double-counting summary tax', () => {
    const res = parseReceiptText(
      [
        'Biryani 500.00',
        'CGST 2.5% 12.50',
        'SGST 2.5% 12.50',
        'Total GST 25.00',
        'Grand Total ₹525.00',
      ].join('\n')
    );

    expect(res.taxPercent).toBe(5);
    expect(res.taxPaise).toBe(2500);
    expect(res.grandTotalPaise).toBe(52500);
  });

  it('parses discount, tip / service charge, subtotal, and grand total on a full receipt', () => {
    const res = parseReceiptText(
      [
        'BOMBAY CANTEEN',
        'Bill No 412',
        '2 x Cold Brew 320.00',
        'Avocado Toast 380.00',
        'Subtotal 700.00',
        'Coupon Discount -100.00',
        'Service Charge 5% 30.00',
        'CGST 2.5% 15.00',
        'SGST 2.5% 15.00',
        'Tip ₹40',
        'Net Payable ₹700.00',
        'THANK YOU',
      ].join('\n')
    );

    expect(res.items).toEqual([
      { name: 'Cold Brew', quantity: 2, unitPricePaise: 16000, totalPaise: 32000 },
      { name: 'Avocado Toast', quantity: 1, unitPricePaise: 38000, totalPaise: 38000 },
    ]);
    expect(res.itemSubtotalPaise).toBe(70000);
    expect(res.subtotalPaise).toBe(70000);
    expect(res.discountPaise).toBe(10000);
    expect(res.tipPercent).toBe(5);
    expect(res.tipPaise).toBe(7000); // 3000 service charge + 4000 tip
    expect(res.taxPercent).toBe(5);
    expect(res.taxPaise).toBe(3000);
    expect(res.roundOffPaise).toBeNull();
    expect(res.grandTotalPaise).toBe(70000);
  });

  it('supports percentage discounts (Discount 10% and 10% OFF) using Decimal precision', () => {
    const discountPct = parseReceiptText(
      ['Pasta 333.35', 'Coffee 166.65', 'Discount 10%', 'Total 450.00'].join('\n')
    );
    expect(discountPct.itemSubtotalPaise).toBe(50000);
    expect(discountPct.discountPaise).toBe(5000);
    expect(discountPct.grandTotalPaise).toBe(45000);

    const offPct = parseReceiptText(['Biryani 400', '10% OFF', 'Total 360'].join('\n'));
    expect(offPct.itemSubtotalPaise).toBe(40000);
    expect(offPct.discountPaise).toBe(4000);
    expect(offPct.grandTotalPaise).toBe(36000);
  });

  it('parses negative and positive Round Off / Rounding adjustments for reconciliation', () => {
    const negRound = parseReceiptText(
      ['Dosa 100.40', 'Round off -0.40', 'Grand Total 100.00'].join('\n')
    );
    expect(negRound.items).toHaveLength(1);
    expect(negRound.itemSubtotalPaise).toBe(10040);
    expect(negRound.roundOffPaise).toBe(-40);
    expect(negRound.grandTotalPaise).toBe(10000);
    expect(negRound.itemSubtotalPaise + (negRound.roundOffPaise ?? 0)).toBe(
      negRound.grandTotalPaise
    );

    const posRound = parseReceiptText(['Idli 99.50', 'Rounding +0.50', 'Total 100.00'].join('\n'));
    expect(posRound.items).toHaveLength(1);
    expect(posRound.roundOffPaise).toBe(50);
    expect(posRound.itemSubtotalPaise + (posRound.roundOffPaise ?? 0)).toBe(
      posRound.grandTotalPaise
    );
  });

  it('sums decimal tax percentages without IEEE-754 float drift', () => {
    const res = parseReceiptText(['Thali 1000', 'CGST 1.1%', 'SGST 2.2%'].join('\n'));
    expect(res.taxPercent).toBe(3.3);
  });
});
