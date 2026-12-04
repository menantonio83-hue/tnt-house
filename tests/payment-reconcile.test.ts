import { it, expect, describe } from 'vitest';
import { NextRequest } from 'next/server';
import { assignTransfers, classifyAmount, underpayFraction, type IncomingTransfer, type OpenInvoice } from '@/lib/billing-match';
import { reconcileInvoices } from '@/lib/billing-reconcile';
import { verifyPaymentForKeyId } from '@/lib/billing-actions';
import { BILLING_WALLET, USDC_MINT } from '@/lib/payment-config';
import { creditOf, failNext, rows, setFetchHandler } from './fakes/state';

const NOW_S = Math.floor(Date.parse('2026-10-30T12:00:00.000Z') / 1000);
const SENDER = 'SenderWa11et1111111111111111111111111111111';

function iso(secondsAgo: number): string {
  return new Date((NOW_S - secondsAgo) * 1000).toISOString();
}

function seedKey(id = 'key-1') {
  rows('api_keys').push({ id, tier: 'free', credit_balance_usd: 0, revoked: false });
}

function seedInvoice(id: string, payAmount: number, status: string, secondsAgo: number, usd = 5, currency = 'USDC') {
  rows('risk_api_payments').push({
    id,
    key_id: 'key-1',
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
  opts: { to?: string; feePayer?: string; from?: string } = {},
) {
  return {
    signature,
    timestamp: NOW_S - secondsAgo,
    transactionError: null,
    feePayer: opts.feePayer ?? opts.from ?? SENDER,
    tokenTransfers: [
      { mint: USDC_MINT, toUserAccount: opts.to ?? BILLING_WALLET, fromUserAccount: opts.from ?? SENDER, tokenAmount: amount },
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

  it('a fee-shortened transfer that fits two invoices equally is ambiguous: alert, no credit', async () => {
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

  it('under 50% (but not dust) -> needs_review', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    helius(() => [usdcTx('sig-low', 3, 300)]);
    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    expect(summary.needs_review).toBe(1);
  });

  it('dust and transfers outside every invoice window are ignored, not flagged', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    helius(() => [usdcTx('sig-dust', 0.01, 300), usdcTx('sig-before', 40, 3600)]);
    const { summary } = await reconcileInvoices({ actOnHours: 24 });
    expect(summary.needs_review).toBe(0);
    expect(summary.ignored_transfers).toBe(1); // the pre-invoice transfer is not even scanned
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
