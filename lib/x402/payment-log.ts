// Version 1.0 — lib/x402/payment-log.ts
//
// Durable record of every settled x402 payment (until now they lived
// only in Redis for 24 h and in Vercel logs for ~1 h). Table:
// x402_payments, created by migrations/2026-12-04-payment-reconcile.sql.
//
// Fail-soft: if the table does not exist yet, or the insert fails for
// any reason, this logs a warning and returns — a paid call must never
// fail because bookkeeping failed. A repeat of the same signature
// (settle retry) hits the unique index and is ignored.

import { supabaseAdmin } from '@/lib/supabase-admin';

export interface X402PaymentRecord {
  txSignature: string | undefined;
  payer: string | undefined;
  amountAtomic: string;
  asset: string;
  network: string;
  payTo: string;
  resource: string;
  mint: string | null;
}

export async function logX402Payment(rec: X402PaymentRecord): Promise<boolean> {
  try {
    if (!rec.txSignature) {
      console.warn('[x402-log] settled without a transaction hash — not logged');
      return false;
    }
    const { error } = await supabaseAdmin.from('x402_payments').insert({
      tx_signature: rec.txSignature,
      payer: rec.payer ?? null,
      amount_atomic: rec.amountAtomic,
      asset: rec.asset,
      network: rec.network,
      pay_to: rec.payTo,
      resource: rec.resource,
      token_mint: rec.mint,
    });
    if (error) {
      if (error.code === '23505') return true; // already logged
      console.warn('[x402-log] insert failed (is x402_payments migrated?):', error.message);
      return false;
    }
    return true;
  } catch (error) {
    console.warn('[x402-log] insert threw:', error instanceof Error ? error.message : error);
    return false;
  }
}
