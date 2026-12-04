import { it, expect, describe } from 'vitest';
import { NextRequest } from 'next/server';
import { assignTransfers, classifyAmount, underpayFraction, type IncomingTransfer, type OpenInvoice } from '@/lib/billing-match';
import { reconcileInvoices } from '@/lib/billing-reconcile';
import { verifyPaymentForKeyId } from '@/lib/billing-actions';
import { createInvoiceForKey } from '@/lib/billing-actions';
import { BILLING_WALLET, EXCLUDED_SENDERS, USDC_MINT, X402_WALLET } from '@/lib/payment-config';
import { creditOf, failNext, rows, setFetchHandler } from './fakes/state';

const NOW_S = Math.floor(Date.parse('2026-10-30T12:00:00.000Z') / 1000);
const SENDER = 'SenderWa11et1111111111111111111111111111111';

function iso(secondsAgo: number): string {
  return new Date((NOW_S - secondsAgo) * 1000).toISOString();
}

function seedKey(id = 'key-1') {
  rows('api_keys').push({ id, tier: 'free', credit_balance_usd: 0, revoked: false });
}

function seedInvoice(
  id: string,
  payAmount: number,
  status: string,
  secondsAgo: number,
  usd = 5,
  currency = 'USDC',
  extra: Record<string, unknown> = {},
) {
  rows('risk_api_payments').push({
    ...extra,
    id,
    key_id: (extra.key_id as string) ?? 'key-1',
    kind: 'topup',
    currency,
    usd_amount: usd,
    pay_amount: payAmount,
    status,
    tx_signature: null,
    created_at: iso(secondsAgo),
    confirmed_at: null,
  });
}

function usdcTx(
  signature: string,
  amount: number,
  secondsAgo: number,
  opts: { to?: string; feePayer?: string; from?: string; reference?: string; mint?: string } = {},
) {
  return {
    ...(opts.reference
      ? {
          // Helius lists every instruction account, the Solana Pay reference included.
          instructions: [{ accounts: ['SrcTokenAcct', 'DstTokenAcct', opts.from ?? SENDER, opts.reference] }],
        }
      : {}),
    signature,
    timestamp: NOW_S - secondsAgo,
    transactionError: null,
    feePayer: opts.feePayer ?? opts.from ?? SENDER,
    tokenTransfers: [
      { mint: opts.mint ?? USDC_MINT, toUserAccount: opts.to ?? BILLING_WALLET, fromUserAccount: opts.from ?? SENDER, tokenAmount: amount },
    ],
    nativeTransfers: [],
  };
}

const telegram: string[] = [];

function helius(pages: (url: URL) => unknown | Response) {
  const calls: URL[] = [];
  telegram.length = 0;
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  setFetchHandler(async (raw, init) => {
    const url = new URL(raw);
    if (url.hostname === 'api.telegram.org') {
      telegram.push(String(JSON.parse(String(init?.body)).text));
      return new Response('{}', { status: 200 });
    }
    if (url.hostname.includes('helius')) {
      calls.push(url);
      const out = pages(url);
      return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200 });
    }
    if (url.pathname.endsWith('/verify')) return new Response(JSON.stringify({ isValid: true }), { status: 200 });
    if (url.pathname.endsWith('/settle')) {
      return new Response(JSON.stringify({ success: true, transaction: 'x402-sig-1', payer: SENDER }), { status: 200 });
    }
    if (url.hostname.includes('facilitator') || url.hostname.includes('dexscreener') || url.hostname.includes('rugcheck')) {
      return new Response('{}', { status: 200 });
    }
    throw new Error(`unexpected outbound request: ${raw}`);
  });
  return calls;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('tolerance matching', () => {
  it('classifies exact, within (small under / over), partial and none', () => {
    expect(classifyAmount(5.003117, 5.003117, 'USDC')).toBe('exact');
    expect(classifyAmount(4.96, 5.003117, 'USDC')).toBe('within'); // -0.9%
    expect(classifyAmount(6, 5.003117, 'USDC')).toBe('within'); // overpay
    expect(classifyAmount(4.0, 5.003117, 'USDC', 5)).toBe('partial'); // below the 10% cap tolerance
    expect(classifyAmount(2.0, 5.003117, 'USDC', 5)).toBe('review'); // 40%
    expect(classifyAmount(8.0, 5.003117, 'USDC', 5)).toBe('review'); // > 1.5x
    expect(classifyAmount(0.1, 5.003117, 'USDC', 5)).toBe('dust'); // < 5%
    expect(classifyAmount(0.425917, 0.425917, 'SOL')).toBe('exact');
    expect(classifyAmount(0.4217, 0.425917, 'SOL')).toBe('within');
    expect(classifyAmount(3772469.3, 3772469, 'MRDT')).toBe('exact');
  });

  it('two close invoices: each gets its own transfer, one transfer never pays two', () => {
    const invoices: OpenInvoice[] = [
      { id: 'A', currency: 'USDC', pay_amount: 5.003, created_at: iso(600) },
      { id: 'B', currency: 'USDC', pay_amount: 5.007, created_at: iso(500) },
    ];
    const t = (signature: string, amount: number): IncomingTransfer => ({
      signature,
      amount,
      currency: 'USDC',
      timestamp: NOW_S - 100,
      sender: SENDER,
    });

    const both = assignTransfers(invoices, [t('s1', 5.007), t('s2', 4.98)]).assignments;
    expect(both.find((a) => a.invoiceId === 'B')?.signature).toBe('s1');
    expect(both.find((a) => a.invoiceId === 'A')?.signature).toBe('s2');

    const one = assignTransfers(invoices, [t('s1', 5.007)]).assignments;
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({ invoiceId: 'B', signature: 's1', amountClass: 'exact' });
  });

  it('a transfer older than the invoice never pays it', () => {
    const inv: OpenInvoice = { id: 'A', currency: 'USDC', pay_amount: 5.003, created_at: iso(60) };
    const old: IncomingTransfer = { signature: 's', amount: 5.003, currency: 'USDC', timestamp: NOW_S - 3600, sender: null };
    const r = assignTransfers([inv], [old]);
    expect(r.assignments).toHaveLength(0);
    expect(r.ignored).toHaveLength(1);
  });

  it('the verify poll credits a small underpay (exchange fee) within 1%', async () => {
    seedKey();
    seedInvoice('inv-1', 5.004321, 'pending', 120);
    helius(() => [usdcTx('sig-under', 4.98, 60)]);
    const result = await verifyPaymentForKeyId('key-1', 'inv-1');
    expect(result.body.verified).toBe(true);
    expect(creditOf('key-1')).toBe(5);
  });
});

describe('Helius pagination', () => {
  it('follows before-signature past a full page until the payment is found', async () => {
    seedKey();
    seedInvoice('inv-1', 5.004321, 'pending', 3600);
    const page1 = Array.from({ length: 100 }, (_, i) =>
      usdcTx(`noise-${i}`, 1, 100 + i, { to: 'SomeoneElse1111111111111111111111111111111' }),
    );
    const calls = helius((url) => {
      const before = url.searchParams.get('before-signature');
      if (!before) return page1;
      if (before === 'noise-99') return [usdcTx('sig-paid', 5.004321, 1800)];
      return [];
    });
    const result = await verifyPaymentForKeyId('key-1', 'inv-1');
    expect(result.body.verified).toBe(true);
    expect(calls.map((u) => u.searchParams.get('before-signature'))).toEqual([null, 'noise-99']);
    expect(calls[0].searchParams.get('type')).toBeNull();
    expect(calls[0].searchParams.get('before')).toBeNull();
  });

  it('continues after Helius "Failed to find events" continuation error', async () => {
    seedKey();
    seedInvoice('inv-1', 5.004321, 'pending', 3600);
    const cont = '5'.repeat(64);
    const calls = helius((url) => {
      if (!url.searchParams.get('before-signature')) {
        return new Response(
          JSON.stringify({
            error: `Failed to find events within the search period. To continue search, query the API again with the \`before-signature\` parameter set to ${cont}.`,
          }),
          { status: 404 },
        );
      }
      return [usdcTx('sig-paid', 5.004321, 1800)];
    });
    const result = await verifyPaymentForKeyId('key-1', 'inv-1');
    expect(result.body.verified).toBe(true);
    expect(calls[1].searchParams.get('before-signature')).toBe(cont);
  });

  it('a Helius failure never expires an invoice', async () => {
    seedKey();
    seedInvoice('inv-1', 5.004321, 'pending', 3 * 3600);
    helius(() => new Response('boom', { status: 500 }));
    const result = await verifyPaymentForKeyId('key-1', 'inv-1');
    expect(result.status).toBe(503);
    expect(rows('risk_api_payments')[0].status).toBe('pending');
  });
});

describe('late payments and double credit', () => {
  it('cron credits a payment that arrived after the invoice expired', async () => {
    seedKey();
    seedInvoice('inv-late', 5.004321, 'expired', 5 * 3600);
    helius(() => [usdcTx('sig-late', 5.004321, 3600)]);

    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    expect(summary.confirmed).toBe(1);
    const row = rows('risk_api_payments')[0];
    expect(row.status).toBe('confirmed');
    expect(row.tx_signature).toBe('sig-late');
    expect(creditOf('key-1')).toBe(5);
  });

  it('the user poll also credits a late payment on an expired invoice (within 72 h)', async () => {
    seedKey();
    seedInvoice('inv-late', 5.004321, 'expired', 2 * 3600);
    helius(() => [usdcTx('sig-late', 5.004321, 600)]);
    const result = await verifyPaymentForKeyId('key-1', 'inv-late');
    expect(result.body.verified).toBe(true);
    expect(creditOf('key-1')).toBe(5);
  });

  it('an expired invoice older than 72 h stays closed', async () => {
    seedKey();
    seedInvoice('inv-old', 5.004321, 'expired', 80 * 3600);
    helius(() => [usdcTx('sig-late', 5.004321, 600)]);
    const result = await verifyPaymentForKeyId('key-1', 'inv-old');
    expect(result.body.expired).toBe(true);
    expect(creditOf('key-1')).toBe(0);
  });

  it('the same signature is credited once across cron runs and polls', async () => {
    seedKey();
    seedInvoice('inv-1', 5.004321, 'pending', 600);
    helius(() => [usdcTx('sig-once', 5.004321, 300)]);

    await reconcileInvoices({ actOnHours: 24 });
    await reconcileInvoices({ actOnHours: 72 });
    const poll = await verifyPaymentForKeyId('key-1', 'inv-1');
    expect(poll.body.verified).toBe(true);
    expect(creditOf('key-1')).toBe(5);

    // A second invoice with the same amount cannot reuse that signature.
    seedInvoice('inv-2', 5.004321, 'pending', 200);
    const second = await reconcileInvoices({ actOnHours: 24 });
    expect(second.summary.confirmed).toBe(0);
    expect(creditOf('key-1')).toBe(5);
  });

  it('the wallet\'s own transactions (swaps) are never treated as payments', async () => {
    seedKey();
    seedInvoice('inv-1', 5.004321, 'pending', 600);
    helius(() => [usdcTx('sig-swap', 5.004321, 300, { feePayer: BILLING_WALLET })]);
    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    expect(summary.confirmed).toBe(0);
  });
});

describe('tolerance with a fixed part', () => {
  it('fraction is max(1%, $0.50/usd), capped at 10%', () => {
    expect(underpayFraction(45)).toBeCloseTo(0.5 / 45, 6);
    expect(underpayFraction(100)).toBe(0.01);
    expect(underpayFraction(10)).toBeCloseTo(0.05, 6);
    expect(underpayFraction(5)).toBeCloseTo(0.1, 6);
    expect(underpayFraction(1)).toBe(0.1);
    expect(underpayFraction(undefined)).toBe(0.01);
  });

  it('a $10 invoice paid $0.45 short (flat exchange fee) is credited', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    helius(() => [usdcTx('sig-fee', 9.55, 300)]);
    const result = await verifyPaymentForKeyId('key-1', 'inv-1');
    expect(result.body.verified).toBe(true);
    expect(creditOf('key-1')).toBe(10);
  });

  it('two same-size invoices: an exact payer is never stolen by a fee-shortened transfer', async () => {
    seedKey();
    seedInvoice('A', 10.003, 'pending', 700, 10);
    seedInvoice('B', 10.007, 'pending', 600, 10);
    helius(() => [usdcTx('sig-exact-B', 10.007, 300), usdcTx('sig-short', 9.6, 200, { from: 'OtherPayer111111111111111111111111111111111' })]);
    await reconcileInvoices({ actOnHours: 24 });
    const byId = Object.fromEntries(rows('risk_api_payments').map((r) => [r.id as string, r]));
    expect(byId.B.tx_signature).toBe('sig-exact-B');
    expect(byId.A.tx_signature).toBe('sig-short');
  });

  it('a transfer inside the accepted range of two invoices is ambiguous: alert, no credit', async () => {
    seedKey();
    seedInvoice('A', 10.003, 'pending', 700, 10);
    seedInvoice('B', 10.007, 'pending', 600, 10);
    helius(() => [usdcTx('sig-short', 9.6, 200)]);
    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    expect(summary.confirmed).toBe(0);
    expect(summary.ambiguous).toBe(1);
    expect(creditOf('key-1')).toBe(0);
    expect(telegram.join('\n')).toContain('fits several invoices');
    // second run: same alert is not repeated
    await reconcileInvoices({ actOnHours: 24 });
    expect(telegram.filter((m) => m.includes('fits several invoices'))).toHaveLength(1);
  });
});

describe('overpay', () => {
  it('credits, records the extra and alerts; no refund', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    helius(() => [usdcTx('sig-over', 13, 300)]);
    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    expect(summary.confirmed).toBe(1);
    expect(summary.overpaid).toBe(1);
    expect(creditOf('key-1')).toBe(10);
    const row = rows('risk_api_payments')[0];
    expect(row.received_amount).toBe(13);
    expect(Number(row.overpaid_amount)).toBeCloseTo(2.999883, 5);
    expect(Number(row.overpaid_usd)).toBeCloseTo(2.999883, 4);
    const text = telegram.join('\n');
    expect(text).toContain('Payment confirmed');
    expect(text).toContain('Overpaid');
  });

  it('a normal exact payment has no overpay alert', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    helius(() => [usdcTx('sig-ok', 10.000117, 300)]);
    await reconcileInvoices({ actOnHours: 24 });
    expect(telegram.join('\n')).not.toContain('Overpaid');
  });
});

describe('needs_review (outside every range)', () => {
  it('more than 1.5x -> needs_review, receipt stored, alert once, nothing credited', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    helius(() => [usdcTx('sig-huge', 40, 300)]);
    const first = await reconcileInvoices({ actOnHours: 24 });
    expect(first.summary.needs_review).toBe(1);
    expect(rows('risk_api_payments')[0].status).toBe('needs_review');
    expect(rows('risk_api_payment_receipts')).toHaveLength(1);
    expect(rows('risk_api_payment_receipts')[0]).toMatchObject({ tx_signature: 'sig-huge', kind: 'review' });
    expect(creditOf('key-1')).toBe(0);
    expect(telegram.filter((m) => m.includes('needs review'))).toHaveLength(1);

    await reconcileInvoices({ actOnHours: 24 });
    expect(rows('risk_api_payment_receipts')).toHaveLength(1);
    expect(telegram.filter((m) => m.includes('needs review'))).toHaveLength(1);
  });

  it('under 50% of the invoice is only logged, never needs_review', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    helius(() => [usdcTx('sig-low', 3, 300)]);
    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    expect(summary.needs_review).toBe(0);
    expect(summary.logged_only).toBe(1);
    expect(rows('risk_api_payments')[0].status).toBe('pending');
    expect(telegram.filter((m) => m.includes('needs review'))).toHaveLength(0);
  });

  it('dust and transfers outside every invoice window are ignored, not flagged', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    helius(() => [usdcTx('sig-dust', 0.01, 300), usdcTx('sig-before', 40, 3600)]);
    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    expect(summary.needs_review).toBe(0);
    expect(summary.logged_only).toBe(1); // dust: logged only
    expect(summary.ignored_transfers).toBe(0); // the pre-invoice transfer is not even scanned
    expect(rows('risk_api_payment_receipts')).toHaveLength(0);
  });

  it('a pending site order amount is never mistaken for an invoice payment', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    rows('site_orders').push({ id: 'o1', currency: 'USDC', pay_amount: 3.007615, status: 'pending', created_at: iso(500) });
    helius(() => [usdcTx('sig-site', 3.007615, 300)]);
    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    expect(summary.needs_review).toBe(0);
    expect(summary.partial).toBe(0);
  });

  it('a later exact payment still credits a needs_review invoice', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'needs_review', 600, 10);
    helius(() => [usdcTx('sig-right', 10.000117, 300)]);
    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    expect(summary.confirmed).toBe(1);
    expect(rows('risk_api_payments')[0].status).toBe('confirmed');
  });
});

describe('partial payments with receipts and same-payer top-up', () => {
  it('stores the receipt, status partial, alerts once, credits nothing', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    helius(() => [usdcTx('sig-part', 7, 300)]); // 70%: below the 5% tolerance, above 50%
    const result = await verifyPaymentForKeyId('key-1', 'inv-1');
    expect(result.body.partial).toBe(true);
    const row = rows('risk_api_payments')[0];
    expect(row.status).toBe('partial');
    expect(row.received_amount).toBe(7);
    expect(rows('risk_api_payment_receipts')[0]).toMatchObject({ tx_signature: 'sig-part', payer: SENDER, amount: 7, kind: 'partial' });
    expect(creditOf('key-1')).toBe(0);
    expect(telegram.filter((m) => m.includes('Partial payment'))).toHaveLength(1);
  });

  it('a second transfer from the SAME payer completes it; the sum credits once', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 3600, 10);
    let txs = [usdcTx('sig-part', 7, 3000)];
    helius(() => txs);
    await reconcileInvoices({ actOnHours: 24 });
    expect(rows('risk_api_payments')[0].status).toBe('partial');

    txs = [usdcTx('sig-part', 7, 3000), usdcTx('sig-rest', 3, 600)];
    const second = await reconcileInvoices({ actOnHours: 72 });
    expect(second.summary.confirmed).toBe(1);
    const row = rows('risk_api_payments')[0];
    expect(row.status).toBe('confirmed');
    expect(row.tx_signature).toBe('sig-rest');
    expect(row.received_amount).toBe(10);
    expect(creditOf('key-1')).toBe(10);

    await reconcileInvoices({ actOnHours: 72 });
    expect(creditOf('key-1')).toBe(10);
  });

  it('a transfer from a DIFFERENT payer is not added to a partial invoice', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'partial', 3600, 10);
    rows('risk_api_payment_receipts').push({ payment_id: 'inv-1', tx_signature: 'sig-part', payer: SENDER, currency: 'USDC', amount: 7, kind: 'partial' });
    helius(() => [usdcTx('sig-other', 3, 600, { from: 'OtherPayer111111111111111111111111111111111' })]);
    const { summary } = await reconcileInvoices({ actOnHours: 72 });
    expect(summary.confirmed).toBe(0);
    expect(rows('risk_api_payments')[0].status).toBe('partial');
  });

  it('a partial invoice is never activated by the partial alone, even if polled again', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'partial', 600, 10);
    rows('risk_api_payment_receipts').push({ payment_id: 'inv-1', tx_signature: 'sig-part', payer: SENDER, currency: 'USDC', amount: 7, kind: 'partial' });
    helius(() => [usdcTx('sig-part', 7, 300)]);
    const result = await verifyPaymentForKeyId('key-1', 'inv-1');
    expect(result.body.verified).toBe(false);
    expect(result.body.partial).toBe(true);
    expect(creditOf('key-1')).toBe(0);
  });

  it('without the migration: alert is sent once, nothing stored, nothing credited, no crash', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    helius(() => [usdcTx('sig-part', 7, 300)]);
    failNext('risk_api_payment_receipts', 'insert', { message: 'relation "public.risk_api_payment_receipts" does not exist', code: '42P01' });
    const { outcomes } = await reconcileInvoices({ actOnHours: 24 });
    expect(outcomes.get('inv-1')).toMatchObject({ status: 'partial', recorded: false });
    expect(rows('risk_api_payments')[0].status).toBe('pending');
    expect(creditOf('key-1')).toBe(0);
    expect(telegram.join('\n')).toContain('NOT stored');
    // next run repeats the analysis but not the alert
    failNext('risk_api_payment_receipts', 'insert', { message: 'relation does not exist', code: '42P01' });
    await reconcileInvoices({ actOnHours: 24 });
    expect(telegram.filter((m) => m.includes('Partial payment'))).toHaveLength(1);
  });
});

describe('Helius hosts', () => {
  it('uses mainnet.helius-rpc.com first and falls back to api.helius.xyz on error', async () => {
    seedKey();
    seedInvoice('inv-1', 5.004321, 'pending', 600);
    const calls = helius((url) => {
      if (url.hostname === 'mainnet.helius-rpc.com') return new Response('down', { status: 503 });
      return [usdcTx('sig-ok', 5.004321, 300)];
    });
    const result = await verifyPaymentForKeyId('key-1', 'inv-1');
    expect(result.body.verified).toBe(true);
    expect(calls.map((u) => u.hostname)).toEqual(['mainnet.helius-rpc.com', 'api.helius.xyz']);
  });

  it('does not touch the fallback when the primary works', async () => {
    seedKey();
    seedInvoice('inv-1', 5.004321, 'pending', 600);
    const calls = helius(() => [usdcTx('sig-ok', 5.004321, 300)]);
    await verifyPaymentForKeyId('key-1', 'inv-1');
    expect(new Set(calls.map((u) => u.hostname))).toEqual(new Set(['mainnet.helius-rpc.com']));
  });
});

describe('x402 logging', () => {
  function x402Header(transaction: string) {
    return Buffer.from(
      JSON.stringify({ x402Version: 2, payload: { transaction }, resource: { url: 'https://www.tnt-audit.com/api/v1/token-risk/x402' } }),
    ).toString('base64');
  }
  async function paidCall(tx: string) {
    const { GET } = await import('@/app/api/v1/token-risk/x402/route');
    return GET(
      new NextRequest(`https://www.tnt-audit.com/api/v1/token-risk/x402?mint=${USDC_MINT}`, {
        headers: { 'x-payment': x402Header(tx) },
      }),
    );
  }

  it('writes each settled payment to x402_payments', async () => {
    helius(() => []);
    const res = await paidCall('tx-a');
    expect(res.status).toBe(200);
    await flush();
    expect(rows('x402_payments')).toHaveLength(1);
    expect(rows('x402_payments')[0]).toMatchObject({ tx_signature: 'x402-sig-1', payer: SENDER, amount_atomic: '20000' });
  });

  it('a settle response without payer is still logged (payer null)', async () => {
    setFetchHandler(async (raw) => {
      const url = new URL(raw);
      if (url.pathname.endsWith('/verify')) return new Response(JSON.stringify({ isValid: true }), { status: 200 });
      if (url.pathname.endsWith('/settle')) return new Response(JSON.stringify({ success: true, transaction: 'x402-no-payer' }), { status: 200 });
      return new Response('{}', { status: 200 });
    });
    const res = await paidCall('tx-np');
    expect(res.status).toBe(200);
    await flush();
    expect(rows('x402_payments')[0]).toMatchObject({ tx_signature: 'x402-no-payer', payer: null });
  });

  it('a missing x402_payments table does not break the paid call', async () => {
    helius(() => []);
    failNext('x402_payments', 'insert', { message: 'relation "public.x402_payments" does not exist', code: '42P01' });
    const res = await paidCall('tx-b');
    expect(res.status).toBe(200);
    await flush();
    expect(rows('x402_payments')).toHaveLength(0);
  });
});

describe('reconcile endpoint', () => {
  it('refuses without CRON_SECRET', async () => {
    process.env.CRON_SECRET = 'test-cron-secret';
    const { GET } = await import('@/app/api/v1/admin/reconcile-payments/route');
    const denied = await GET(new NextRequest('https://www.tnt-audit.com/api/v1/admin/reconcile-payments'));
    expect(denied.status).toBe(401);

    seedKey();
    seedInvoice('inv-1', 5.004321, 'pending', 600);
    helius(() => [usdcTx('sig-cron', 5.004321, 300)]);
    const ok = await GET(
      new NextRequest('https://www.tnt-audit.com/api/v1/admin/reconcile-payments?window_hours=72', {
        headers: { authorization: 'Bearer test-cron-secret' },
      }),
    );
    expect(ok.status).toBe(200);
    expect((await ok.json()).confirmed).toBe(1);
    delete process.env.CRON_SECRET;
  });
});

// ---------------------------------------------------------------------
// Second review: reference binding, ambiguity, review filters, thresholds
// ---------------------------------------------------------------------
const REF_A = 'RefAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const REF_B = 'RefBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const OTHER = 'OtherPayer111111111111111111111111111111111';

function inv(id: string, pay: number, secondsAgo: number, extra: Partial<OpenInvoice> = {}): OpenInvoice {
  return { id, currency: 'USDC', pay_amount: pay, usd_amount: 10, created_at: iso(secondsAgo), status: 'pending', ...extra };
}
function tr(signature: string, amount: number, extra: Partial<IncomingTransfer> = {}): IncomingTransfer {
  return { signature, amount, currency: 'USDC', timestamp: NOW_S - 100, sender: SENDER, ...extra };
}

describe('Solana Pay reference binding', () => {
  it('reference wins over amount: it pays ITS invoice even when the amount fits two others', () => {
    const invoices = [inv('A', 10.003, 700, { reference: REF_A }), inv('B', 10.007, 600, { reference: REF_B })];
    const r = assignTransfers(invoices, [tr('s1', 9.6, { accountKeys: ['x', REF_B] })]);
    expect(r.ambiguous).toHaveLength(0);
    expect(r.assignments).toHaveLength(1);
    expect(r.assignments[0]).toMatchObject({ invoiceId: 'B', amountClass: 'reference', action: 'confirm' });
  });

  it('reference wins even over an exact amount of another invoice', () => {
    const invoices = [inv('A', 10.003, 700, { reference: REF_A }), inv('B', 10.007, 600, { reference: REF_B })];
    // amount equals B exactly, but the transaction carries A's reference
    const r = assignTransfers(invoices, [tr('s1', 10.007, { accountKeys: [REF_A] })]);
    expect(r.assignments).toHaveLength(1);
    expect(r.assignments[0]).toMatchObject({ invoiceId: 'A', amountClass: 'reference' });
  });

  it('an unknown reference is ignored; matching falls back to the exact amount', () => {
    const invoices = [inv('A', 10.003, 700, { reference: REF_A })];
    const r = assignTransfers(invoices, [tr('s1', 10.003, { accountKeys: ['SomeOtherReference'] })]);
    expect(r.assignments[0]).toMatchObject({ invoiceId: 'A', amountClass: 'exact' });
  });

  it('end to end: partial amounts with the reference add up across DIFFERENT payers, credit once', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 3600, 10, 'USDC', { reference: REF_A });
    let txs = [usdcTx('sig-1', 7, 3000, { reference: REF_A })];
    helius(() => txs);
    await reconcileInvoices({ actOnHours: 24 });
    expect(rows('risk_api_payments')[0].status).toBe('partial');
    expect(creditOf('key-1')).toBe(0);

    txs = [usdcTx('sig-1', 7, 3000, { reference: REF_A }), usdcTx('sig-2', 3, 600, { reference: REF_A, from: OTHER })];
    const second = await reconcileInvoices({ actOnHours: 72 });
    expect(second.summary.confirmed).toBe(1);
    expect(second.summary.reference_matched).toBe(1);
    expect(creditOf('key-1')).toBe(10);
    expect(rows('risk_api_payments')[0].received_amount).toBe(10);
  });

  it('an invoice without a reference (old row / missing column) still works by exact amount', async () => {
    seedKey();
    seedInvoice('inv-1', 5.004321, 'pending', 600);
    helius(() => [usdcTx('sig-exact', 5.004321, 300)]);
    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    expect(summary.confirmed).toBe(1);
    expect(summary.reference_matched).toBe(0);
  });

  it('createInvoiceForKey returns a reference and a Solana Pay URL carrying it', async () => {
    const key = { id: 'key-1', tier: 'free', credit_balance_usd: 0, revoked: false } as never;
    rows('api_keys').push({ id: 'key-1', tier: 'free', credit_balance_usd: 0, revoked: false });
    helius(() => []);
    const res = await createInvoiceForKey(key, { kind: 'topup', currency: 'USDC', usd_amount: 5 });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(typeof body.reference).toBe('string');
    expect(String(body.solana_pay_url)).toContain(`&reference=${body.reference}`);
    expect(String(body.solana_pay_url)).toContain('spl-token=' + USDC_MINT);
    expect(rows('risk_api_payments')[0].reference).toBe(body.reference);
  });

  it('without the reference column the invoice is still created (reference null)', async () => {
    const key = { id: 'key-1', tier: 'free', credit_balance_usd: 0, revoked: false } as never;
    rows('api_keys').push({ id: 'key-1', tier: 'free', credit_balance_usd: 0, revoked: false });
    helius(() => []);
    failNext('risk_api_payments', 'insert', { message: 'column "reference" of relation "risk_api_payments" does not exist', code: '42703' });
    const res = await createInvoiceForKey(key, { kind: 'topup', currency: 'USDC', usd_amount: 5 });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body.reference).toBeNull();
    expect(String(body.solana_pay_url)).not.toContain('reference=');
    expect(rows('risk_api_payments')).toHaveLength(1);
  });
});

describe('shared payers need a reference or the exact amount', () => {
  const partialInv = inv('P', 10.000117, 3600, { status: 'partial', key_id: 'key-1' });
  const receipt = [{ invoiceId: 'P', payer: SENDER, amount: 7, kind: 'partial' }];

  it('not shared: the same payer completes the partial (secondary rule)', () => {
    const r = assignTransfers([partialInv], [tr('rest', 3)], receipt);
    expect(r.assignments[0]).toMatchObject({ invoiceId: 'P', action: 'confirm', amountClass: 'topup', total: 10 });
  });

  it('shared: the same payer wallet alone does NOT bind the top-up', () => {
    const r = assignTransfers([partialInv], [tr('rest', 3)], receipt, { sharedPayers: new Set([SENDER]) });
    expect(r.assignments).toHaveLength(0);
  });

  it('shared payer + reference still binds', () => {
    const withRef = { ...partialInv, reference: REF_A };
    const r = assignTransfers([withRef], [tr('rest', 3, { accountKeys: [REF_A] })], receipt, { sharedPayers: new Set([SENDER]) });
    expect(r.assignments[0]).toMatchObject({ invoiceId: 'P', action: 'confirm', amountClass: 'reference', total: 10 });
  });

  it('end to end: a payer that paid another key\'s invoice is shared; no top-up without reference', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'partial', 3600, 10);
    seedInvoice('inv-2', 10.000999, 'confirmed', 7200, 10, 'USDC', { key_id: 'key-2' });
    rows('risk_api_payment_receipts').push(
      { payment_id: 'inv-1', key_id: 'key-1', tx_signature: 'sig-part', payer: SENDER, currency: 'USDC', amount: 7, kind: 'partial' },
      { payment_id: 'inv-2', key_id: 'key-2', tx_signature: 'sig-other-key', payer: SENDER, currency: 'USDC', amount: 10.000999, kind: 'payment' },
    );
    helius(() => [usdcTx('sig-rest', 3, 600)]);
    const { summary } = await reconcileInvoices({ actOnHours: 72 });
    expect(summary.confirmed).toBe(0);
    expect(creditOf('key-1')).toBe(0);
  });
});

describe('ambiguity (replaces the 0.2% margin)', () => {
  it('a transfer in the range of two invoices is ambiguous, whatever their spacing', () => {
    // 9.97 is within tolerance of both 10.003 and 9.6; the old closest-wins rule picked one
    const r = assignTransfers([inv('A', 10.003, 700), inv('B', 9.6, 600)], [tr('s1', 9.97)]);
    expect(r.assignments).toHaveLength(0);
    expect(r.ambiguous).toHaveLength(1);
    expect(r.ambiguous[0].candidates.sort()).toEqual(['A', 'B']);
  });

  it('...unless the payer owns an earlier receipt of exactly one of them', () => {
    const invoices = [inv('A', 10.003, 700), inv('B', 10.007, 600, { status: 'needs_review' })];
    const receipts = [{ invoiceId: 'B', payer: SENDER, amount: 40, kind: 'review' }];
    const r = assignTransfers(invoices, [tr('s1', 9.6)], receipts);
    expect(r.ambiguous).toHaveLength(0);
    expect(r.assignments[0]).toMatchObject({ invoiceId: 'B', amountClass: 'within' });
  });

  it('...but not when that payer is shared', () => {
    const invoices = [inv('A', 10.003, 700), inv('B', 10.007, 600, { status: 'needs_review' })];
    const receipts = [{ invoiceId: 'B', payer: SENDER, amount: 40, kind: 'review' }];
    const r = assignTransfers(invoices, [tr('s1', 9.6)], receipts, { sharedPayers: new Set([SENDER]) });
    expect(r.assignments).toHaveLength(0);
    expect(r.ambiguous).toHaveLength(1);
  });

  it('exact salted amount and the reference still disambiguate', () => {
    const invoices = [inv('A', 10.003, 700, { reference: REF_A }), inv('B', 10.007, 600)];
    const exact = assignTransfers(invoices, [tr('s1', 10.007)]);
    expect(exact.assignments[0]).toMatchObject({ invoiceId: 'B', amountClass: 'exact' });
    const ref = assignTransfers(invoices, [tr('s2', 9.7, { accountKeys: [REF_A] })]);
    expect(ref.assignments[0]).toMatchObject({ invoiceId: 'A', amountClass: 'reference' });
  });
});

describe('needs_review filters', () => {
  it('our own wallets and the configured list are never flagged; the test payer is not excluded', () => {
    expect(EXCLUDED_SENDERS).toContain(BILLING_WALLET);
    expect(EXCLUDED_SENDERS).toContain(X402_WALLET);
    expect(EXCLUDED_SENDERS.some((a) => a.startsWith('7oqA'))).toBe(false);

    const invoices = [inv('A', 10.000117, 600)];
    const own = assignTransfers(invoices, [tr('s1', 40, { sender: X402_WALLET })], [], { excludedSenders: EXCLUDED_SENDERS });
    expect(own.assignments).toHaveLength(0);
    expect(own.logged).toHaveLength(1);
    const configured = assignTransfers(invoices, [tr('s2', 40, { sender: 'KnownExchange1111' })], [], { excludedSenders: [...EXCLUDED_SENDERS, 'KnownExchange1111'] });
    expect(configured.logged).toHaveLength(1);
    // anyone else (including the owner's test payer) is still reviewed
    const stranger = assignTransfers(invoices, [tr('s3', 40, { sender: SENDER })], [], { excludedSenders: EXCLUDED_SENDERS });
    expect(stranger.assignments[0]).toMatchObject({ action: 'review' });
  });

  it('end to end: x402 wallet paying us 40 USDC is logged only', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    helius(() => [usdcTx('sig-own', 40, 300, { from: X402_WALLET })]);
    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    expect(summary.needs_review).toBe(0);
    expect(summary.logged_only).toBe(1);
  });

  it('only accepted mints are read: an unknown token is not even a transfer', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    helius(() => [usdcTx('sig-bonk', 40, 300, { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' })]);
    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    expect(summary.transfers_seen).toBe(0);
    expect(summary.needs_review).toBe(0);
  });

  it('amount floor is max(50% of invoice, $1)', () => {
    // tiny invoice: 50% of it is 0.2, but the floor is $1 (= 1.0 USDC here)
    const small = inv('S', 0.4, 600, { usd_amount: 0.4 }); // floor = max(0.2, 1 USD = 1.0 USDC) = 1.0
    const below = assignTransfers([small], [tr('s1', 0.9)]); // > 1.5x of 0.4, but under $1
    expect(below.assignments).toHaveLength(0);
    expect(below.logged).toHaveLength(1);
    const above = assignTransfers([small], [tr('s2', 1.2)]);
    expect(above.assignments[0]).toMatchObject({ action: 'review' });
  });

  it('one alert per invoice; later normal payment is still allowed', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 900, 10);
    let txs = [usdcTx('sig-big-1', 40, 600)];
    helius(() => txs);
    await reconcileInvoices({ actOnHours: 24 });
    txs = [usdcTx('sig-big-1', 40, 600), usdcTx('sig-big-2', 41, 400, { from: OTHER })];
    const second = await reconcileInvoices({ actOnHours: 24 });
    expect(second.summary.needs_review).toBe(0);
    expect(second.summary.logged_only).toBeGreaterThanOrEqual(1);
    expect(telegram.filter((m) => m.includes('needs review'))).toHaveLength(1);

    txs = [...txs, usdcTx('sig-ok', 10.000117, 100, { from: OTHER })];
    const third = await reconcileInvoices({ actOnHours: 24 });
    expect(third.summary.confirmed).toBe(1);
    expect(creditOf('key-1')).toBe(10);
  });
});

describe('overpay alert threshold and underpay statistics', () => {
  async function overpay(usd: number, pay: number, sent: number) {
    seedKey();
    seedInvoice('inv-1', pay, 'pending', 600, usd);
    helius(() => [usdcTx('sig-o', sent, 300)]);
    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    return { summary, text: telegram.join('\n'), row: rows('risk_api_payments')[0] };
  }

  it('$10 invoice +1.5%: ledger only, no alert', async () => {
    const r = await overpay(10, 10.000117, 10.15);
    expect(r.summary.confirmed).toBe(1);
    expect(Number(r.row.overpaid_amount)).toBeGreaterThan(0.1);
    expect(r.text).not.toContain('Overpaid');
  });

  it('$10 invoice +$0.9 (9% but under $1): ledger only, no alert', async () => {
    const r = await overpay(10, 10.000117, 10.9);
    expect(Number(r.row.overpaid_amount)).toBeGreaterThan(0.8);
    expect(r.text).not.toContain('Overpaid');
  });

  it('$100 invoice +1.5% ($1.5): below max(2%, $1) = $2, no alert', async () => {
    const r = await overpay(100, 100.000117, 101.5);
    expect(r.text).not.toContain('Overpaid');
  });

  it('$100 invoice +$3: alert', async () => {
    const r = await overpay(100, 100.000117, 103);
    expect(r.text).toContain('Overpaid');
  });

  it('systematic underpayments are counted in the summary', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    seedInvoice('inv-2', 10.000999, 'pending', 500, 10);
    helius(() => [usdcTx('sig-u1', 9.55, 300), usdcTx('sig-u2', 10.000999, 250, { from: OTHER })]);
    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    expect(summary.confirmed).toBe(2);
    expect(summary.underpaid_credited).toBe(1);
    expect(summary.underpaid_usd).toBeCloseTo(0.450117, 4);
  });
});

describe('rate fixed at creation (SOL / MRDT)', () => {
  it('a SOL invoice is judged only in SOL: a later price move changes nothing', () => {
    const sol: OpenInvoice = { id: 'S', currency: 'SOL', pay_amount: 0.425917, usd_amount: 45, created_at: iso(600), status: 'pending' };
    const t = { signature: 's', amount: 0.425917, currency: 'SOL' as const, timestamp: NOW_S - 100, sender: SENDER };
    // classification takes no price input at all: same SOL amount -> same result
    expect(assignTransfers([sol], [t]).assignments[0]).toMatchObject({ amountClass: 'exact', received: 0.425917 });
  });
});

describe('confirm_payment only accepts pending rows', () => {
  for (const status of ['expired', 'partial', 'needs_review']) {
    it(`a ${status} invoice is set back to pending before confirm_payment`, async () => {
      seedKey();
      seedInvoice('inv-1', 5.004321, status, 3600);
      if (status !== 'expired') {
        rows('risk_api_payment_receipts').push({ payment_id: 'inv-1', tx_signature: 'sig-old', payer: SENDER, currency: 'USDC', amount: 3, kind: status === 'partial' ? 'partial' : 'review' });
      }
      const amount = status === 'partial' ? 2.004321 : 5.004321;
      helius(() => [usdcTx('sig-pay', amount, 600)]);
      const { summary } = await reconcileInvoices({ actOnHours: 72 });
      expect(summary.confirmed).toBe(1); // the fake RPC, like production, refuses non-pending rows
      expect(rows('risk_api_payments')[0].status).toBe('confirmed');
      expect(creditOf('key-1')).toBe(5);
    });
  }
});

describe('reconcile endpoint auth: RECONCILE_SECRET or CRON_SECRET', () => {
  const req = (token?: string) =>
    new NextRequest('https://www.tnt-audit.com/api/v1/admin/reconcile-payments?window_hours=24', {
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    });

  it('accepts either secret, rejects anything else', async () => {
    process.env.RECONCILE_SECRET = 'reconcile-test';
    process.env.CRON_SECRET = 'cron-test';
    helius(() => []);
    const { GET } = await import('@/app/api/v1/admin/reconcile-payments/route');
    expect((await GET(req('reconcile-test'))).status).toBe(200);
    expect((await GET(req('cron-test'))).status).toBe(200);
    expect((await GET(req('wrong'))).status).toBe(401);
    expect((await GET(req())).status).toBe(401);
  });

  it('empty or unset secrets never match; both unset -> 401', async () => {
    process.env.RECONCILE_SECRET = '';
    delete process.env.CRON_SECRET;
    helius(() => []);
    const { GET } = await import('@/app/api/v1/admin/reconcile-payments/route');
    expect((await GET(req(''))).status).toBe(401);
    expect((await GET(req('anything'))).status).toBe(401);
    process.env.CRON_SECRET = 'cron-test';
    expect((await GET(req('cron-test'))).status).toBe(200);
    expect((await GET(req(''))).status).toBe(401);
    delete process.env.RECONCILE_SECRET;
    delete process.env.CRON_SECRET;
  });
});
