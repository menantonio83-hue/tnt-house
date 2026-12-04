// Version 2.0 — lib/billing-match.ts
//
// Pure matching between incoming on-chain transfers and open invoices
// (risk_api_payments). No network, no database: easy to test, and the
// same function runs in the user's verify poll and in the cron, so both
// always reach the same answer.
//
// AMOUNT RULES (expected = the invoice's salted pay_amount)
//   underpay tolerance  f = clamp( max(1%, $0.50 / usd_amount), 1%..10% )
//     The fixed part covers exchanges that take a flat withdrawal fee.
//     It is a USD value turned into a fraction through the invoice's own
//     usd_amount, so it works the same for SOL, USDC and MRDT:
//       $5 invoice  -> 10% (cap)    $10 -> 5%    $45 -> 1.1%
//   exact    received equals expected to the currency's smallest unit
//   within   expected*(1-f) <= received <= expected*1.5  -> CREDIT
//   partial  50% of expected <= received < expected*(1-f) -> recorded,
//            never credits by itself (see top-ups below)
//   review   5%..50% of expected, or more than 1.5x      -> needs_review
//            (money arrived; the owner decides, nothing is credited)
//   dust     below 5% of expected                         -> ignored
//   Overpay: a credit with received > expected*1.02 records the extra
//   (overpaid) so the owner can refund it or give credit. No auto refund.
//
// COLLISIONS: the tolerance is far wider than the salt step, so one
// transfer can fit several pending invoices of the same currency.
//   - exact matches first, then the smallest relative difference, then the
//     invoice created closest before the transfer;
//   - one invoice gets at most one transfer, one signature pays at most
//     one invoice;
//   - a NON-exact transfer whose two best invoices are within 0.2% of each
//     other is AMBIGUOUS: not credited, the owner is alerted instead.
//   Signatures already stored in the database are removed before this
//   runs, and the DB unique index on tx_signature is the final guard.
//
// PARTIAL TOP-UPS: an invoice in status 'partial' has receipts (signature,
// payer, amount). A later transfer from the SAME payer within the window is
// added to the receipts; when the sum reaches the 'within' range the
// invoice is confirmed. A partial alone never activates anything.
//
// LEFTOVERS: a transfer nobody claimed, inside exactly one invoice's
// window and at least 5% of its amount, becomes needs_review on that
// invoice. Inside several windows -> ambiguous alert. Inside none -> ignored.
//
// TIME: a transfer can only pay an invoice created before it (10 s clock
// buffer) and at most LATE_PAYMENT_WINDOW_HOURS after (72 h). Partial
// invoices keep collecting top-ups for PARTIAL_TOPUP_WINDOW_HOURS (7 days).

import type { Currency } from '@/lib/billing-pricing';

export const UNDERPAY_TOLERANCE_FRACTION = 0.01; // 1%
export const UNDERPAY_FIXED_USD = 0.5;
export const UNDERPAY_MAX_FRACTION = 0.1; // never forgive more than 10%
export const OVERPAY_MAX_FACTOR = 1.5;
export const OVERPAY_NOTICE_FRACTION = 0.02; // record + alert above +2%
export const PARTIAL_MIN_FRACTION = 0.5;
export const DUST_FRACTION = 0.05;
export const AMBIGUITY_MARGIN = 0.002; // 0.2% of expected
export const LATE_PAYMENT_WINDOW_HOURS = 72;
export const PARTIAL_TOPUP_WINDOW_HOURS = 168;
export const CLOCK_BUFFER_SECONDS = 10;

const UNIT: Record<Currency, number> = {
  USDC: 1_000_000,
  SOL: 1_000_000_000, // lamports
  MRDT: 1,
};

export type AmountClass = 'exact' | 'within' | 'partial' | 'review' | 'dust';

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
  usd_amount?: number;
  created_at: string;
  status?: string;
}

export interface ReceiptLite {
  invoiceId: string;
  payer: string | null;
  amount: number;
}

export type AssignmentAction = 'confirm' | 'partial' | 'review';

export interface Assignment {
  invoiceId: string;
  signature: string;
  received: number; // this transfer
  total: number; // this transfer plus earlier receipts from the same payer
  sender: string | null;
  action: AssignmentAction;
  amountClass: 'exact' | 'within' | 'topup' | 'partial' | 'review';
  overpaid: number; // currency units over expected, 0 if not worth recording
}

export interface Ambiguous {
  transfer: IncomingTransfer;
  candidates: string[];
}

export interface MatchResult {
  assignments: Assignment[];
  ambiguous: Ambiguous[];
  ignored: IncomingTransfer[];
}

export function underpayFraction(usdAmount?: number): number {
  const fixed = usdAmount && usdAmount > 0 ? UNDERPAY_FIXED_USD / usdAmount : 0;
  return Math.min(Math.max(UNDERPAY_TOLERANCE_FRACTION, fixed), UNDERPAY_MAX_FRACTION);
}

function toUnits(value: number, currency: Currency): number {
  if (currency === 'MRDT') return Math.round(value);
  return Math.round(value * UNIT[currency]);
}

export function classifyAmount(
  received: number,
  expected: number,
  currency: Currency,
  usdAmount?: number,
): AmountClass {
  if (!Number.isFinite(received) || !Number.isFinite(expected) || expected <= 0 || received <= 0) return 'dust';

  if (currency === 'MRDT') {
    if (Math.abs(received - expected) <= 0.5) return 'exact';
  } else if (toUnits(received, currency) === toUnits(expected, currency)) {
    return 'exact';
  }

  const minWithin = expected * (1 - underpayFraction(usdAmount));
  if (received >= minWithin && received <= expected * OVERPAY_MAX_FACTOR) return 'within';
  if (received >= expected * PARTIAL_MIN_FRACTION && received < minWithin) return 'partial';
  if (received < expected * DUST_FRACTION) return 'dust';
  return 'review'; // 5%..50%, or above 1.5x
}

export function overpaidAmount(total: number, expected: number): number {
  return total > expected * (1 + OVERPAY_NOTICE_FRACTION) ? total - expected : 0;
}

function invoiceSeconds(invoice: OpenInvoice): number {
  return Math.floor(new Date(invoice.created_at).getTime() / 1000);
}

export function inTimeWindow(transfer: IncomingTransfer, invoice: OpenInvoice): boolean {
  const created = invoiceSeconds(invoice);
  if (!Number.isFinite(created)) return false;
  if (transfer.timestamp < created - CLOCK_BUFFER_SECONDS) return false;
  const hours = invoice.status === 'partial' ? PARTIAL_TOPUP_WINDOW_HOURS : LATE_PAYMENT_WINDOW_HOURS;
  return transfer.timestamp <= created + hours * 3600;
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
  if (a.invoice.id !== b.invoice.id) return a.invoice.id < b.invoice.id ? -1 : 1;
  return a.transfer.signature < b.transfer.signature ? -1 : a.transfer.signature > b.transfer.signature ? 1 : 0;
}

function round(value: number, currency: Currency): number {
  const scale = currency === 'MRDT' ? 1 : UNIT[currency];
  return Math.round(value * scale) / scale;
}

export function assignTransfers(
  invoices: OpenInvoice[],
  transfers: IncomingTransfer[],
  receipts: ReceiptLite[] = [],
): MatchResult {
  const assignments: Assignment[] = [];
  const usedInvoices = new Set<string>();
  const usedSignatures = new Set<string>();

  // ---- 1. top-ups: same payer adds to a partial invoice ----
  for (const inv of invoices.filter((i) => i.status === 'partial')) {
    const mine = receipts.filter((r) => r.invoiceId === inv.id && r.payer);
    const payers = [...new Set(mine.map((r) => r.payer as string))];
    for (const payer of payers) {
      let sum = mine.filter((r) => r.payer === payer).reduce((acc, r) => acc + r.amount, 0);
      const candidates = transfers
        .filter(
          (t) =>
            !usedSignatures.has(t.signature) &&
            t.currency === inv.currency &&
            t.sender === payer &&
            inTimeWindow(t, inv),
        )
        .sort((a, b) => a.timestamp - b.timestamp || (a.signature < b.signature ? -1 : 1));
      for (const t of candidates) {
        if (usedInvoices.has(inv.id)) break;
        sum = round(sum + t.amount, inv.currency);
        usedSignatures.add(t.signature);
        const cls = classifyAmount(sum, inv.pay_amount, inv.currency, inv.usd_amount);
        const base = { invoiceId: inv.id, signature: t.signature, received: t.amount, total: sum, sender: t.sender };
        if (cls === 'exact' || cls === 'within') {
          usedInvoices.add(inv.id);
          assignments.push({
            ...base,
            action: 'confirm',
            amountClass: 'topup',
            overpaid: overpaidAmount(sum, inv.pay_amount),
          });
        } else if (cls === 'review') {
          usedInvoices.add(inv.id);
          assignments.push({ ...base, action: 'review', amountClass: 'review', overpaid: 0 });
        } else {
          assignments.push({ ...base, action: 'partial', amountClass: 'partial', overpaid: 0 });
        }
      }
    }
    // A partial invoice only ever takes same-payer top-ups.
    usedInvoices.add(inv.id);
  }

  // ---- 2. normal pairs for pending / expired / needs_review invoices ----
  const open = invoices.filter((i) => i.status !== 'partial');
  const full: Pair[] = [];
  const partial: Pair[] = [];
  for (const invoice of open) {
    for (const transfer of transfers) {
      if (usedSignatures.has(transfer.signature)) continue;
      if (transfer.currency !== invoice.currency) continue;
      if (!inTimeWindow(transfer, invoice)) continue;
      const amountClass = classifyAmount(transfer.amount, invoice.pay_amount, invoice.currency, invoice.usd_amount);
      if (amountClass === 'review' || amountClass === 'dust') continue;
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

  // Exact matches are decided first: an exact payer must never lose to a
  // fee-shortened transfer, and an invoice they claim is out of the game.
  const exactPairs = full.filter((p) => p.amountClass === 'exact').sort(comparePairs);
  for (const pair of exactPairs) {
    if (usedInvoices.has(pair.invoice.id) || usedSignatures.has(pair.transfer.signature)) continue;
    usedInvoices.add(pair.invoice.id);
    usedSignatures.add(pair.transfer.signature);
    assignments.push({
      invoiceId: pair.invoice.id,
      signature: pair.transfer.signature,
      received: pair.transfer.amount,
      total: pair.transfer.amount,
      sender: pair.transfer.sender,
      action: 'confirm',
      amountClass: 'exact',
      overpaid: 0,
    });
  }

  // Ambiguity among what is left: a non-exact transfer that fits two
  // still-free invoices almost equally is not guessed.
  const nonExact = full.filter(
    (p) =>
      p.amountClass !== 'exact' && !usedInvoices.has(p.invoice.id) && !usedSignatures.has(p.transfer.signature),
  );
  const ambiguousCandidates = new Map<string, string[]>();
  const byTransfer = new Map<string, Pair[]>();
  for (const p of nonExact) byTransfer.set(p.transfer.signature, [...(byTransfer.get(p.transfer.signature) ?? []), p]);
  for (const [sig, pairs] of byTransfer) {
    if (pairs.length < 2) continue;
    const sorted = [...pairs].sort(comparePairs);
    if (sorted[1].relDelta - sorted[0].relDelta < AMBIGUITY_MARGIN) {
      ambiguousCandidates.set(sig, pairs.map((p) => p.invoice.id));
    }
  }
  const usable = nonExact.filter((p) => !ambiguousCandidates.has(p.transfer.signature));

  usable.sort(comparePairs);
  for (const pair of usable) {
    if (usedInvoices.has(pair.invoice.id) || usedSignatures.has(pair.transfer.signature)) continue;
    usedInvoices.add(pair.invoice.id);
    usedSignatures.add(pair.transfer.signature);
    assignments.push({
      invoiceId: pair.invoice.id,
      signature: pair.transfer.signature,
      received: pair.transfer.amount,
      total: pair.transfer.amount,
      sender: pair.transfer.sender,
      action: 'confirm',
      amountClass: 'within',
      overpaid: overpaidAmount(pair.transfer.amount, pair.invoice.pay_amount),
    });
  }

  // ---- 3. partial payments, only when there is no doubt ----
  const remaining = partial.filter(
    (p) =>
      !usedInvoices.has(p.invoice.id) &&
      !usedSignatures.has(p.transfer.signature) &&
      !ambiguousCandidates.has(p.transfer.signature),
  );
  const perTransfer = new Map<string, number>();
  const perInvoice = new Map<string, number>();
  for (const p of remaining) {
    perTransfer.set(p.transfer.signature, (perTransfer.get(p.transfer.signature) ?? 0) + 1);
    perInvoice.set(p.invoice.id, (perInvoice.get(p.invoice.id) ?? 0) + 1);
  }
  for (const p of [...remaining].sort(comparePairs)) {
    if (perTransfer.get(p.transfer.signature) !== 1 || perInvoice.get(p.invoice.id) !== 1) continue;
    usedInvoices.add(p.invoice.id);
    usedSignatures.add(p.transfer.signature);
    assignments.push({
      invoiceId: p.invoice.id,
      signature: p.transfer.signature,
      received: p.transfer.amount,
      total: p.transfer.amount,
      sender: p.transfer.sender,
      action: 'partial',
      amountClass: 'partial',
      overpaid: 0,
    });
  }

  // ---- 4. leftovers: never silently ignore real money ----
  const ambiguous: Ambiguous[] = [];
  const ignored: IncomingTransfer[] = [];
  // Snapshot: several unclaimed transfers may land on the same invoice.
  const claimedInvoices = new Set(usedInvoices);
  for (const transfer of transfers) {
    if (usedSignatures.has(transfer.signature)) continue;
    const forced = ambiguousCandidates.get(transfer.signature);
    if (forced) {
      ambiguous.push({ transfer, candidates: forced });
      continue;
    }
    const candidates = open.filter(
      (inv) =>
        !claimedInvoices.has(inv.id) &&
        inv.currency === transfer.currency &&
        inTimeWindow(transfer, inv) &&
        transfer.amount >= inv.pay_amount * DUST_FRACTION,
    );
    if (candidates.length === 0) {
      ignored.push(transfer);
    } else if (candidates.length === 1) {
      usedSignatures.add(transfer.signature);
      assignments.push({
        invoiceId: candidates[0].id,
        signature: transfer.signature,
        received: transfer.amount,
        total: transfer.amount,
        sender: transfer.sender,
        action: 'review',
        amountClass: 'review',
        overpaid: 0,
      });
    } else {
      ambiguous.push({ transfer, candidates: candidates.map((c) => c.id) });
    }
  }

  return { assignments, ambiguous, ignored };
}

export function maskAddress(address: string | null | undefined): string {
  if (!address) return 'unknown';
  if (address.length <= 8) return address;
  return `${address.slice(0, 4)}..${address.slice(-4)}`;
}
