// Version 7.18 — lib/billing-verify.ts
//
// v7.18: Helius pagination fixed and shared with the new reconciler.
// - The cursor parameter is `before-signature` (the old code sent
//   `before`, which Helius does not document, so page 2+ may have
//   repeated page 1).
// - No `type=TRANSFER` filter any more. With a type filter Helius scans
//   only ~50 transactions per call and can answer with an error that
//   carries a continuation signature; the old code treated that as
//   "Helius error" and stopped. Without the filter we read every
//   transaction (newest first) back to the invoice time. Both billing
//   wallets are low-volume, so this costs a few calls at most. The
//   continuation error is still handled in case Helius sends it.
// - fetchIncomingTransfers() returns normalized incoming transfers for
//   lib/billing-reconcile.ts (tolerant matching for API invoices).
// - findMatchingPayment() keeps its exact-amount behaviour for site
//   orders (app/api/verify-payment), now on top of the same fetcher.
//
// Version 7.17 — lib/billing-verify.ts
//
// v7.17: a payment can no longer be credited to the wrong invoice.
// USDC must match exactly in millionths of a dollar (the salt step).
// SOL must match exactly in lamports, which is finer than its salt step.
// If several transfers fit, the closest amount wins, not the first one
// in the page. A signature already stored on any invoice is skipped.
//
// Version 7.16 — lib/billing-verify.ts
//
// v7.16: defense-in-depth — findMatchInPage now independently checks
// each transaction's own `timestamp` field against `sinceSeconds`
// instead of relying solely on Helius's `gte-time` query param to have
// filtered correctly. It's unclear from Helius's docs whether gte-time
// is honored consistently across all response shapes/API versions; if
// it were ever silently ignored, a transaction from BEFORE the invoice
// existed could match by coincidence. Cheap to check, no reason not to.
//
// v7.15: two hardening fixes from external security review:
// 1. Failed-transaction check: Helius's enhanced-transaction objects
//    carry a `transactionError` field (null on success, an error object
//    on a failed/reverted tx). Previously unchecked — a transaction that
//    reverted on-chain but still moved through the mempool with a
//    matching nominal transfer amount in its (unexecuted) instructions
//    could have been treated as a valid payment. Now skipped explicitly.
// 2. Pagination: previously only ever looked at the single most recent
//    page (Helius returns at most 100 results per call). If the
//    recipient wallet received more than 100 other transactions since
//    the invoice was created before the real payment came in, the real
//    match could have been sitting on a page we never requested. Now
//    walks up to MAX_PAGES older pages via the `before` cursor, stopping
//    as soon as a match is found or a short page signals no more data.
//
// Same approach as the existing app/api/verify-payment/route.js (NOT
// modified — this is new, separate code): poll Helius's
// addresses/{wallet}/transactions for a transfer matching the expected
// amount, method, and time window.
//
// Key difference: the site's existing verifier uses a 5% tolerance,
// fine when amounts float naturally with live SOL/MRDT prices. Our
// invoice amounts are deliberately salted to be unique (see
// lib/billing-pricing.ts), so this uses a tight, currency-appropriate
// tolerance instead — loose enough for float rounding, nowhere near
// loose enough to match a different invoice.

import { SOL_SALT_SCALE, USDC_SALT_SCALE, type Currency } from '@/lib/billing-pricing';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { BILLING_WALLET, LAMPORTS_PER_SOL, MRDT_MINT, USDC_MINT } from '@/lib/payment-config';
import type { IncomingTransfer } from '@/lib/billing-match';

const RECIPIENT_WALLET = BILLING_WALLET;

// MRDT invoices are whole tokens, so half a token only covers float
// rounding. USDC and SOL are not in this table: they must match exactly
// (see amountsMatch), because their salt step is smaller than the old
// 0.00005 / 0.000001 windows.
const TOLERANCE: Record<string, number> = {
  MRDT: 0.5,
};

// Helius returns at most 100 transactions per call. MAX_PAGES bounds
// total work per verify-payment poll (500 transactions / ~5 Helius
// calls worst case) — a wallet receiving more than that many OTHER
// transfers in the window between invoice creation and payment is an
// edge case not handled here; documented, not silently unbounded.
const PAGE_LIMIT = 100;
const MAX_PAGES = 10;

export interface PaymentMatch {
  found: boolean;
  signature?: string;
  received?: number;
  reason?: string;
  // true when the check could not be completed (e.g. the database was
  // unreachable). The payment may exist; callers must not expire the
  // invoice and should ask the client to retry later.
  temporaryError?: boolean;
}

function isFailedTx(tx: any): boolean {
  // Helius enhanced-transactions: `transactionError` is null on success,
  // an error object (or occasionally a truthy non-null value) if the
  // transaction reverted on-chain. A reverted tx never actually moved
  // funds and must never count as a payment match.
  return tx.transactionError != null;
}

const CONTINUATION_RE = /parameter set to ([1-9A-HJ-NP-Za-km-z]{32,100})/;

export interface HeliusPage {
  transactions: any[] | null;
  // Set when Helius answered "no events in this search window, continue
  // from <signature>" instead of returning an array.
  continueFrom?: string;
  reason?: string;
}

// v7.19: primary host is mainnet.helius-rpc.com (current docs); the old
// api.helius.xyz stays as a fallback if the primary errors.
const HELIUS_BASES = ['https://mainnet.helius-rpc.com', 'https://api.helius.xyz'];

async function fetchHeliusPageFrom(
  base: string,
  apiKey: string,
  wallet: string,
  sinceSeconds: number,
  before: string | undefined,
): Promise<HeliusPage> {
  const url = new URL(`${base}/v0/addresses/${wallet}/transactions`);
  url.searchParams.set('api-key', apiKey);
  url.searchParams.set('token-accounts', 'balanceChanged');
  url.searchParams.set('gte-time', String(sinceSeconds));
  url.searchParams.set('limit', String(PAGE_LIMIT));
  if (before) url.searchParams.set('before-signature', before);

  let response: Response;
  try {
    response = await fetch(url.toString(), { signal: AbortSignal.timeout(10000) });
  } catch (e: any) {
    return { transactions: null, reason: e.message || 'Helius fetch failed' };
  }

  let data: any = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (data && !Array.isArray(data) && typeof data.error === 'string') {
    const m = data.error.match(CONTINUATION_RE);
    if (m) return { transactions: [], continueFrom: m[1] };
  }

  if (!response.ok) {
    return { transactions: null, reason: `Helius error: ${response.status}` };
  }
  if (!Array.isArray(data)) {
    return { transactions: null, reason: 'Unexpected Helius response shape' };
  }
  return { transactions: data };
}

export async function fetchHeliusPage(
  apiKey: string,
  wallet: string,
  sinceSeconds: number,
  before: string | undefined,
): Promise<HeliusPage> {
  let last: HeliusPage = { transactions: null, reason: 'Helius fetch failed' };
  for (const base of HELIUS_BASES) {
    const page = await fetchHeliusPageFrom(base, apiKey, wallet, sinceSeconds, before);
    if (page.transactions) return page;
    last = page;
    console.warn(`[billing-verify] ${base} failed (${page.reason}) — trying next host`);
  }
  return last;
}

export interface TransferScan {
  transfers: IncomingTransfer[];
  ok: boolean;
  reason?: string;
}

// All successful incoming SOL / USDC / MRDT transfers to `wallet` since
// `sinceSeconds`, one entry per (signature, currency) with amounts summed.
// Transactions the wallet itself paid the fee for (its own swaps or
// sends) are skipped: they are never customer payments.
export async function fetchIncomingTransfers(wallet: string, sinceSeconds: number): Promise<TransferScan> {
  const apiKey = process.env.HELIUS_API_KEY;
  if (!apiKey) return { transfers: [], ok: false, reason: 'HELIUS_API_KEY missing' };

  const transfers: IncomingTransfer[] = [];
  let before: string | undefined;

  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await fetchHeliusPage(apiKey, wallet, sinceSeconds, before);
    if (!result.transactions) return { transfers, ok: false, reason: result.reason || 'Helius fetch failed' };
    if (result.continueFrom) {
      before = result.continueFrom;
      continue;
    }
    const txs = result.transactions;
    if (txs.length === 0) return { transfers, ok: true };

    for (const tx of txs) transfers.push(...normalizeIncoming(tx, wallet, sinceSeconds));

    const oldest = txs[txs.length - 1];
    if (txs.length < PAGE_LIMIT) return { transfers, ok: true };
    if (typeof oldest?.timestamp === 'number' && oldest.timestamp < sinceSeconds) return { transfers, ok: true };
    if (typeof oldest?.signature !== 'string') return { transfers, ok: true };
    before = oldest.signature;
  }
  // Ran out of pages: report what we saw but flag it, so callers never
  // treat "not found" as final (an invoice is never expired on this).
  console.warn(`[billing-verify] stopped after ${MAX_PAGES} Helius pages for ${wallet}`);
  return { transfers, ok: false, reason: 'Too many transactions to scan' };
}

// Every account the transaction touched, for Solana Pay reference
// matching: Helius lists them in accountData[] and in each instruction's
// accounts[] (also inner instructions).
export function collectAccountKeys(tx: any): string[] {
  const keys = new Set<string>();
  const addList = (list: unknown) => {
    if (Array.isArray(list)) for (const k of list) if (typeof k === 'string') keys.add(k);
  };
  for (const d of tx?.accountData ?? []) if (typeof d?.account === 'string') keys.add(d.account);
  for (const ix of tx?.instructions ?? []) {
    addList(ix?.accounts);
    for (const inner of ix?.innerInstructions ?? []) addList(inner?.accounts);
  }
  return [...keys];
}

export function normalizeIncoming(tx: any, wallet: string, sinceSeconds: number): IncomingTransfer[] {
  if (!tx || isFailedTx(tx)) return [];
  if (typeof tx.signature !== 'string' || tx.signature.length === 0) return [];
  if (typeof tx.timestamp === 'number' && tx.timestamp < sinceSeconds) return [];
  if (tx.feePayer === wallet) return [];
  const timestamp = typeof tx.timestamp === 'number' ? tx.timestamp : Math.floor(Date.now() / 1000);

  const sums: Partial<Record<Currency, { amount: number; sender: string | null }>> = {};
  const add = (currency: Currency, amount: number, sender: string | null) => {
    if (!Number.isFinite(amount) || amount <= 0) return;
    const cur = sums[currency] ?? { amount: 0, sender: null };
    cur.amount += amount;
    cur.sender = cur.sender ?? sender;
    sums[currency] = cur;
  };

  for (const t of tx.tokenTransfers ?? []) {
    if (t?.toUserAccount !== wallet || t?.fromUserAccount === wallet) continue;
    const amount = parseFloat(t.tokenAmount ?? t.amount ?? 0);
    if (t.mint === USDC_MINT) add('USDC', amount, t.fromUserAccount ?? null);
    else if (t.mint === MRDT_MINT) add('MRDT', amount, t.fromUserAccount ?? null);
  }
  for (const t of tx.nativeTransfers ?? []) {
    if (t?.toUserAccount !== wallet || t?.fromUserAccount === wallet) continue;
    add('SOL', Number(t.amount || 0) / LAMPORTS_PER_SOL, t.fromUserAccount ?? null);
  }

  const accountKeys = collectAccountKeys(tx);

  return (Object.keys(sums) as Currency[]).map((currency) => ({
    signature: tx.signature,
    timestamp,
    currency,
    accountKeys,
    amount: currency === 'USDC' ? Math.round(sums[currency]!.amount * 1e6) / 1e6 : sums[currency]!.amount,
    sender: sums[currency]!.sender,
  }));
}

interface AmountCandidate {
  signature: string;
  received: number;
  delta: number;
}

function sameScale(received: number, expected: number, scale: number): boolean {
  if (!Number.isFinite(received) || !Number.isFinite(expected)) return false;
  return Math.round(received * scale) === Math.round(expected * scale);
}

function collectCandidates(
  transactions: any[],
  expectedAmount: number,
  currency: 'SOL' | 'MRDT' | 'USDC',
  sinceSeconds: number,
): AmountCandidate[] {
  const found: AmountCandidate[] = [];
  const mrdtTolerance = TOLERANCE.MRDT;

  for (const tx of transactions) {
    if (isFailedTx(tx)) continue;
    if (typeof tx.signature !== 'string' || tx.signature.length === 0) continue;

    // Defense-in-depth: don't rely solely on Helius's gte-time query
    // param having filtered correctly — independently skip anything
    // that claims to predate the invoice.
    if (typeof tx.timestamp === 'number' && tx.timestamp < sinceSeconds) continue;

    if (currency === 'MRDT' && tx.tokenTransfers?.length) {
      for (const transfer of tx.tokenTransfers) {
        if (transfer.mint === MRDT_MINT && transfer.toUserAccount === RECIPIENT_WALLET) {
          const received = parseFloat(transfer.tokenAmount ?? transfer.amount ?? 0);
          const delta = Math.abs(received - expectedAmount);
          if (delta <= mrdtTolerance) found.push({ signature: tx.signature, received, delta });
        }
      }
    }

    if (currency === 'USDC' && tx.tokenTransfers?.length) {
      for (const transfer of tx.tokenTransfers) {
        if (transfer.mint === USDC_MINT && transfer.toUserAccount === RECIPIENT_WALLET) {
          const received = parseFloat(transfer.tokenAmount ?? transfer.amount ?? 0);
          // Exact millionths of a dollar. The salt step is one millionth,
          // so a neighboring invoice is a whole step away and cannot fit.
          if (sameScale(received, expectedAmount, USDC_SALT_SCALE)) {
            found.push({ signature: tx.signature, received, delta: Math.abs(received - expectedAmount) });
          }
        }
      }
    }

    if (currency === 'SOL' && tx.nativeTransfers?.length) {
      for (const transfer of tx.nativeTransfers) {
        if (transfer.toUserAccount === RECIPIENT_WALLET) {
          const receivedLamports = Number(transfer.amount || 0);
          const saltSteps = Math.round(expectedAmount * SOL_SALT_SCALE);
          const expectedLamports = saltSteps * (LAMPORTS_PER_SOL / SOL_SALT_SCALE);
          // Lamports are finer than the 0.000001 SOL salt step, so an
          // exact lamport match is stricter than half a salt step.
          if (Number.isSafeInteger(receivedLamports) && receivedLamports === expectedLamports) {
            const receivedSol = receivedLamports / LAMPORTS_PER_SOL;
            found.push({ signature: tx.signature, received: receivedSol, delta: Math.abs(receivedSol - expectedAmount) });
          }
        }
      }
    }
  }
  return found;
}

// One on-chain signature can pay at most one invoice. Checked against
// both tables that credit this same wallet, so a site order and an API
// invoice cannot claim the same transaction.
async function dropUsedSignatures(candidates: AmountCandidate[]): Promise<AmountCandidate[] | null> {
  const signatures = [...new Set(candidates.map((c) => c.signature))];
  if (signatures.length === 0) return [];

  const used = new Set<string>();
  for (let i = 0; i < signatures.length; i += 50) {
    const chunk = signatures.slice(i, i + 50);
    for (const table of ['risk_api_payments', 'site_orders']) {
      const { data, error } = await supabaseAdmin.from(table).select('tx_signature').in('tx_signature', chunk);
      if (error) {
        console.error('[billing-verify] could not check whether the signature was already used:', error.message);
        return null;
      }
      for (const row of data ?? []) {
        if (row.tx_signature) used.add(row.tx_signature);
      }
    }
  }
  return candidates.filter((c) => !used.has(c.signature));
}

export async function findMatchingPayment(
  expectedAmount: number,
  currency: 'SOL' | 'MRDT' | 'USDC',
  sinceMs: number,
): Promise<PaymentMatch> {
  const apiKey = process.env.HELIUS_API_KEY;
  if (!apiKey) {
    return { found: false, reason: 'HELIUS_API_KEY missing' };
  }

  const sinceSeconds = Math.floor(sinceMs / 1000) - 10; // 10s clock-sync buffer, same as the site's verifier

  let before: string | undefined;
  let lastReason = 'No matching transaction found';
  const candidates: AmountCandidate[] = [];

  for (let page = 0; page < MAX_PAGES; page++) {
    const { transactions, reason, continueFrom } = await fetchHeliusPage(apiKey, RECIPIENT_WALLET, sinceSeconds, before);

    if (continueFrom) {
      before = continueFrom;
      continue;
    }

    if (!transactions) {
      // A transient fetch/parse error on this page — stop paginating
      // rather than risk skipping past the real match on a retry with a
      // shifted cursor; the client's poll loop will just try again.
      return { found: false, reason: reason || 'Helius fetch failed' };
    }

    if (transactions.length === 0) {
      lastReason = page === 0 ? 'No recent transactions found' : lastReason;
      break; // exhausted — no more pages to walk
    }

    candidates.push(...collectCandidates(transactions, expectedAmount, currency, sinceSeconds));

    if (transactions.length < PAGE_LIMIT) break; // short page — this was the last one

    before = transactions[transactions.length - 1].signature;
  }

  if (candidates.length === 0) {
    return { found: false, reason: lastReason };
  }

  const unused = await dropUsedSignatures(candidates);
  if (unused === null) {
    return { found: false, temporaryError: true, reason: 'Temporary error, please try again later' };
  }
  if (unused.length === 0) {
    return { found: false, reason: 'No matching transaction found' };
  }

  // Equal closeness keeps the first one seen. Pages are newest-first,
  // and Array.sort is stable, so a tie stays on the newest transfer.
  unused.sort((a, b) => a.delta - b.delta);
  const best = unused[0];
  return { found: true, signature: best.signature, received: best.received };
}
