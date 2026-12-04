// Version 1.3 — lib/billing-actions.ts
//
// v1.3: partial and needs_review invoices answer with their own message;
// partial invoices keep collecting same-payer top-ups for 7 days.
//
// Version 1.2 — lib/billing-actions.ts
//
// v1.2: verification goes through lib/billing-reconcile.ts (tolerant
// amounts, late payments on expired invoices within 72 h, partial
// payments recorded). The owner is notified when an invoice is created.
//
// Version 1.1 — lib/billing-actions.ts
//
// v1.1: exports verifyPaymentForKeyId(keyId, paymentId) so owner-handoff polling can verify a payment without exposing or requiring the full ApiKeyRecord; verifyPaymentForKey(key, paymentId) is now a thin wrapper.
//
// Shared by the REST billing routes and the MCP create_topup_invoice / check_payment tools so both have the same auth, tier rules, pending-invoice cap (MAX_PENDING_INVOICES_PER_KEY), salt-collision handling and verification.

import type { ApiKeyRecord } from '@/lib/api-key-store';
import {
  resolveBaseAmount,
  applySalt,
  formatPayAmount,
  WALLET_ADDRESS,
  MRDT_CA,
  USDC_CA,
  SUBSCRIPTION_USD,
  MIN_TOPUP_USD,
  MAX_TOPUP_USD,
  MAX_PENDING_INVOICES_PER_KEY,
  MAX_SALT_ATTEMPTS,
  type Currency,
  type InvoiceKind,
} from '@/lib/billing-pricing';
import { waitUntil } from '@vercel/functions';
import { createPaymentInvoice, countPendingInvoicesForKey, getPaymentById } from '@/lib/billing-store';
import { reconcileInvoices } from '@/lib/billing-reconcile';
import { LATE_PAYMENT_WINDOW_HOURS, PARTIAL_TOPUP_WINDOW_HOURS } from '@/lib/billing-match';
import { notifyOwner } from '@/lib/owner-notify';
import { buildSolanaPayUrl, newInvoiceReference } from '@/lib/solana-pay';

export interface BillingActionResult {
  status: number;
  body: Record<string, any>;
}

const VALID_CURRENCIES: Currency[] = ['SOL', 'MRDT', 'USDC'];

export async function createInvoiceForKey(
  key: ApiKeyRecord,
  input: { kind?: unknown; currency?: unknown; usd_amount?: unknown },
): Promise<BillingActionResult> {
  try {
    const kind: InvoiceKind = input.kind === 'topup' ? 'topup' : 'subscription';
    const currency: Currency = VALID_CURRENCIES.includes(input.currency as Currency)
      ? (input.currency as Currency)
      : 'USDC';

    let usdAmount: number;
    let label: string;

    if (kind === 'subscription') {
      if (key.tier === 'paid') {
        return {
          status: 400,
          body: { error: 'This key already has unlimited access — no subscription needed.' },
        };
      }
      usdAmount = SUBSCRIPTION_USD;
      label = 'TNT House Risk-Data API — 30-day subscription';
    } else {
      if (key.tier === 'paid') {
        return {
          status: 400,
          body: { error: 'This key already has unlimited access — no call credits needed.' },
        };
      }
      const requested = Number(input.usd_amount);
      if (!Number.isFinite(requested) || requested < MIN_TOPUP_USD || requested > MAX_TOPUP_USD) {
        return {
          status: 400,
          body: { error: `usd_amount must be between $${MIN_TOPUP_USD} and $${MAX_TOPUP_USD}` },
        };
      }
      usdAmount = Math.round(requested * 100) / 100;
      label = `TNT House Risk-Data API — $${usdAmount} call credit top-up`;
    }

    // Anti-salt-flood layer 1: per-key cap, checked before any pricing work.
    const pendingCount = await countPendingInvoicesForKey(key.id);
    if (pendingCount >= MAX_PENDING_INVOICES_PER_KEY) {
      return {
        status: 429,
        body: {
          error: `You already have ${pendingCount} pending invoice(s). Pay or wait for one to expire (${MAX_PENDING_INVOICES_PER_KEY} max at a time) before creating another.`,
        },
      };
    }

    const base = await resolveBaseAmount(usdAmount, currency);

    if (!base) {
      return {
        status: 503,
        body: {
          error: `Could not get a reliable ${currency} price right now — please try USDC instead, or try ${currency} again in a few minutes.`,
          currency_unavailable: currency,
        },
      };
    }

    // Anti-salt-flood layers 2+3: the DB unique index is the real
    // guarantee; retrying with a fresh salt on a collision is what makes
    // that guarantee invisible to legitimate, non-adversarial traffic.
    // The amount in `currency` (pay_amount) is fixed NOW, at the live rate
    // of this moment; matching later compares only in that currency.
    const reference = newInvoiceReference();
    let payment = null;
    for (let attempt = 0; attempt < MAX_SALT_ATTEMPTS; attempt++) {
      const payAmount = applySalt(base.baseAmount, currency);
      const result = await createPaymentInvoice(key.id, kind, currency, usdAmount, payAmount, reference);

      if (result.payment) {
        payment = result.payment;
        break;
      }
      if (!result.collision) {
        // A real (non-collision) database error — no point retrying blindly.
        return { status: 500, body: { error: 'Failed to create invoice, please try again' } };
      }
      // collision: true — loop again with a fresh salt.
    }

    if (!payment) {
      console.error(
        `[billing/create-invoice] exhausted ${MAX_SALT_ATTEMPTS} salt attempts for ${currency}/$${usdAmount} — possible salt-space exhaustion attempt or extremely unlucky collisions`,
      );
      return {
        status: 503,
        body: {
          error: 'Could not generate a unique invoice amount right now, please try again in a moment.',
        },
      };
    }

    waitUntil(
      notifyOwner({
        title: '🧾 New invoice created',
        lines: [
          `invoice ${String(payment.id).slice(0, 8)} (key ${String(key.id).slice(0, 8)}, tier ${key.tier})`,
          `${kind} $${usdAmount} — ${formatPayAmount(payment.pay_amount, currency)} ${currency}`,
        ],
      }),
    );

    return {
      status: 200,
      body: {
        payment_id: payment.id,
        kind,
        currency,
        usd_amount: usdAmount,
        pay_amount: payment.pay_amount,
        pay_amount_formatted: formatPayAmount(payment.pay_amount, currency),
        wallet_address: WALLET_ADDRESS,
        mrdt_ca: MRDT_CA,
        usdc_ca: USDC_CA,
        label,
        created_at: payment.created_at,
        // Solana Pay: scan or open this link and the wallet adds the
        // reference, so the payment is matched to this invoice for sure.
        // Null when the database has no reference column yet.
        reference: payment.reference ?? null,
        solana_pay_url: buildSolanaPayUrl(payment),
      },
    };
  } catch (error: any) {
    console.error('[billing/create-invoice] error:', error);
    return { status: 500, body: { error: 'Internal error' } };
  }
}

export async function verifyPaymentForKeyId(
  keyId: string,
  paymentId: unknown,
): Promise<BillingActionResult> {
  try {
    const id = typeof paymentId === 'string' && paymentId !== '' ? paymentId : '';
    if (!id) {
      return { status: 400, body: { verified: false, reason: 'Missing payment_id' } };
    }

    const payment = await getPaymentById(id);
    if (!payment) {
      return { status: 404, body: { verified: false, reason: 'Unknown payment_id' } };
    }

    if (payment.key_id !== keyId) {
      // Deliberately the same generic shape as "unknown payment_id" —
      // don't confirm to a caller that a payment_id exists but belongs
      // to someone else.
      return { status: 404, body: { verified: false, reason: 'Unknown payment_id' } };
    }

    if (payment.status === 'confirmed') {
      // Already resolved by an earlier poll — idempotent success, not an error.
      return {
        status: 200,
        body: {
          verified: true,
          already: true,
          kind: payment.kind,
          tx_signature: payment.tx_signature,
        },
      };
    }

    const PARTIAL_MESSAGE =
      'We received less than the invoice amount, so nothing was credited yet. The owner has been notified. If you send the rest from the same wallet within 7 days it is added up automatically.';
    const REVIEW_MESSAGE =
      'Your payment arrived but the amount differs a lot from the invoice. It is waiting for a manual check; the owner has been notified.';
    const createdMs = new Date(payment.created_at).getTime();

    if (payment.status === 'partial' && Date.now() > createdMs + PARTIAL_TOPUP_WINDOW_HOURS * 3600 * 1000) {
      return { status: 200, body: { verified: false, partial: true, reason: PARTIAL_MESSAGE } };
    }

    const lateWindowEnd = createdMs + LATE_PAYMENT_WINDOW_HOURS * 3600 * 1000;
    if ((payment.status === 'expired' || payment.status === 'needs_review') && Date.now() > lateWindowEnd) {
      if (payment.status === 'needs_review') {
        return { status: 200, body: { verified: false, needs_review: true, reason: REVIEW_MESSAGE } };
      }
      return {
        status: 200,
        body: { verified: false, expired: true, reason: 'This invoice has expired. Please create a new one.' },
      };
    }

    // 'pending', or 'expired' but still inside the late-payment window:
    // look for a payment first, expire only when genuinely not found.
    const { outcomes } = await reconcileInvoices({ focusInvoiceId: payment.id });
    const outcome = outcomes.get(payment.id);

    if (!outcome || outcome.status === 'temporary_error') {
      // Could not finish the check — never expire here, money may have arrived.
      return {
        status: 503,
        body: { verified: false, reason: 'Temporary error, please try again later.' },
      };
    }

    if (outcome.status === 'confirmed') {
      return {
        status: 200,
        body: {
          verified: true,
          kind: outcome.confirm.kind,
          subscription_expires_at: outcome.confirm.subscription_expires_at ?? null,
          credit_balance_usd: outcome.confirm.credit_balance_usd ?? null,
          tx_signature: outcome.signature,
          late: payment.status === 'expired' ? true : undefined,
        },
      };
    }

    if (outcome.status === 'partial' || (outcome.status === 'unchanged' && outcome.invoiceStatus === 'partial')) {
      return { status: 200, body: { verified: false, partial: true, reason: PARTIAL_MESSAGE } };
    }

    if (outcome.status === 'needs_review' || outcome.status === 'unchanged') {
      return { status: 200, body: { verified: false, needs_review: true, reason: REVIEW_MESSAGE } };
    }

    if (outcome.status === 'expired') {
      return {
        status: 200,
        body: {
          verified: false,
          expired: true,
          reason:
            'This invoice expired before payment was detected. If you already paid, it will still be credited automatically within 72 hours.',
        },
      };
    }

    if (outcome.status === 'not_found') {
      return { status: 200, body: { verified: false, reason: outcome.reason || 'Not found yet' } };
    }

    // confirm_failed
    if (outcome.confirm.reason) {
      // Genuine collision caught by the DB constraint — this specific
      // invoice did NOT get credited. Tell the truth instead of
      // reporting success.
      return {
        status: 200,
        body: {
          verified: false,
          reason:
            'This payment amount matched a transaction already used for a different invoice. Please start a new top-up/subscription — you were not charged twice.',
        },
      };
    }

    // No reason: ambiguous (a concurrent poll or the cron may have just
    // confirmed it). Never assume success — re-read the real status.
    const recheck = await getPaymentById(payment.id);
    if (recheck?.status === 'confirmed') {
      return {
        status: 200,
        body: { verified: true, already: true, kind: recheck.kind, tx_signature: recheck.tx_signature },
      };
    }
    return {
      status: 200,
      body: { verified: false, reason: 'Could not confirm payment right now — please try again in a moment.' },
    };
  } catch (error: any) {
    console.error('[billing/verify-payment] error:', error);
    return { status: 500, body: { verified: false, reason: error.message } };
  }
}

export async function verifyPaymentForKey(
  key: ApiKeyRecord,
  paymentId: unknown,
): Promise<BillingActionResult> {
  return verifyPaymentForKeyId(key.id, paymentId);
}
