// Version 7.18 — lib/billing-store.ts
//
// v7.18: receipts (risk_api_payment_receipts) for partial / needs_review
// transfers, generic reopen from expired / partial / needs_review,
// recordConfirmedAmounts (received + overpaid), listPendingSiteOrders.
// Everything that needs migrations/2026-12-04-payment-reconcile.sql
// fails soft when it is not applied.
//
// Version 7.17 — lib/billing-store.ts
//
// v7.17: helpers for the payment reconciler (lib/billing-reconcile.ts):
// listOpenInvoices() (pending + recently expired), reopenExpiredPayment()
// for a late payment on an expired invoice, markPartialPayment() for a
// too-small transfer (needs migrations/2026-12-04-payment-reconcile.sql;
// fails soft without it), and findUsedSignatures(). PaymentStatus gains
// 'partial'.
//
// Version 7.16 — lib/billing-store.ts
//
// v7.16: FIXES A REAL RACE CONDITION found on review of v7.15, before
// anything touched a real database — the exact same bug class this repo
// already hit once with salt-flood/verify-payment.
//
// v7.15's design read the "before" count from key.subscription_cycle_
// calls_used, which lib/api-auth.ts's requireApiKey() had already
// fetched EARLIER in the request — a separate, stale SELECT, not part
// of the same atomic operation as the increment. Two concurrent batch
// requests on the SAME key can both read that same stale "before"
// value, both compute their own free/overage split against it, and
// together under-charge overage credit for calls that were, in
// reality, entirely in overage by the time the second one actually
// landed. Confirmed with a concrete run: usedBefore=997, quota=1000,
// two concurrent batches of 20 each — v7.15's math would charge 17+17=
// 34 overage calls total, when the real number (997+20+20-1000) is 37.
// A 3-call under-charge, real money, not a display glitch.
//
// v7.16 fixes this by moving the "read old count" INSIDE the SQL
// function, using SELECT ... FOR UPDATE to take a row lock at read
// time — so a concurrent call to this function on the SAME key_id
// blocks on that same SELECT until the first call's transaction
// commits, and correctly sees the first call's already-applied result
// as its own "old" value. The function now returns BOTH old_count and
// new_count from that single atomic operation. lib/rate-limit.ts's
// enforceRateLimitBatch() (v3.7) no longer touches key.subscription_
// cycle_calls_used for the batch math at all — it uses only this
// RPC's own old_count.
//
// REQUIRED: run this in the Supabase SQL editor before deploying the
// batch endpoint (STILL not yet applied — sending this specific fix
// out for a second look before it touches a real database, per the
// standing payment-code rule):
//
//   create or replace function increment_subscription_usage_by(p_key_id uuid, p_quota int, p_amount int)
//   returns table(old_count int, new_count int)
//   language plpgsql
//   set search_path = public
//   as $$
//   declare
//     v_old int;
//     v_new int;
//   begin
//     if p_amount <= 0 then
//       raise exception 'p_amount must be positive, got %', p_amount;
//     end if;
//
//     -- FOR UPDATE takes an exclusive row lock at the moment of this
//     -- read. A concurrent call to this same function on the same
//     -- key_id blocks HERE until this transaction commits — that's
//     -- what actually closes the race, not just doing the read and
//     -- the write inside one function body.
//     select subscription_cycle_calls_used into v_old
//     from api_keys
//     where id = p_key_id
//     for update;
//
//     v_new := least(v_old + p_amount, p_quota + 1);
//
//     update api_keys
//     set subscription_cycle_calls_used = v_new
//     where id = p_key_id;
//
//     return query select v_old, v_new;
//   end;
//   $$;
//
// Version 7.15 — lib/billing-store.ts
//
// v7.15: added incrementSubscriptionUsageBy() for the batch endpoint —
// N mints in one call need the subscription cycle counter incremented
// by N, atomically. New SQL function increment_subscription_usage_by(),
// separate from the existing increment_subscription_usage() (still used
// by the single-mint route, untouched). decrementCreditIfSufficient()
// already takes an arbitrary `amount` — no change needed there, the
// batch route just passes overageCount * rate.
//
// SUPERSEDED BY v7.16 above — the function signature this version
// describes (returns int, no row lock) has a real race condition, kept
// here only for the historical record of what the first draft looked
// like before review caught it.
//
// Version 7.14 — lib/billing-store.ts
//
// v7.14: two changes for the anti-salt-flood fix (see the SQL migration
// adding a partial unique index on risk_api_payments(currency,
// pay_amount) WHERE status='pending', and lib/billing-pricing.ts's
// resolveBaseAmount/applySalt split):
// 1. createPaymentInvoice() now returns { payment, collision } instead
//    of a bare PaymentRecord | null — callers need to distinguish "the
//    salted amount collided with another pending invoice, retry with a
//    fresh salt" (collision: true) from any other database error
//    (collision: false, already logged here).
// 2. countPendingInvoicesForKey() backs the per-key pending-invoice cap
//    (MAX_PENDING_INVOICES_PER_KEY in lib/billing-pricing.ts) enforced
//    in app/api/v1/billing/create-invoice — a secondary defense; the
//    unique index above is the actual, unconditional guarantee.
//
// v7.13: added expireStalePendingPayment() — lazy TTL check for invoices
// stuck in 'pending' too long (see lib/billing-pricing.ts's
// PENDING_INVOICE_TTL_MINUTES). Checked on read from
// app/api/v1/billing/verify-payment, same lazy-expiry pattern already
// used by lib/risk-api-cache.ts, not a cron job.
//
// v7.12: fixed the Supabase linter's function_search_path_mutable
// warning on all RPC functions below — applied directly against
// Supabase (ALTER FUNCTION ... SET search_path = public).
//
// v7.10: ConfirmPaymentResult now carries an optional `reason` — the
// confirm_payment() RPC returns one when a claim fails because the
// tx_signature was already used by a different payment row (the hard
// DB-level defense against double-crediting on a rare salt collision).
//
// Supabase access for risk_api_payments and the billing RPC functions.
// Uses the service-role client (lib/supabase-admin.ts) — this table has
// RLS enabled with no anon policies, same lockdown as the rest of the
// Risk-Data API tables.

import { supabaseAdmin as supabase } from '@/lib/supabase-admin';
import type { Currency, InvoiceKind } from '@/lib/billing-pricing';

const TABLE = 'risk_api_payments';

export type PaymentStatus = 'pending' | 'confirmed' | 'expired' | 'partial' | 'needs_review';

export interface PaymentRecord {
  id: string;
  key_id: string;
  kind: InvoiceKind;
  currency: Currency;
  usd_amount: number;
  pay_amount: number;
  status: PaymentStatus;
  tx_signature: string | null;
  created_at: string;
  confirmed_at: string | null;
  // Solana Pay reference (random public key) — null for invoices made
  // before migrations/2026-12-04-payment-reconcile.sql.
  reference?: string | null;
}

export interface CreateInvoiceResult {
  payment: PaymentRecord | null;
  // true = failed specifically because (currency, pay_amount) already
  // has a pending row (the anti-salt-flood unique index) — caller
  // should retry with a freshly-salted amount, NOT surface an error yet.
  collision: boolean;
}

function isCollisionError(error: { code?: string; message?: string }): boolean {
  // Postgres unique_violation is SQLSTATE 23505, surfaced by PostgREST as
  // error.code — checking the message text too as a defensive fallback in
  // case that field isn't populated for some reason.
  return (
    error.code === '23505' ||
    (typeof error.message === 'string' && error.message.includes('duplicate key value violates unique constraint'))
  );
}

function isMissingColumn(error: { code?: string; message?: string }): boolean {
  return (
    error.code === '42703' ||
    error.code === 'PGRST204' ||
    (typeof error.message === 'string' && /column .*reference.* does not exist|could not find the 'reference' column/i.test(error.message))
  );
}

// `reference` (Solana Pay) is stored when the column exists. Before the
// migration the insert is retried without it and the returned record has
// no reference, so the caller shows no reference to the payer.
export async function createPaymentInvoice(
  keyId: string,
  kind: InvoiceKind,
  currency: Currency,
  usdAmount: number,
  payAmount: number,
  reference?: string,
): Promise<CreateInvoiceResult> {
  const base: Record<string, unknown> = { key_id: keyId, kind, currency, usd_amount: usdAmount, pay_amount: payAmount };
  let result = await supabase
    .from(TABLE)
    .insert(reference ? { ...base, reference } : base)
    .select()
    .single();

  if (result.error && reference && isMissingColumn(result.error) && !isCollisionError(result.error)) {
    console.warn('[billing-store] reference column missing — invoice created without a Solana Pay reference');
    result = await supabase.from(TABLE).insert(base).select().single();
  }

  const { data, error } = result;
  if (error) {
    const isCollision = isCollisionError(error);
    if (!isCollision) {
      console.error('[billing-store] createPaymentInvoice error:', error.message);
    }
    return { payment: null, collision: isCollision };
  }
  return { payment: data as PaymentRecord, collision: false };
}

// Backs the per-key pending-invoice cap in create-invoice. Fails OPEN
// (returns 0) on a database error — this is a secondary/defense-in-
// depth check; the unique index is what actually, unconditionally
// prevents salt-space exhaustion regardless of whether this count is
// available right now.
export async function countPendingInvoicesForKey(keyId: string): Promise<number> {
  const { count, error } = await supabase
    .from(TABLE)
    .select('id', { count: 'exact', head: true })
    .eq('key_id', keyId)
    .eq('status', 'pending');

  if (error) {
    console.error('[billing-store] countPendingInvoicesForKey error:', error.message);
    return 0;
  }
  return count || 0;
}

export async function getPaymentById(paymentId: string): Promise<PaymentRecord | null> {
  const { data, error } = await supabase.from(TABLE).select('*').eq('id', paymentId).maybeSingle();

  if (error) {
    console.error('[billing-store] getPaymentById error:', error.message);
    return null;
  }
  return data as PaymentRecord | null;
}

export interface ConfirmPaymentResult {
  claimed: boolean;
  kind?: InvoiceKind;
  subscription_expires_at?: string;
  credit_balance_usd?: number;
  reason?: string;
}

// Atomically claims the payment (guards against double-crediting on a
// concurrent re-poll) and applies its effect to the owning api_keys row,
// in a single database transaction — see the confirm_payment() RPC.
export async function confirmPayment(paymentId: string, txSignature: string): Promise<ConfirmPaymentResult> {
  const { data, error } = await supabase.rpc('confirm_payment', {
    p_payment_id: paymentId,
    p_tx_signature: txSignature,
  });

  if (error) {
    console.error('[billing-store] confirmPayment RPC error:', error.message);
    return { claimed: false };
  }
  return data as ConfirmPaymentResult;
}

// Returns the new cycle-call count, or null on error (caller should fail
// open rather than block a paying subscriber over an infra hiccup).
// Growth is capped at quota+1 server-side (see the RPC) — once a
// subscriber is definitively in overage, the exact count past that
// point is meaningless for billing (tracked via credit_balance_usd
// instead) and shouldn't grow unbounded for a heavy overage user.
export async function incrementSubscriptionUsage(keyId: string, quota: number): Promise<number | null> {
  const { data, error } = await supabase.rpc('increment_subscription_usage', { p_key_id: keyId, p_quota: quota });

  if (error) {
    console.error('[billing-store] incrementSubscriptionUsage error:', error.message);
    return null;
  }
  return data as number;
}

// Result of incrementSubscriptionUsageBy() — both values come from the
// SAME atomic SQL operation (v7.16's SELECT ... FOR UPDATE), not a
// separate earlier read. oldCount is the count BEFORE this batch's
// increment landed — this is what the free/overage split in
// lib/rate-limit.ts's enforceRateLimitBatch() must use instead of any
// pre-fetched key.subscription_cycle_calls_used, precisely to avoid the
// race v7.16 fixes.
export interface SubscriptionUsageIncrement {
  oldCount: number;
  newCount: number;
}

// Same as incrementSubscriptionUsage() but by an arbitrary amount — used
// by the batch endpoint (N mints in one call = N counted against the
// subscription's monthly quota). Same fail-open-null contract.
//
// increment_subscription_usage_by() is declared `returns table(...)` in
// Postgres, so PostgREST/supabase-js returns `data` as an array of rows
// (always exactly one row here, since the underlying UPDATE targets a
// single key_id) — not a bare scalar like the single-increment RPC.
export async function incrementSubscriptionUsageBy(
  keyId: string,
  quota: number,
  amount: number,
): Promise<SubscriptionUsageIncrement | null> {
  const { data, error } = await supabase.rpc('increment_subscription_usage_by', {
    p_key_id: keyId,
    p_quota: quota,
    p_amount: amount,
  });

  const row = Array.isArray(data) ? data[0] : null;
  if (error || !row) {
    console.error('[billing-store] incrementSubscriptionUsageBy error:', error?.message ?? 'no row returned');
    return null;
  }
  return { oldCount: row.old_count, newCount: row.new_count };
}

// Returns the new balance on success, or null if the balance was
// insufficient (or on a database error — both fail the overage call).
export async function decrementCreditIfSufficient(keyId: string, amount: number): Promise<number | null> {
  const { data, error } = await supabase.rpc('decrement_credit_if_sufficient', {
    p_key_id: keyId,
    p_amount: amount,
  });

  if (error) {
    console.error('[billing-store] decrementCreditIfSufficient error:', error.message);
    return null;
  }
  return data as number | null;
}

// Returns true if this payment WAS pending and just got flipped to
// 'expired' (i.e. the caller should treat it as expired now); false if
// it was too fresh to expire, already resolved, or on a database error
// (fails closed toward "not expired" — never silently discards a
// possibly-still-payable invoice).
export async function expireStalePendingPayment(paymentId: string, ttlMinutes: number): Promise<boolean> {
  const { data, error } = await supabase.rpc('expire_stale_pending_payment', {
    p_payment_id: paymentId,
    p_ttl_minutes: ttlMinutes,
  });

  if (error) {
    console.error('[billing-store] expireStalePendingPayment error:', error.message);
    return false;
  }
  return data === true;
}

const RECEIPTS_TABLE = 'risk_api_payment_receipts';

function isMissingRelation(error: { code?: string; message?: string }): boolean {
  return (
    error.code === '42P01' ||
    error.code === 'PGRST205' ||
    (typeof error.message === 'string' && /does not exist|could not find the table/i.test(error.message))
  );
}

// Invoices the reconciler cares about:
//   pending / expired / needs_review created since `sinceIso` (72 h), and
//   partial invoices created since `partialSinceIso` (7 days, they keep
//   collecting same-payer top-ups).
// Filtering on created_at is done in the query and again here, so a
// client that ignores .gte() cannot widen the window.
export async function listOpenInvoices(sinceIso: string, partialSinceIso?: string): Promise<PaymentRecord[] | null> {
  const main = await supabase
    .from(TABLE)
    .select('*')
    .in('status', ['pending', 'expired', 'needs_review'])
    .gte('created_at', sinceIso)
    .limit(500);
  if (main.error) {
    console.error('[billing-store] listOpenInvoices error:', main.error.message);
    return null;
  }
  let rows = ((main.data ?? []) as PaymentRecord[]).filter(
    (row) => new Date(row.created_at).getTime() >= new Date(sinceIso).getTime(),
  );

  if (partialSinceIso) {
    const part = await supabase.from(TABLE).select('*').eq('status', 'partial').gte('created_at', partialSinceIso).limit(200);
    if (part.error) {
      // Before the migration there is no 'partial' status; nothing to load.
      console.warn('[billing-store] partial invoices not loaded:', part.error.message);
    } else {
      rows = rows.concat(
        ((part.data ?? []) as PaymentRecord[]).filter(
          (row) => new Date(row.created_at).getTime() >= new Date(partialSinceIso).getTime(),
        ),
      );
    }
  }
  return rows;
}

// Pending invoices older than `sinceIso` — past every payment window.
export async function listPendingOlderThan(sinceIso: string): Promise<PaymentRecord[] | null> {
  const { data, error } = await supabase.from(TABLE).select('*').eq('status', 'pending').lt('created_at', sinceIso).limit(500);
  if (error) {
    console.error('[billing-store] listPendingOlderThan error:', error.message);
    return null;
  }
  const since = new Date(sinceIso).getTime();
  return ((data ?? []) as PaymentRecord[]).filter((row) => new Date(row.created_at).getTime() < since);
}

export type ReopenResult = 'reopened' | 'not_reopenable' | 'amount_taken' | 'error';

// A payment arrived for an invoice that is no longer 'pending' (expired,
// partial that just got completed, or needs_review). Put it back to
// 'pending' so the existing confirm_payment() RPC (which credits only
// pending invoices) can claim it. 'amount_taken' means another pending
// invoice now holds the same (currency, pay_amount) — the partial unique
// index refuses; the owner is notified instead.
export async function reopenPayment(paymentId: string, from: PaymentStatus[]): Promise<ReopenResult> {
  const { data, error } = await supabase
    .from(TABLE)
    .update({ status: 'pending' })
    .eq('id', paymentId)
    .in('status', from)
    .select();

  if (error) {
    const taken =
      error.code === '23505' ||
      (typeof error.message === 'string' && error.message.includes('duplicate key value violates unique constraint'));
    if (!taken) console.error('[billing-store] reopenPayment error:', error.message);
    return taken ? 'amount_taken' : 'error';
  }
  return Array.isArray(data) && data.length > 0 ? 'reopened' : 'not_reopenable';
}

// Sets 'partial' or 'needs_review' and the amount received so far.
// Needs the new statuses from migrations/2026-12-04-payment-reconcile.sql;
// returns false (and logs) if it is not applied. Never touches a
// confirmed invoice.
export async function markInvoiceState(
  paymentId: string,
  status: 'partial' | 'needs_review',
  receivedTotal: number,
): Promise<boolean> {
  const { data, error } = await supabase
    .from(TABLE)
    .update({ status, received_amount: receivedTotal })
    .eq('id', paymentId)
    .in('status', ['pending', 'expired', 'partial', 'needs_review'])
    .select();

  if (error) {
    console.error(`[billing-store] markInvoiceState(${status}) failed (is the 2026-12-04 migration applied?):`, error.message);
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

// After a confirmed payment: what was really received, and any overpay.
// Fail-soft — the credit itself already happened.
export async function recordConfirmedAmounts(
  paymentId: string,
  received: number,
  overpaidAmount: number,
  overpaidUsd: number,
): Promise<boolean> {
  const { error } = await supabase
    .from(TABLE)
    .update({ received_amount: received, overpaid_amount: overpaidAmount || null, overpaid_usd: overpaidUsd || null })
    .eq('id', paymentId);
  if (error) {
    console.warn('[billing-store] recordConfirmedAmounts failed (migration applied?):', error.message);
    return false;
  }
  return true;
}

export type ReceiptKind = 'partial' | 'review' | 'payment';

export interface PaymentReceipt {
  payment_id: string;
  key_id?: string | null;
  tx_signature: string;
  payer: string | null;
  currency: Currency;
  amount: number;
  kind: ReceiptKind;
}

// One row per transfer linked to an invoice. The unique signature makes
// a repeat harmless. false = could not store (table missing or error).
export async function recordReceipt(receipt: PaymentReceipt): Promise<boolean> {
  let { error } = await supabase.from(RECEIPTS_TABLE).insert(receipt);
  if (error && !isMissingRelation(error) && error.code !== '23505' && /key_id/.test(error.message ?? '')) {
    // Older receipts table without key_id: store without it.
    const { key_id: _unused, ...withoutKey } = receipt;
    void _unused;
    ({ error } = await supabase.from(RECEIPTS_TABLE).insert(withoutKey));
  }
  if (error) {
    if (error.code === '23505') return true;
    if (isMissingRelation(error)) {
      console.warn('[billing-store] receipts table missing — apply the 2026-12-04 migration');
    } else {
      console.error('[billing-store] recordReceipt error:', error.message);
    }
    return false;
  }
  return true;
}

// Receipts of the given invoices. [] when the table does not exist yet.
export async function listReceipts(paymentIds: string[]): Promise<PaymentReceipt[]> {
  if (paymentIds.length === 0) return [];
  const { data, error } = await supabase.from(RECEIPTS_TABLE).select('*').in('payment_id', paymentIds);
  if (error) {
    if (!isMissingRelation(error)) console.error('[billing-store] listReceipts error:', error.message);
    return [];
  }
  return (data ?? []) as PaymentReceipt[];
}

// Every receipt ever stored for these payers — used to spot a payer wallet
// that serves several keys (exchange hot wallet, shared wallet).
export async function listReceiptsByPayers(payers: string[]): Promise<PaymentReceipt[]> {
  if (payers.length === 0) return [];
  const { data, error } = await supabase.from(RECEIPTS_TABLE).select('*').in('payer', payers);
  if (error) {
    if (!isMissingRelation(error)) console.error('[billing-store] listReceiptsByPayers error:', error.message);
    return [];
  }
  return (data ?? []) as PaymentReceipt[];
}

// Amounts of site orders that could be paid with a transfer to the same
// wallet. Their payments must never be mistaken for API invoice payments.
export async function listRecentSiteOrderAmounts(
  sinceIso: string,
): Promise<{ currency: string; pay_amount: number }[]> {
  const { data, error } = await supabase
    .from('site_orders')
    .select('currency, pay_amount, created_at')
    .gte('created_at', sinceIso)
    .limit(1000);
  if (error) {
    console.warn('[billing-store] listRecentSiteOrderAmounts failed:', error.message);
    return [];
  }
  return ((data ?? []) as { currency: string; pay_amount: number }[]).map((r) => ({
    currency: r.currency,
    pay_amount: Number(r.pay_amount),
  }));
}

// Signatures already stored on any invoice, receipt or site order.
// null = could not check (caller must not act on any match this round).
// A missing receipts table is skipped (before the migration).
export async function findUsedSignatures(signatures: string[]): Promise<Set<string> | null> {
  const used = new Set<string>();
  const unique = [...new Set(signatures)];
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    for (const table of [TABLE, 'site_orders', RECEIPTS_TABLE]) {
      const { data, error } = await supabase.from(table).select('tx_signature').in('tx_signature', chunk);
      if (error) {
        if (table === RECEIPTS_TABLE && isMissingRelation(error)) continue;
        console.error('[billing-store] findUsedSignatures error:', error.message);
        return null;
      }
      for (const row of data ?? []) {
        if ((row as { tx_signature?: string }).tx_signature) used.add((row as { tx_signature: string }).tx_signature);
      }
    }
  }
  return used;
}
