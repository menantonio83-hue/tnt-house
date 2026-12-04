// Version 2.0 — lib/billing-match.ts
//
// Pure matching between incoming on-chain transfers and open invoices
// (risk_api_payments). No network, no database: easy to test, and the
// same function runs in the user's verify poll and in the cron, so both
// always reach the same answer.
//
// HOW A TRANSFER IS MATCHED TO AN INVOICE (strongest first)
//   1. REFERENCE: the transfer's account keys contain the invoice's Solana
//      Pay reference (a random public key made per invoice). Sure binding;
//      any amount is accepted as a receipt, receipts are summed (invoice
//      currency), and the invoice is credited when the sum reaches the
//      accepted range.
//   2. EXACT salted amount: every invoice has a unique random tail.
//   3. RANGE: amount inside the accepted range of exactly one free invoice.
//      A transfer inside the accepted range of MORE THAN ONE free invoice
//      is ambiguous unless it can be told apart by a previous receipt from
//      the same payer; if not -> alert, nothing is credited.
//   (Same-payer top-ups of a 'partial' invoice are a secondary rule, see
//   below.)
//
// AMOUNT RULES (expected = the invoice's salted pay_amount)
//   All comparisons are in the INVOICE CURRENCY. The SOL / MRDT amount was
//   fixed at invoice creation (resolveBaseAmount at the live rate of that
//   moment, stored as pay_amount) and the credit is the invoice's fixed
//   usd_amount, so later price moves cannot change a match. The same holds
//   for 7-day partial top-ups: the running total is in invoice currency.
//   underpay tolerance  f = clamp( max(1%, $0.50 / usd_amount), 1%..10% )
//     The fixed part covers exchanges that take a flat withdrawal fee. It
//     is turned into a fraction through the invoice's own usd_amount:
//       $5 invoice  -> 10% (cap)    $10 -> 5%    $45 -> 1.1%
//   exact    received equals expected to the currency's smallest unit
//   within   expected*(1-f) <= received <= expected*1.5  -> CREDIT
//   partial  50% of expected <= received < expected*(1-f) -> recorded,
//            never credits by itself
//   review   more than 1.5x expected                      -> needs_review
//   Credits below the exact amount are counted (underpaid_credited /
//   underpaid_usd in the reconcile summary) so systematic short-paying is
//   visible. Overpay is written to the ledger columns above +0.1%; the
//   owner is alerted only above max(2%, $1) (see billing-reconcile).
//
// WHAT NEVER BECOMES needs_review (it is only logged): a transfer from our
// own / configured addresses, below max(50% of the invoice, $1), on an
// invoice that already has its one alert, or with no invoice window around
// it. Only USDC, SOL (native) and MRDT are ever read as payments.
//
// PARTIAL TOP-UPS (secondary rule, no reference on the transfer): an invoice
// in status 'partial' has receipts (signature, payer owner wallet, amount).
// A later transfer from the SAME payer within the window is added up, unless
// that payer is "shared" (its receipts belong to more than one key — an
// exchange hot wallet or a shared wallet). Shared payers need a reference
// or the exact amount. A partial alone never activates anything.
//
// TIME: a transfer can only pay an invoice created before it (10 s clock
// buffer) and at most LATE_PAYMENT_WINDOW_HOURS after (72 h). Partial
// invoices keep collecting top-ups for PARTIAL_TOPUP_WINDOW_HOURS (7 days).
// Signatures already stored in the database are removed before this runs
// and the DB unique index on tx_signature is the final guard.

import type { Currency } from '@/lib/billing-pricing';

export const UNDERPAY_TOLERANCE_FRACTION = 0.01; // 1%
export const UNDERPAY_FIXED_USD = 0.5;
export const UNDERPAY_MAX_FRACTION = 0.1; // never forgive more than 10%
export const OVERPAY_MAX_FACTOR = 1.5;
export const OVERPAY_LEDGER_FRACTION = 0.001; // write to the ledger above +0.1%
export const OVERPAY_ALERT_FRACTION = 0.02; // alert only above max(2%, $1)
export const OVERPAY_ALERT_MIN_USD = 1;
export const REVIEW_MIN_USD = 1;
export const PARTIAL_MIN_FRACTION = 0.5;
export const DUST_FRACTION = 0.05;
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
  sender: string | null; // payer = wallet OWNER (never a token account)
  accountKeys?: string[]; // every account in the transaction (for reference matching)
}

export interface OpenInvoice {
  id: string;
  currency: Currency;
  pay_amount: number;
  usd_amount?: number;
  created_at: string;
  status?: string;
  key_id?: string;
  reference?: string | null;
}

export interface ReceiptLite {
  invoiceId: string;
  payer: string | null;
  amount: number;
  kind?: string; // 'partial' | 'review' | 'payment'
}

export interface MatchOptions {
  // Payers whose receipts belong to several keys: payer alone is no proof.
  sharedPayers?: Set<string>;
  // Senders never flagged for review (our own wallets, configured list).
  excludedSenders?: string[];
}

export type AssignmentAction = 'confirm' | 'partial' | 'review';

export interface Assignment {
  invoiceId: string;
  signature: string;
  received: number; // this transfer
  total: number; // this transfer plus earlier receipts from the same payer
  sender: string | null;
  action: AssignmentAction;
  amountClass: 'exact' | 'within' | 'topup' | 'reference' | 'partial' | 'review';
  overpaid: number; // currency units over expected (ledger), 0 if none
  shortfall: number; // currency units below expected on a credit, 0 if none
}

export interface Ambiguous {
  transfer: IncomingTransfer;
  candidates: string[];
}

export interface MatchResult {
  assignments: Assignment[];
  ambiguous: Ambiguous[];
  ignored: IncomingTransfer[]; // no invoice window around it
  logged: { transfer: IncomingTransfer; reason: string }[]; // filtered, log only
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
  return total > expected * (1 + OVERPAY_LEDGER_FRACTION) ? total - expected : 0;
}

export function shortfallAmount(total: number, expected: number): number {
  return total < expected * (1 - OVERPAY_LEDGER_FRACTION) ? expected - total : 0;
}

// USD value of an overpay, through the invoice's own rate (usd/pay_amount).
export function overpaidUsdOf(overpaid: number, expected: number, usdAmount: number | undefined): number {
  return usdAmount && expected > 0 ? (overpaid / expected) * usdAmount : 0;
}

export function shouldAlertOverpay(overpaid: number, expected: number, usdAmount: number | undefined): boolean {
  if (overpaid <= 0) return false;
  const usd = overpaidUsdOf(overpaid, expected, usdAmount);
  const threshold = Math.max(OVERPAY_ALERT_FRACTION * (usdAmount ?? 0), OVERPAY_ALERT_MIN_USD);
  return usd > threshold;
}

// $1 expressed in the invoice currency.
function oneUsdIn(inv: OpenInvoice): number {
  return inv.usd_amount && inv.usd_amount > 0 ? (inv.pay_amount / inv.usd_amount) * REVIEW_MIN_USD : 0;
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

function byTime(a: IncomingTransfer, b: IncomingTransfer): number {
  return a.timestamp - b.timestamp || (a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0);
}

export function assignTransfers(
  invoices: OpenInvoice[],
  transfers: IncomingTransfer[],
  receipts: ReceiptLite[] = [],
  options: MatchOptions = {},
): MatchResult {
  const sharedPayers = options.sharedPayers ?? new Set<string>();
  const excluded = new Set(options.excludedSenders ?? []);
  const assignments: Assignment[] = [];
  const usedInvoices = new Set<string>();
  const usedSignatures = new Set<string>();
  const ordered = [...transfers].sort(byTime);

  const confirmAssignment = (
    inv: OpenInvoice,
    t: IncomingTransfer,
    total: number,
    amountClass: Assignment['amountClass'],
  ): Assignment => ({
    invoiceId: inv.id,
    signature: t.signature,
    received: t.amount,
    total,
    sender: t.sender,
    action: 'confirm',
    amountClass,
    overpaid: overpaidAmount(total, inv.pay_amount),
    shortfall: shortfallAmount(total, inv.pay_amount),
  });
  const plain = (
    inv: OpenInvoice,
    t: IncomingTransfer,
    total: number,
    action: AssignmentAction,
  ): Assignment => ({
    invoiceId: inv.id,
    signature: t.signature,
    received: t.amount,
    total,
    sender: t.sender,
    action,
    amountClass: action === 'partial' ? 'partial' : 'review',
    overpaid: 0,
    shortfall: 0,
  });

  // ---- 0. REFERENCE: sure binding, receipts are summed ----
  for (const inv of invoices) {
    if (!inv.reference) continue;
    const refTransfers = ordered.filter(
      (t) =>
        !usedSignatures.has(t.signature) &&
        t.currency === inv.currency &&
        t.accountKeys?.includes(inv.reference as string) &&
        inTimeWindow(t, inv),
    );
    if (refTransfers.length === 0) continue;
    let sum =
      inv.status === 'partial'
        ? receipts
            .filter((r) => r.invoiceId === inv.id && (r.kind === undefined || r.kind === 'partial'))
            .reduce((acc, r) => acc + r.amount, 0)
        : 0;
    for (const t of refTransfers) {
      if (usedInvoices.has(inv.id) && assignments.some((a) => a.invoiceId === inv.id && a.action !== 'partial')) break;
      sum = round(sum + t.amount, inv.currency);
      usedSignatures.add(t.signature);
      const cls = classifyAmount(sum, inv.pay_amount, inv.currency, inv.usd_amount);
      if (cls === 'exact' || cls === 'within') {
        assignments.push(confirmAssignment(inv, t, sum, 'reference'));
      } else if (sum > inv.pay_amount * OVERPAY_MAX_FACTOR) {
        assignments.push(plain(inv, t, sum, 'review'));
      } else {
        assignments.push(plain(inv, t, sum, 'partial'));
      }
      usedInvoices.add(inv.id);
    }
  }

  // ---- 1. secondary: same payer tops up a partial invoice ----
  for (const inv of invoices.filter((i) => i.status === 'partial' && !usedInvoices.has(i.id))) {
    const mine = receipts.filter(
      (r) => r.invoiceId === inv.id && r.payer && (r.kind === undefined || r.kind === 'partial'),
    );
    const payers = [...new Set(mine.map((r) => r.payer as string))].filter((p) => !sharedPayers.has(p));
    for (const payer of payers) {
      let sum = mine.filter((r) => r.payer === payer).reduce((acc, r) => acc + r.amount, 0);
      const candidates = ordered.filter(
        (t) =>
          !usedSignatures.has(t.signature) &&
          t.currency === inv.currency &&
          t.sender === payer &&
          inTimeWindow(t, inv),
      );
      for (const t of candidates) {
        if (assignments.some((a) => a.invoiceId === inv.id && a.action !== 'partial')) break;
        sum = round(sum + t.amount, inv.currency);
        usedSignatures.add(t.signature);
        const cls = classifyAmount(sum, inv.pay_amount, inv.currency, inv.usd_amount);
        if (cls === 'exact' || cls === 'within') {
          assignments.push(confirmAssignment(inv, t, sum, 'topup'));
        } else if (sum > inv.pay_amount * OVERPAY_MAX_FACTOR) {
          assignments.push(plain(inv, t, sum, 'review'));
        } else {
          assignments.push(plain(inv, t, sum, 'partial'));
        }
      }
    }
    // A partial invoice never takes a stranger's amount-matched transfer.
    usedInvoices.add(inv.id);
  }

  const open = invoices.filter((i) => i.status !== 'partial');
  const isFree = (inv: OpenInvoice) => !usedInvoices.has(inv.id);
  const classOf = (t: IncomingTransfer, inv: OpenInvoice) =>
    classifyAmount(t.amount, inv.pay_amount, inv.currency, inv.usd_amount);
  const windowOf = (t: IncomingTransfer, inv: OpenInvoice) => t.currency === inv.currency && inTimeWindow(t, inv);

  // ---- 2. EXACT salted amount ----
  const exactPairs: { inv: OpenInvoice; t: IncomingTransfer; lag: number }[] = [];
  for (const inv of open) {
    for (const t of ordered) {
      if (usedSignatures.has(t.signature) || !windowOf(t, inv)) continue;
      if (classOf(t, inv) === 'exact') exactPairs.push({ inv, t, lag: t.timestamp - invoiceSeconds(inv) });
    }
  }
  // Closest created-before-the-transfer wins an exact tie (an old expired
  // invoice can share its amount with a newer pending one).
  exactPairs.sort((x, y) => x.lag - y.lag || (x.inv.id < y.inv.id ? -1 : 1));
  for (const { inv, t } of exactPairs) {
    if (!isFree(inv) || usedSignatures.has(t.signature)) continue;
    usedInvoices.add(inv.id);
    usedSignatures.add(t.signature);
    assignments.push(confirmAssignment(inv, t, t.amount, 'exact'));
  }

  // ---- 3. RANGE: exactly one free invoice, or told apart by payer ----
  const forcedAmbiguous = new Map<string, string[]>();
  for (const t of ordered) {
    if (usedSignatures.has(t.signature)) continue;
    const candidates = open.filter((inv) => isFree(inv) && windowOf(t, inv) && classOf(t, inv) === 'within');
    if (candidates.length === 0) continue;
    let chosen: OpenInvoice | null = null;
    if (candidates.length === 1) {
      chosen = candidates[0];
    } else if (t.sender && !sharedPayers.has(t.sender)) {
      const bound = candidates.filter((inv) =>
        receipts.some((r) => r.invoiceId === inv.id && r.payer === t.sender),
      );
      if (bound.length === 1) chosen = bound[0];
    }
    if (chosen) {
      usedInvoices.add(chosen.id);
      usedSignatures.add(t.signature);
      assignments.push(confirmAssignment(chosen, t, t.amount, 'within'));
    } else {
      forcedAmbiguous.set(t.signature, candidates.map((c) => c.id));
    }
  }

  // ---- 4. partial amounts, only when there is no doubt ----
  const partialPairs: { inv: OpenInvoice; t: IncomingTransfer }[] = [];
  for (const inv of open) {
    if (!isFree(inv)) continue;
    for (const t of ordered) {
      if (usedSignatures.has(t.signature) || forcedAmbiguous.has(t.signature) || !windowOf(t, inv)) continue;
      if (classOf(t, inv) === 'partial') partialPairs.push({ inv, t });
    }
  }
  const perTransfer = new Map<string, number>();
  const perInvoice = new Map<string, number>();
  for (const p of partialPairs) {
    perTransfer.set(p.t.signature, (perTransfer.get(p.t.signature) ?? 0) + 1);
    perInvoice.set(p.inv.id, (perInvoice.get(p.inv.id) ?? 0) + 1);
  }
  for (const { inv, t } of partialPairs) {
    if (perTransfer.get(t.signature) !== 1 || perInvoice.get(inv.id) !== 1) continue;
    usedInvoices.add(inv.id);
    usedSignatures.add(t.signature);
    assignments.push(plain(inv, t, t.amount, 'partial'));
  }

  // ---- 5. leftovers: flagged only with strong filters, else logged ----
  const ambiguous: Ambiguous[] = [];
  const ignored: IncomingTransfer[] = [];
  const logged: { transfer: IncomingTransfer; reason: string }[] = [];
  const claimedInvoices = new Set(usedInvoices);
  const flaggedInvoices = new Set<string>();
  for (const t of ordered) {
    if (usedSignatures.has(t.signature)) continue;
    const forced = forcedAmbiguous.get(t.signature);
    if (forced) {
      ambiguous.push({ transfer: t, candidates: forced });
      continue;
    }
    const inWindow = open.filter((inv) => !claimedInvoices.has(inv.id) && windowOf(t, inv));
    if (inWindow.length === 0) {
      ignored.push(t);
      continue;
    }
    if (t.sender && excluded.has(t.sender)) {
      logged.push({ transfer: t, reason: 'sender is one of our own / configured addresses' });
      continue;
    }
    const eligible = inWindow.filter(
      (inv) =>
        inv.status !== 'needs_review' &&
        !flaggedInvoices.has(inv.id) &&
        t.amount >= Math.max(inv.pay_amount * PARTIAL_MIN_FRACTION, oneUsdIn(inv)),
    );
    if (eligible.length === 0) {
      logged.push({ transfer: t, reason: 'below max(50% of invoice, $1), or invoice already flagged' });
      continue;
    }
    if (eligible.length === 1) {
      flaggedInvoices.add(eligible[0].id);
      usedSignatures.add(t.signature);
      assignments.push(plain(eligible[0], t, t.amount, 'review'));
    } else {
      ambiguous.push({ transfer: t, candidates: eligible.map((c) => c.id) });
    }
  }

  return { assignments, ambiguous, ignored, logged };
}

export function maskAddress(address: string | null | undefined): string {
  if (!address) return 'unknown';
  if (address.length <= 8) return address;
  return `${address.slice(0, 4)}..${address.slice(-4)}`;
}
