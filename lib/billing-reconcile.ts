// Version 3.0 — lib/billing-reconcile.ts
//
// v3.0: Solana Pay reference matching, shared-payer guard, needs_review
// filters (own wallets, floor max(50%, $1), one alert per invoice, rest is
// logged), overpay alert only above max(2%, $1), underpay statistics.
//
// Version 2.0 — lib/billing-reconcile.ts
//
// Finds payments for API invoices (risk_api_payments) and handles them.
// Used by:
//   - the user's verify poll (verifyPaymentForKeyId, one invoice), and
//   - the reconcile endpoint (app/api/v1/admin/reconcile-payments, all open
//     invoices) called by Supabase pg_cron every 10 min, so a payment is
//     credited even if the user closed the page or paid after expiry.
//
// IDEMPOTENT: running it any number of times, concurrently or not, never
// credits twice (used-signature check here + unique tx_signature index +
// confirm_payment's own claim) and never repeats an alert (Redis dedupe).
//
// What happens to a transfer (rules in lib/billing-match.ts):
//   confirm  -> credit through confirm_payment (late/expired/needs_review/
//               partial-completed invoices are reopened first); overpay is
//               recorded and alerted, never refunded automatically;
//   partial  -> receipt stored, invoice status 'partial', alert; a later
//               transfer from the SAME payer is summed with it;
//   review   -> receipt stored, invoice status 'needs_review', alert;
//   ambiguous-> alert only (cron only), nothing changes.
// Nothing is expired unless the on-chain scan finished cleanly.
// Without the 2026-12-04 migration the state changes fail soft: the alert
// is still sent and nothing is credited.

import { BILLING_WALLET, EXCLUDED_SENDERS } from '@/lib/payment-config';
import { PENDING_INVOICE_TTL_MINUTES, formatPayAmount } from '@/lib/billing-pricing';
import {
  assignTransfers,
  classifyAmount,
  CLOCK_BUFFER_SECONDS,
  LATE_PAYMENT_WINDOW_HOURS,
  maskAddress,
  overpaidUsdOf,
  PARTIAL_TOPUP_WINDOW_HOURS,
  shouldAlertOverpay,
  type Assignment,
  type IncomingTransfer,
  type OpenInvoice,
} from '@/lib/billing-match';
import { fetchIncomingTransfers } from '@/lib/billing-verify';
import {
  confirmPayment,
  expireStalePendingPayment,
  findUsedSignatures,
  listOpenInvoices,
  listPendingOlderThan,
  listReceipts,
  listReceiptsByPayers,
  listRecentSiteOrderAmounts,
  markInvoiceState,
  recordConfirmedAmounts,
  recordReceipt,
  reopenPayment,
  type ConfirmPaymentResult,
  type PaymentRecord,
} from '@/lib/billing-store';
import { notifyOwner } from '@/lib/owner-notify';

export type InvoiceOutcome =
  | { status: 'confirmed'; signature: string; confirm: ConfirmPaymentResult; amountClass: Assignment['amountClass']; overpaid: number; shortfall: number }
  | { status: 'confirm_failed'; signature: string; confirm: ConfirmPaymentResult }
  | { status: 'partial'; signature: string; total: number; recorded: boolean }
  | { status: 'needs_review'; signature: string; reason: string; recorded: boolean }
  | { status: 'unchanged'; invoiceStatus: 'partial' | 'needs_review' }
  | { status: 'expired' }
  | { status: 'not_found'; reason?: string }
  | { status: 'temporary_error'; reason: string };

export interface ReconcileSummary {
  ok: boolean;
  reason?: string;
  open_invoices: number;
  acted_on: number;
  transfers_seen: number;
  confirmed: number;
  overpaid: number;
  underpaid_credited: number; // credited below the exact amount (tolerance used)
  underpaid_usd: number; // total USD shortfall of those credits
  reference_matched: number; // credited through the Solana Pay reference
  partial: number;
  needs_review: number;
  ambiguous: number;
  ignored_transfers: number;
  logged_only: number; // filtered transfers, logged but not alerted
  expired: number;
  closed_for_good: number;
}

export interface ReconcileOptions {
  // Act on pending invoices plus invoices that expired at most this many
  // hours ago (by created_at). Capped at LATE_PAYMENT_WINDOW_HOURS.
  // Partial invoices are only re-checked by windows of 72 h (the hourly
  // run) or by their owner's poll.
  actOnHours?: number;
  // Act on this invoice only (the user's poll).
  focusInvoiceId?: string;
  // Also expire 'pending' rows older than the late window (cron only).
  closeOldPending?: boolean;
  now?: number;
}

function hoursAgoIso(now: number, hours: number): string {
  return new Date(now - hours * 3600 * 1000).toISOString();
}

function describe(inv: PaymentRecord): string {
  return `${inv.kind} $${inv.usd_amount} — ${formatPayAmount(inv.pay_amount, inv.currency)} ${inv.currency}`;
}

function toOpen(inv: PaymentRecord): OpenInvoice {
  return {
    id: inv.id,
    currency: inv.currency,
    pay_amount: Number(inv.pay_amount),
    usd_amount: Number(inv.usd_amount),
    created_at: inv.created_at,
    status: inv.status,
    key_id: inv.key_id,
    reference: inv.reference ?? null,
  };
}

export async function reconcileInvoices(
  options: ReconcileOptions = {},
): Promise<{ summary: ReconcileSummary; outcomes: Map<string, InvoiceOutcome> }> {
  const now = options.now ?? Date.now();
  const actOnHours = Math.min(Math.max(options.actOnHours ?? 24, 0), LATE_PAYMENT_WINDOW_HOURS);
  const outcomes = new Map<string, InvoiceOutcome>();
  const summary: ReconcileSummary = {
    ok: true,
    open_invoices: 0,
    acted_on: 0,
    transfers_seen: 0,
    confirmed: 0,
    overpaid: 0,
    underpaid_credited: 0,
    underpaid_usd: 0,
    reference_matched: 0,
    partial: 0,
    needs_review: 0,
    ambiguous: 0,
    ignored_transfers: 0,
    logged_only: 0,
    expired: 0,
    closed_for_good: 0,
  };
  const fail = (reason: string) => {
    summary.ok = false;
    summary.reason = reason;
    return { summary, outcomes };
  };

  const open = await listOpenInvoices(
    hoursAgoIso(now, LATE_PAYMENT_WINDOW_HOURS),
    hoursAgoIso(now, PARTIAL_TOPUP_WINDOW_HOURS),
  );
  if (!open) return fail('could not load invoices');
  summary.open_invoices = open.length;

  const actSince = now - actOnHours * 3600 * 1000;
  const acted = open.filter((inv) => {
    if (options.focusInvoiceId) return inv.id === options.focusInvoiceId;
    if (inv.status === 'partial') return actOnHours >= LATE_PAYMENT_WINDOW_HOURS;
    return inv.status === 'pending' || new Date(inv.created_at).getTime() >= actSince;
  });
  summary.acted_on = acted.length;

  if (acted.length > 0) {
    const scanSince =
      Math.floor(Math.min(...acted.map((inv) => new Date(inv.created_at).getTime())) / 1000) - CLOCK_BUFFER_SECONDS;
    const scan = await fetchIncomingTransfers(BILLING_WALLET, scanSince);
    summary.transfers_seen = scan.transfers.length;

    const used = await findUsedSignatures(scan.transfers.map((t) => t.signature));
    if (!used) {
      for (const inv of acted) outcomes.set(inv.id, { status: 'temporary_error', reason: 'signature check failed' });
      return fail('signature check failed');
    }

    // Site-order payments go to the same wallet: never mistake them for
    // invoice payments (they are matched by their own flow).
    const siteOrders = await listRecentSiteOrderAmounts(hoursAgoIso(now, LATE_PAYMENT_WINDOW_HOURS));
    const siteKey = (currency: string, amount: number) =>
      `${currency}:${currency === 'MRDT' ? Math.round(amount) : Math.round(amount * 1e9)}`;
    const siteAmounts = new Set(siteOrders.map((o) => siteKey(o.currency, o.pay_amount)));
    const fresh = scan.transfers.filter((t) => !used.has(t.signature) && !siteAmounts.has(siteKey(t.currency, t.amount)));

    const receipts = await listReceipts(
      open.filter((i) => i.status === 'partial' || i.status === 'needs_review').map((i) => i.id),
    );
    // A payer wallet whose receipts belong to more than one key is shared
    // (exchange hot wallet, shared wallet): payer alone proves nothing.
    const payers = [...new Set(receipts.map((r) => r.payer).filter((p): p is string => !!p))];
    const keysByPayer = new Map<string, Set<string>>();
    for (const r of await listReceiptsByPayers(payers)) {
      if (!r.payer || !r.key_id) continue;
      keysByPayer.set(r.payer, (keysByPayer.get(r.payer) ?? new Set()).add(String(r.key_id)));
    }
    const sharedPayers = new Set([...keysByPayer].filter(([, keys]) => keys.size > 1).map(([payer]) => payer));

    const result = assignTransfers(
      open.map(toOpen),
      fresh,
      receipts.map((r) => ({ invoiceId: r.payment_id, payer: r.payer, amount: Number(r.amount), kind: r.kind })),
      { sharedPayers, excludedSenders: EXCLUDED_SENDERS },
    );
    summary.ignored_transfers = result.ignored.length;
    summary.logged_only = result.logged.length;
    for (const l of result.logged) {
      console.warn(
        `[reconcile-payments] logged only: ${l.transfer.amount} ${l.transfer.currency} tx ${l.transfer.signature.slice(0, 8)}..${l.transfer.signature.slice(-4)} from ${maskAddress(l.transfer.sender)} — ${l.reason}`,
      );
    }
    const byInvoice = new Map<string, Assignment[]>();
    for (const a of result.assignments) byInvoice.set(a.invoiceId, [...(byInvoice.get(a.invoiceId) ?? []), a]);

    for (const inv of acted) {
      const list = byInvoice.get(inv.id) ?? [];
      if (list.length > 0) {
        // Normally one; several only for several partial top-ups or
        // several unclaimed review transfers. Apply in order; a confirm
        // ends the invoice.
        let last: InvoiceOutcome | null = null;
        let current = inv;
        for (const a of list) {
          const outcome = await applyAssignment(current, a);
          last = outcome;
          if (outcome.status === 'confirmed') summary.confirmed += 1;
          if (outcome.status === 'confirmed') {
            if (outcome.overpaid > 0) summary.overpaid += 1;
            if (outcome.amountClass === 'reference') summary.reference_matched += 1;
            if (outcome.shortfall > 0) {
              summary.underpaid_credited += 1;
              summary.underpaid_usd =
                Math.round((summary.underpaid_usd + overpaidUsdOf(outcome.shortfall, Number(inv.pay_amount), Number(inv.usd_amount))) * 1e6) / 1e6;
            }
          }
          if (outcome.status === 'partial') {
            summary.partial += 1;
            if (outcome.recorded) current = { ...current, status: 'partial' };
          }
          if (outcome.status === 'needs_review') {
            summary.needs_review += 1;
            if (outcome.recorded) current = { ...current, status: 'needs_review' };
          }
          if (outcome.status === 'confirmed' || outcome.status === 'confirm_failed') break;
        }
        if (last) outcomes.set(inv.id, last);
        continue;
      }

      if (!scan.ok) {
        outcomes.set(inv.id, { status: 'temporary_error', reason: scan.reason || 'scan incomplete' });
        continue;
      }

      if (inv.status === 'partial' || inv.status === 'needs_review') {
        outcomes.set(inv.id, { status: 'unchanged', invoiceStatus: inv.status });
      } else if (inv.status === 'pending') {
        const justExpired = await expireStalePendingPayment(inv.id, PENDING_INVOICE_TTL_MINUTES);
        if (justExpired) {
          summary.expired += 1;
          outcomes.set(inv.id, { status: 'expired' });
        } else {
          outcomes.set(inv.id, { status: 'not_found', reason: 'Not found yet' });
        }
      } else {
        outcomes.set(inv.id, { status: 'expired' });
      }
    }

    // Transfers we cannot attribute safely: alert the owner (cron only, so
    // a user's poll never reports other people's payments).
    if (!options.focusInvoiceId) {
      for (const amb of result.ambiguous) {
        summary.ambiguous += 1;
        await notifyOwner(
          {
            title: '⚠️ Incoming payment fits several invoices',
            lines: [
              `received ${amb.transfer.amount} ${amb.transfer.currency}`,
              `tx ${amb.transfer.signature.slice(0, 8)}..${amb.transfer.signature.slice(-4)} from ${maskAddress(amb.transfer.sender)}`,
              `could belong to invoices: ${amb.candidates.map((c) => c.slice(0, 8)).join(', ')}`,
              'Nothing was credited. Decide manually.',
            ],
          },
          `ambiguous:${amb.transfer.signature}`,
        );
      }
    }

    if (!scan.ok) {
      summary.ok = false;
      summary.reason = scan.reason;
    }
  }

  if (options.closeOldPending && !options.focusInvoiceId) {
    const old = await listPendingOlderThan(hoursAgoIso(now, LATE_PAYMENT_WINDOW_HOURS));
    for (const inv of old ?? []) {
      if (await expireStalePendingPayment(inv.id, PENDING_INVOICE_TTL_MINUTES)) summary.closed_for_good += 1;
    }
  }

  return { summary, outcomes };
}

async function applyAssignment(inv: PaymentRecord, a: Assignment): Promise<InvoiceOutcome> {
  const who = `invoice ${inv.id.slice(0, 8)} (key ${String(inv.key_id).slice(0, 8)})`;
  const tx = `tx ${a.signature.slice(0, 8)}..${a.signature.slice(-4)} from ${maskAddress(a.sender)}`;
  const receiptBase = {
    payment_id: inv.id,
    key_id: inv.key_id,
    tx_signature: a.signature,
    payer: a.sender,
    currency: inv.currency,
    amount: a.received,
  };
  const dedupe = (kind: string) => `${kind}:${inv.id}:${a.signature}`;

  if (a.action === 'partial') {
    const recorded = await recordReceipt({ ...receiptBase, kind: 'partial' });
    if (recorded) await markInvoiceState(inv.id, 'partial', a.total);
    await notifyOwner(
      {
        title: '⚠️ Partial payment (too small)',
        lines: [
          who,
          `expected ${describe(inv)}`,
          `received ${a.received} ${inv.currency}, total from this payer ${a.total}`,
          tx,
          recorded
            ? 'Stored as status=partial. NOT credited and the subscription is NOT active. If the same payer sends the rest within 7 days it is added up automatically.'
            : 'NOT stored (apply migrations/2026-12-04-payment-reconcile.sql). Nothing was credited. Handle manually.',
        ],
      },
      dedupe('partial'),
    );
    return { status: 'partial', signature: a.signature, total: a.total, recorded };
  }

  if (a.action === 'review') {
    const recorded = await recordReceipt({ ...receiptBase, kind: 'review' });
    if (inv.status !== 'needs_review') await markInvoiceState(inv.id, 'needs_review', a.total);
    await notifyOwner(
      {
        title: '🔎 Payment needs review',
        lines: [
          who,
          `expected ${describe(inv)}`,
          `received ${a.received} ${inv.currency} (more than 1.5x the invoice, or not attributable to a better match)`,
          tx,
          'Nothing was credited. Refund it, or credit it by hand.',
          recorded ? '' : 'Receipt NOT stored (apply the 2026-12-04 migration).',
        ].filter(Boolean),
      },
      dedupe('review'),
    );
    return { status: 'needs_review', signature: a.signature, reason: 'amount outside accepted range', recorded };
  }

  // ---- confirm ----
  if (inv.status === 'expired' || inv.status === 'needs_review' || inv.status === 'partial') {
    const reopened = await reopenPayment(inv.id, [inv.status]);
    if (reopened === 'amount_taken' || reopened === 'error') {
      const reason =
        reopened === 'amount_taken' ? 'another pending invoice holds the same amount' : 'database error while reopening';
      await notifyOwner(
        {
          title: '⚠️ Payment needs a manual check',
          lines: [who, `expected ${describe(inv)}`, `received ${a.received} ${inv.currency}`, tx, `Not credited: ${reason}.`],
        },
        dedupe('reopen'),
      );
      return { status: 'needs_review', signature: a.signature, reason, recorded: false };
    }
  }

  const confirm = await confirmPayment(inv.id, a.signature);
  if (!confirm.claimed) {
    return { status: 'confirm_failed', signature: a.signature, confirm };
  }

  const overpaidUsd = overpaidUsdOf(a.overpaid, Number(inv.pay_amount), Number(inv.usd_amount));
  await recordReceipt({ ...receiptBase, kind: 'payment' });
  await recordConfirmedAmounts(inv.id, a.total, a.overpaid, overpaidUsd);

  const tag = [a.amountClass, inv.status === 'expired' ? 'late' : ''].filter(Boolean).join(', ');
  await notifyOwner(
    {
      title: '✅ Payment confirmed',
      lines: [
        who,
        `expected ${describe(inv)}`,
        `received ${a.total} ${inv.currency} (${tag})`,
        tx,
      ],
    },
    dedupe('confirmed'),
  );
  // Recorded in the ledger above +0.1%; alerted only above max(2%, $1).
  if (shouldAlertOverpay(a.overpaid, Number(inv.pay_amount), Number(inv.usd_amount))) {
    await notifyOwner(
      {
        title: '💸 Overpaid — credited, extra not refunded',
        lines: [
          who,
          `expected ${describe(inv)}`,
          `received ${a.total} ${inv.currency}: extra ${a.overpaid.toFixed(6)} ${inv.currency} (about $${overpaidUsd.toFixed(2)})`,
          tx,
          'Refund the difference or give credit by hand.',
        ],
      },
      dedupe('overpaid'),
    );
  }
  return { status: 'confirmed', signature: a.signature, confirm, amountClass: a.amountClass, overpaid: a.overpaid, shortfall: a.shortfall };
}

// Re-exported so callers can reason about a single amount without a run.
export { classifyAmount };
export type { IncomingTransfer };
