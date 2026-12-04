// Version 1.0 — lib/billing-reconcile.ts
//
// Finds payments for API invoices (risk_api_payments) and credits them.
// Used by:
//   - the user's verify poll (verifyPaymentForKeyId, one invoice), and
//   - the reconcile cron (app/api/v1/admin/reconcile-payments, all open
//     invoices), so a payment is credited even if the user closed the
//     page, and a payment that arrives after the invoice expired is
//     still credited for LATE_PAYMENT_WINDOW_HOURS (72 h).
//
// Every run looks at ALL open invoices of the last 72 h as possible
// owners of each transfer (so the poll and the cron pick the same
// owner), but only ACTS on the invoices it was asked about.
//
// Safety:
//   - a signature already stored on any invoice or site order is never
//     used again (checked here, then enforced by the DB unique index);
//   - nothing is expired unless the on-chain scan finished cleanly;
//   - an underpayment is stored as 'partial' (or, if the migration is
//     not applied yet, reported to the owner) — never dropped.

import { BILLING_WALLET } from '@/lib/payment-config';
import { PENDING_INVOICE_TTL_MINUTES, formatPayAmount } from '@/lib/billing-pricing';
import {
  assignTransfers,
  CLOCK_BUFFER_SECONDS,
  LATE_PAYMENT_WINDOW_HOURS,
  maskAddress,
  type Assignment,
} from '@/lib/billing-match';
import { fetchIncomingTransfers } from '@/lib/billing-verify';
import {
  confirmPayment,
  expireStalePendingPayment,
  findUsedSignatures,
  listOpenInvoices,
  listPendingOlderThan,
  markPartialPayment,
  reopenExpiredPayment,
  type ConfirmPaymentResult,
  type PaymentRecord,
} from '@/lib/billing-store';
import { notifyOwner } from '@/lib/owner-notify';

export type InvoiceOutcome =
  | { status: 'confirmed'; signature: string; confirm: ConfirmPaymentResult; amountClass: Assignment['amountClass'] }
  | { status: 'confirm_failed'; signature: string; confirm: ConfirmPaymentResult }
  | { status: 'partial'; signature: string; received: number; recorded: boolean }
  | { status: 'needs_review'; signature: string; reason: string }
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
  partial: number;
  needs_review: number;
  expired: number;
  closed_for_good: number;
}

export interface ReconcileOptions {
  // Act on pending invoices plus invoices that expired at most this many
  // hours ago (by created_at). Capped at LATE_PAYMENT_WINDOW_HOURS.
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
    partial: 0,
    needs_review: 0,
    expired: 0,
    closed_for_good: 0,
  };
  const fail = (reason: string) => {
    summary.ok = false;
    summary.reason = reason;
    return { summary, outcomes };
  };

  const open = await listOpenInvoices(hoursAgoIso(now, LATE_PAYMENT_WINDOW_HOURS));
  if (!open) return fail('could not load invoices');
  summary.open_invoices = open.length;

  const actSince = now - actOnHours * 3600 * 1000;
  const acted = open.filter((inv) => {
    if (options.focusInvoiceId) return inv.id === options.focusInvoiceId;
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
    const fresh = scan.transfers.filter((t) => !used.has(t.signature));
    const assignments = assignTransfers(open, fresh);
    const byInvoice = new Map(assignments.map((a) => [a.invoiceId, a]));

    for (const inv of acted) {
      const a = byInvoice.get(inv.id);
      if (a) {
        const outcome = await applyAssignment(inv, a);
        outcomes.set(inv.id, outcome);
        if (outcome.status === 'confirmed') summary.confirmed += 1;
        if (outcome.status === 'partial') summary.partial += 1;
        if (outcome.status === 'needs_review') summary.needs_review += 1;
        continue;
      }

      if (!scan.ok) {
        outcomes.set(inv.id, { status: 'temporary_error', reason: scan.reason || 'scan incomplete' });
        continue;
      }

      if (inv.status === 'pending') {
        const justExpired = await expireStalePendingPayment(inv.id, PENDING_INVOICE_TTL_MINUTES);
        if (justExpired) {
          summary.expired += 1;
          outcomes.set(inv.id, { status: 'expired' });
          continue;
        }
        outcomes.set(inv.id, { status: 'not_found', reason: 'Not found yet' });
      } else {
        outcomes.set(inv.id, { status: 'expired' });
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

  if (a.amountClass === 'partial') {
    const recorded = await markPartialPayment(inv.id, a.signature, a.received);
    await notifyOwner({
      title: '⚠️ Partial payment (too small)',
      lines: [
        who,
        `expected ${describe(inv)}`,
        `received ${a.received} ${inv.currency}`,
        tx,
        recorded
          ? 'Stored as status=partial. Nothing was credited. Contact the payer or refund.'
          : 'NOT stored (apply migrations/2026-12-04-payment-reconcile.sql). Nothing was credited. Handle manually.',
      ],
    });
    return { status: 'partial', signature: a.signature, received: a.received, recorded };
  }

  if (inv.status === 'expired') {
    const reopened = await reopenExpiredPayment(inv.id);
    if (reopened === 'amount_taken' || reopened === 'error') {
      const reason =
        reopened === 'amount_taken'
          ? 'another pending invoice holds the same amount'
          : 'database error while reopening';
      await notifyOwner({
        title: '⚠️ Late payment needs a manual check',
        lines: [who, `expected ${describe(inv)}`, `received ${a.received} ${inv.currency}`, tx, `Not credited: ${reason}.`],
      });
      return { status: 'needs_review', signature: a.signature, reason };
    }
  }

  const confirm = await confirmPayment(inv.id, a.signature);
  if (!confirm.claimed) {
    return { status: 'confirm_failed', signature: a.signature, confirm };
  }

  await notifyOwner({
    title: '✅ Payment confirmed',
    lines: [
      who,
      `expected ${describe(inv)}`,
      `received ${a.received} ${inv.currency} (${a.amountClass}${inv.status === 'expired' ? ', late' : ''})`,
      tx,
    ],
  });
  return { status: 'confirmed', signature: a.signature, confirm, amountClass: a.amountClass };
}
