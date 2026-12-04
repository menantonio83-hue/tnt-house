import { it, expect, describe } from 'vitest';
import { NextRequest } from 'next/server';
import { assignTransfers, classifyAmount, type IncomingTransfer, type OpenInvoice } from '@/lib/billing-match';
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

function seedInvoice(id: string, payAmount: number, status: string, secondsAgo: number, usd = 5) {
  rows('risk_api_payments').push({
    id,
    key_id: 'key-1',
    kind: 'topup',
    currency: 'USDC',
    usd_amount: usd,
    pay_amount: payAmount,
    status,
    tx_signature: null,
    created_at: iso(secondsAgo),
    confirmed_at: null,
  });
}

function usdcTx(signature: string, amount: number, secondsAgo: number, opts: { to?: string; feePayer?: string } = {}) {
  return {
    signature,
    timestamp: NOW_S - secondsAgo,
    transactionError: null,
    feePayer: opts.feePayer ?? SENDER,
    tokenTransfers: [
      { mint: USDC_MINT, toUserAccount: opts.to ?? BILLING_WALLET, fromUserAccount: SENDER, tokenAmount: amount },
    ],
    nativeTransfers: [],
  };
}

function helius(pages: (url: URL) => unknown | Response) {
  const calls: URL[] = [];
  setFetchHandler(async (raw) => {
    const url = new URL(raw);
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
    expect(classifyAmount(4.0, 5.003117, 'USDC')).toBe('partial');
    expect(classifyAmount(2.0, 5.003117, 'USDC')).toBe('none');
    expect(classifyAmount(8.0, 5.003117, 'USDC')).toBe('none'); // > 1.5x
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

    const both = assignTransfers(invoices, [t('s1', 5.007), t('s2', 4.98)]);
    expect(both.find((a) => a.invoiceId === 'B')?.signature).toBe('s1');
    expect(both.find((a) => a.invoiceId === 'A')?.signature).toBe('s2');

    const one = assignTransfers(invoices, [t('s1', 5.007)]);
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({ invoiceId: 'B', signature: 's1', amountClass: 'exact' });
  });

  it('a transfer older than the invoice never pays it', () => {
    const inv: OpenInvoice = { id: 'A', currency: 'USDC', pay_amount: 5.003, created_at: iso(60) };
    const old: IncomingTransfer = { signature: 's', amount: 5.003, currency: 'USDC', timestamp: NOW_S - 3600, sender: null };
    expect(assignTransfers([inv], [old])).toHaveLength(0);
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

describe('partial payments', () => {
  it('a large underpay is stored as partial and nothing is credited', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    helius(() => [usdcTx('sig-part', 8.5, 300)]);
    const result = await verifyPaymentForKeyId('key-1', 'inv-1');
    expect(result.body.partial).toBe(true);
    const row = rows('risk_api_payments')[0];
    expect(row.status).toBe('partial');
    expect(row.received_amount).toBe(8.5);
    expect(creditOf('key-1')).toBe(0);
  });

  it('without the migration the partial is not stored, but nothing breaks or is credited', async () => {
    seedKey();
    seedInvoice('inv-1', 10.000117, 'pending', 600, 10);
    helius(() => [usdcTx('sig-part', 8.5, 300)]);
    failNext('risk_api_payments', 'update', { message: 'violates check constraint "risk_api_payments_status_check"', code: '23514' });
    const { outcomes } = await reconcileInvoices({ actOnHours: 24 });
    expect(outcomes.get('inv-1')).toMatchObject({ status: 'partial', recorded: false });
    expect(rows('risk_api_payments')[0].status).toBe('pending');
    expect(creditOf('key-1')).toBe(0);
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
