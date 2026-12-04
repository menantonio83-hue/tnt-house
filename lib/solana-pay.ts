// Version 1.0 — lib/solana-pay.ts
//
// Solana Pay transfer URL for an invoice. The `reference` is a fresh random
// public key per invoice (risk_api_payments.reference). A wallet that follows
// the Solana Pay spec adds it as a read-only account to the transfer, so the
// payment can be matched to this invoice by that key instead of by amount
// or sender (lib/billing-match.ts, strongest rule).

import { Keypair } from '@solana/web3.js';
import { formatPayAmount, MRDT_CA, USDC_CA, WALLET_ADDRESS, type Currency } from '@/lib/billing-pricing';

export function newInvoiceReference(): string {
  return Keypair.generate().publicKey.toBase58();
}

export function tokenMintForCurrency(currency: Currency | string): string | null {
  if (currency === 'USDC') return USDC_CA;
  if (currency === 'MRDT') return MRDT_CA;
  return null;
}

export interface SolanaPayInvoice {
  currency: Currency;
  pay_amount: number;
  reference?: string | null;
}

export function buildSolanaPayUrl(p: SolanaPayInvoice, message = 'RiskDataApi call credit top-up'): string {
  const mint = tokenMintForCurrency(p.currency);
  return (
    `solana:${WALLET_ADDRESS}?amount=${formatPayAmount(p.pay_amount, p.currency)}` +
    (mint ? `&spl-token=${mint}` : '') +
    (p.reference ? `&reference=${p.reference}` : '') +
    `&label=${encodeURIComponent('TNT House RiskDataApi')}&message=${encodeURIComponent(message)}`
  );
}
