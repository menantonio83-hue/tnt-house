// Version 1.0 — app/api/v1/admin/reconcile-payments/route.ts
//
// Re-checks API invoices against the billing wallet and credits payments
// the user's own poll missed (tab closed, paid late, paid after expiry).
//
// Auth: `Authorization: Bearer $RECONCILE_SECRET` or `Bearer $CRON_SECRET` (same secret and same
// constant-time check as cleanup-history). Fails closed if unset.
//
// Who calls it (Vercel Hobby allows only daily crons):
//   - PRIMARY: Supabase pg_cron + pg_net, every 10 min (?window_hours=24)
//     and hourly (?window_hours=72) — migrations/2026-12-04-payment-reconcile-cron.sql;
//   - backup: .github/workflows/payment-reconcile.yml hourly;
//   - backstop: vercel.json daily cron (window 72 h).
// IDEMPOTENT: any number of overlapping or repeated calls is safe.
//
// Query: window_hours (default 24, max 72) — act on pending invoices
// plus invoices that expired within this window.
//
// Manual run:
//   curl -H "Authorization: Bearer $CRON_SECRET" \
//     "https://www.tnt-audit.com/api/v1/admin/reconcile-payments?window_hours=72"

import { NextRequest, NextResponse } from 'next/server';
import { secureCompare } from '@/lib/secure-compare';
import { reconcileInvoices } from '@/lib/billing-reconcile';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function handle(request: NextRequest) {
  const authHeader = request.headers.get('authorization');
  const bearer =
    authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : null;
  // RECONCILE_SECRET: Supabase pg_cron + GitHub backup. CRON_SECRET: Vercel's
  // own daily cron. Unset/empty values never match; both unset -> 401.
  const secrets = [process.env.RECONCILE_SECRET, process.env.CRON_SECRET].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  let ok = false;
  for (const secret of secrets) {
    if (secureCompare(bearer, secret)) ok = true; // no early exit: constant work
  }
  if (!ok) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const raw = Number(new URL(request.url).searchParams.get('window_hours') ?? '24');
  const windowHours = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), 72) : 24;

  try {
    const { summary } = await reconcileInvoices({ actOnHours: windowHours, closeOldPending: true });
    console.log('[reconcile-payments]', JSON.stringify({ windowHours, ...summary }));
    return NextResponse.json({ window_hours: windowHours, ...summary }, { status: summary.ok ? 200 : 502 });
  } catch (error) {
    console.error('[reconcile-payments] error:', error);
    return NextResponse.json({ ok: false, error: 'Internal error' }, { status: 500 });
  }
}

export async function GET(request: NextRequest) {
  return handle(request);
}

export async function POST(request: NextRequest) {
  return handle(request);
}
