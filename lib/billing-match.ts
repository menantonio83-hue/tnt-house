// Version 1.0 — lib/billing-match.ts
//
// Pure matching between incoming on-chain transfers and open invoices
// (risk_api_payments). No network, no database: easy to test, and the
// same function runs in the user's verify poll and in the cron, so both
// always reach the same answer.
//
// AMOUNT RULE (why not exact any more): exchanges often take their
// withdrawal fee out of the amount, and some wallets round. An exact
// match lost those payments. Now:
//   - exact:   received == expected (to the currency's smallest unit)
//   - within:  expected - 1% <= received <= expected * 1.5
//              (small underpay or any reasonable overpay is credited)
//   - partial: 50% of expected <= received < expected - 1%
//              (recorded as 'partial' for manual follow-up, not lost)
//   - none:    anything else (too small, or more than 1.5x expected,
//              which is more likely an unrelated transfer)
//
// COLLISIONS: the 1% window is wider than the salt step, so one transfer
// can fit several pending invoices of the same currency. assignTransfers
// resolves that globally: exact matches first, then the smallest relative
// difference, then the invoice created closest before the transfer. Each
// invoice gets at most one transfer and each signature pays at most one
// invoice. Signatures already stored in the database are removed before
// this runs, and the database's unique index on tx_signature is the final
// guard against a double credit.
//
// TIME RULE: a transfer can only pay an invoice created before it
// (10 s clock buffer) and no more than LATE_PAYMENT_WINDOW_HOURS after.

import type { Currency } from '@/lib/billing-pricing';

export const UNDERPAY_TOLERANCE_FRACTION = 0.01; // 1%
export const OVERPAY_MAX_FACTOR = 1.5;
export const PARTIAL_MIN_FRACTION = 0.5;
export const LATE_PAYMENT_WINDOW_HOURS = 72;
export const CLOCK_BUFFER_SECONDS = 10;

// Smallest unit we compare in, per currency. USDC has 6 decimals; SOL
// invoices are salted in 0.000001 SOL steps; MRDT invoices are whole
// tokens.
const UNIT: Record<Currency, number> = {
  USDC: 1_000_000,
  SOL: 1_000_000_000, // lamports
  MRDT: 1,
};

export type AmountClass = 'exact' | 'within' | 'partial' | 'none';

export interface IncomingTransfer {
  signature: string;
  timestamp: number; // unix seconds
  currency: Currency;
  amount: number; // whole units (USDC, SOL, MRDT), summed per transaction
  sender: string | null;
}

export interface OpenInvoice {
  id: string;
  currency: Currency;
  pay_amount: number;
  created_at: string;
}

export interface Assignment {
  invoiceId: string;
  signature: string;
  received: number;
  amountClass: Exclude<AmountClass, 'none'>;
  sender: string | null;
}

function toUnits(value: number, currency: Currency): number {
  if (currency === 'MRDT') return Math.round(value);
  return Math.round(value * UNIT[currency]);
}

export function classifyAmount(received: number, expected: number, currency: Currency): AmountClass {
  if (!Number.isFinite(received) || !Number.isFinite(expected) || expected <= 0 || received <= 0) return 'none';

  // MRDT keeps its old half-token rounding window as "exact".
  if (currency === 'MRDT') {
    if (Math.abs(received - expected) <= 0.5) return 'exact';
  } else if (toUnits(received, currency) === toUnits(expected, currency)) {
    return 'exact';
  }

  const minWithin = expected * (1 - UNDERPAY_TOLERANCE_FRACTION);
  if (received >= minWithin && received <= expected * OVERPAY_MAX_FACTOR) return 'within';
  if (received >= expected * PARTIAL_MIN_FRACTION && received < minWithin) return 'partial';
  return 'none';
}

function invoiceSeconds(invoice: OpenInvoice): number {
  return Math.floor(new Date(invoice.created_at).getTime() / 1000);
}

export function inTimeWindow(transfer: IncomingTransfer, invoice: OpenInvoice): boolean {
  const created = invoiceSeconds(invoice);
  if (!Number.isFinite(created)) return false;
  if (transfer.timestamp < created - CLOCK_BUFFER_SECONDS) return false;
  if (transfer.timestamp > created + LATE_PAYMENT_WINDOW_HOURS * 3600) return false;
  return true;
}

interface Pair {
  invoice: OpenInvoice;
  transfer: IncomingTransfer;
  amountClass: AmountClass;
  relDelta: number;
  lag: number;
}

function comparePairs(a: Pair, b: Pair): number {
  const ae = a.amountClass === 'exact' ? 0 : 1;
  const be = b.amountClass === 'exact' ? 0 : 1;
  if (ae !== be) return ae - be;
  if (a.relDelta !== b.relDelta) return a.relDelta - b.relDelta;
  if (a.lag !== b.lag) return a.lag - b.lag;
  // Deterministic final tie-break.
  if (a.invoice.id !== b.invoice.id) return a.invoice.id < b.invoice.id ? -1 : 1;
  return a.transfer.signature < b.transfer.signature ? -1 : a.transfer.signature > b.transfer.signature ? 1 : 0;
}

export function assignTransfers(invoices: OpenInvoice[], transfers: IncomingTransfer[]): Assignment[] {
  const full: Pair[] = [];
  const partial: Pair[] = [];

  for (const invoice of invoices) {
    for (const transfer of transfers) {
      if (transfer.currency !== invoice.currency) continue;
      if (!inTimeWindow(transfer, invoice)) continue;
      const amountClass = classifyAmount(transfer.amount, invoice.pay_amount, invoice.currency);
      if (amountClass === 'none') continue;
      const pair: Pair = {
        invoice,
        transfer,
        amountClass,
        relDelta: Math.abs(transfer.amount - invoice.pay_amount) / invoice.pay_amount,
        lag: transfer.timestamp - invoiceSeconds(invoice),
      };
      (amountClass === 'partial' ? partial : full).push(pair);
    }
  }

  const usedInvoices = new Set<string>();
  const usedSignatures = new Set<string>();
  const result: Assignment[] = [];

  full.sort(comparePairs);
  for (const pair of full) {
    if (usedInvoices.has(pair.invoice.id) || usedSignatures.has(pair.transfer.signature)) continue;
    usedInvoices.add(pair.invoice.id);
    usedSignatures.add(pair.transfer.signature);
    result.push({
      invoiceId: pair.invoice.id,
      signature: pair.transfer.signature,
      received: pair.transfer.amount,
      amountClass: pair.amountClass as 'exact' | 'within',
      sender: pair.transfer.sender,
    });
  }

  // Partial payments are only attributed when there is no doubt: the
  // transfer fits exactly one remaining invoice and that invoice has
  // exactly one remaining partial transfer.
  const remaining = partial.filter(
    (p) => !usedInvoices.has(p.invoice.id) && !usedSignatures.has(p.transfer.signature),
  );
  const perTransfer = new Map<string, number>();
  const perInvoice = new Map<string, number>();
  for (const p of remaining) {
    perTransfer.set(p.transfer.signature, (perTransfer.get(p.transfer.signature) ?? 0) + 1);
    perInvoice.set(p.invoice.id, (perInvoice.get(p.invoice.id) ?? 0) + 1);
  }
  for (const p of remaining.sort(comparePairs)) {
    if (perTransfer.get(p.transfer.signature) !== 1 || perInvoice.get(p.invoice.id) !== 1) continue;
    result.push({
      invoiceId: p.invoice.id,
      signature: p.transfer.signature,
      received: p.transfer.amount,
      amountClass: 'partial',
      sender: p.transfer.sender,
    });
  }

  return result;
}

export function maskAddress(address: string | null | undefined): string {
  if (!address) return 'unknown';
  if (address.length <= 8) return address;
  return `${address.slice(0, 4)}..${address.slice(-4)}`;
}
