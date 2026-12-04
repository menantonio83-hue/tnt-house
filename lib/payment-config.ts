// Version 1.0 — lib/payment-config.ts
//
// One place for every public payment address the server uses.
//
// Two wallets on purpose:
//   BILLING_WALLET — invoices (risk_api_payments) and site orders
//     (site_orders). Matched per invoice by salted amount.
//   X402_WALLET    — x402 pay-per-call micro-payments. No invoice; the
//     facilitator settles each call. Kept separate so its many tiny
//     transfers never get mixed into invoice matching.
//
// These are public addresses, not secrets. X402_WALLET_ADDRESS may
// override the x402 wallet (it is not set in Production today).
//
// Client pages (app/page.js, app/pay/page.js, PaymentModal) still carry
// their own copies of BILLING_WALLET for now; change them together if
// the wallet ever changes.

export const BILLING_WALLET = 'Ev6oXBXo6qyoaT5wypJ2Umxch91F7cFvE1SarYLaUn8Z';

export const X402_WALLET =
  process.env.X402_WALLET_ADDRESS || '9p5hBDTrFRzyW4VhKMaq96XCtWkRPA9ZaSTnsM9qvtEE';

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const MRDT_MINT = '8Q22r9qUm4AzFzTpZgaPYMxqq4z5WxE9FVa7X9dsvmBg';
export const WRAPPED_SOL_MINT = 'So11111111111111111111111111111111111111112';

export const LAMPORTS_PER_SOL = 1_000_000_000;

// Addresses whose transfers are never treated as a stranger's payment
// when the reconciler decides what to flag for review: both our wallets,
// plus anything listed in the env var PAYMENT_EXCLUDED_ADDRESSES
// (comma separated, empty by default). Test payers are NOT listed on
// purpose, so tests with them keep working.
export const EXCLUDED_SENDERS: string[] = [
  BILLING_WALLET,
  X402_WALLET,
  ...(process.env.PAYMENT_EXCLUDED_ADDRESSES ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean),
];
