import { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { generateApiKey } from '@/lib/api-key';
import { findMatchingPayment } from '@/lib/billing-verify';
import { creditOf, redisData, rows, setFetchHandler, setRedisDown, usageOf } from './fakes/state';

const DAY = '2026-10-30';
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MINT_B = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WALLET = 'Ev6oXBXo6qyoaT5wypJ2Umxch91F7cFvE1SarYLaUn8Z';
const IP = '203.0.113.10';

function seedKey(balance: number, usage = 0): { id: string; raw: string } {
  const generated = generateApiKey();
  const id = `key-${rows('api_keys').length + 1}`;
  rows('api_keys').push({
    id,
    key_hash: generated.keyHash,
    key_prefix: generated.keyPrefix,
    owner_label: 'user@example.com',
    tier: 'free',
    is_active: true,
    created_at: '2026-10-30T00:00:00.000Z',
    last_used_at: null,
    request_count: 0,
    credit_balance_usd: balance,
    subscription_expires_at: null,
    subscription_cycle_calls_used: 0,
    referred_by: null,
  });
  if (usage > 0) {
    rows('api_key_usage_daily').push({
      key_id: id,
      usage_date: new Date().toISOString().slice(0, 10),
      request_count: usage,
    });
  }
  return { id, raw: generated.rawKey };
}

function seedSubscription(balance: number, used: number): { id: string; raw: string } {
  const key = seedKey(balance, 0);
  const row = rows('api_keys').find((item) => item.id === key.id);
  row!.tier = 'subscription';
  row!.subscription_expires_at = '2026-12-01T00:00:00.000Z';
  row!.subscription_cycle_calls_used = used;
  return key;
}

function cycleOf(keyId: string): number {
  const row = rows('api_keys').find((item) => item.id === keyId);
  return Number(row?.subscription_cycle_calls_used ?? 0);
}

function riskUrl(mint?: string): string {
  const url = new URL('https://www.tnt-audit.com/api/v1/token-risk');
  if (mint !== undefined) url.searchParams.set('mint', mint);
  return url.toString();
}

function riskRequest(mint: string | undefined, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(mint === undefined ? 'https://www.tnt-audit.com/api/v1/token-risk' : riskUrl(mint), {
    headers: { 'x-forwarded-for': IP, ...headers },
  });
}

async function riskGet(mint: string | undefined, headers: Record<string, string> = {}) {
  const { GET } = await import('@/app/api/v1/token-risk/route');
  return GET(riskRequest(mint, headers));
}

async function mcpCall(rawKey?: string) {
  const { POST } = await import('@/app/api/mcp/route');
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'x-forwarded-for': IP,
    'user-agent': 'vitest-guest',
  };
  if (rawKey) headers.authorization = `Bearer ${rawKey}`;
  return POST(
    new NextRequest('https://www.tnt-audit.com/api/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'check_token_risk', arguments: { mint: MINT } },
      }),
    }),
  );
}

async function batchPost(rawKey: string, mints: string[]) {
  const { POST } = await import('@/app/api/v1/token-risk/batch/route');
  return POST(
    new NextRequest('https://www.tnt-audit.com/api/v1/token-risk/batch', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${rawKey}`,
        'content-type': 'application/json',
        'x-forwarded-for': IP,
      },
      body: JSON.stringify({ mints }),
    }),
  );
}

function paymentHeader(transaction: string): string {
  return Buffer.from(
    JSON.stringify({
      x402Version: 2,
      payload: { transaction },
      resource: { url: 'https://www.tnt-audit.com/api/v1/token-risk/x402' },
    }),
  ).toString('base64');
}

async function x402Get(mint?: string, transaction?: string, extraHeaders: Record<string, string> = {}) {
  const { GET } = await import('@/app/api/v1/token-risk/x402/route');
  const headers: Record<string, string> = { ...extraHeaders };
  if (transaction) headers['x-payment'] = paymentHeader(transaction);
  const url = mint
    ? `https://www.tnt-audit.com/api/v1/token-risk/x402?mint=${encodeURIComponent(mint)}`
    : 'https://www.tnt-audit.com/api/v1/token-risk/x402';
  return GET(new NextRequest(url, { headers }));
}

function secondsUntilUtcMidnight(): number {
  const now = Date.now();
  const next = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`) + 24 * 60 * 60 * 1000;
  return Math.max(1, Math.ceil((next - now) / 1000));
}

function demoCount(): number {
  const key = `demo-limit:${IP}:${new Date().toISOString().slice(0, 10)}`;
  return Number(redisData.get(key) ?? 0);
}

function identityCounts(): number[] {
  return [...redisData.entries()]
    .filter(([key]) => /^mcp-anon:[0-9a-f]{16}:\d{4}-\d{2}-\d{2}$/.test(key))
    .map(([, value]) => Number(value));
}

let settles = 0;
let heliusBody: unknown[] = [];

beforeEach(() => {
  settles = 0;
  heliusBody = [];
  setFetchHandler(async (url) => {
    if (url.includes('helius.xyz')) {
      return new Response(JSON.stringify(heliusBody), { status: 200 });
    }
    if (url.includes('/verify')) {
      return new Response(JSON.stringify({ isValid: true }), { status: 200 });
    }
    if (url.includes('/settle')) {
      settles += 1;
      return new Response(JSON.stringify({ success: true, transaction: 'settled-tx' }), { status: 200 });
    }
    if (url.includes('resend.com') || url.includes('dexscreener') || url.includes('rugcheck') || url.includes('facilitator')) {
      return new Response('{}', { status: 200 });
    }
    throw new Error(`unexpected outbound request: ${url}`);
  });
});

it('email key: 15th check is free, 16th charges $0.02, $0.01 is refused unchanged', async () => {
  const key = seedKey(1);
  for (let n = 1; n <= 15; n += 1) {
    const response = await riskGet(MINT, { authorization: `Bearer ${key.raw}` });
    expect(response.status, `call ${n}`).toBe(200);
  }
  expect(creditOf(key.id)).toBe(1);
  expect(usageOf(key.id, DAY)).toBe(15);

  const paid = await riskGet(MINT, { authorization: `Bearer ${key.raw}` });
  expect(paid.status).toBe(200);
  expect(creditOf(key.id)).toBeCloseTo(0.98, 6);
  expect(usageOf(key.id, DAY)).toBe(15);

  rows('api_keys').find((row) => row.id === key.id)!.credit_balance_usd = 0.01;
  const before = creditOf(key.id);
  const refused = await riskGet(MINT, { authorization: `Bearer ${key.raw}` });
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect(creditOf(key.id)).toBe(before);
  expect(usageOf(key.id, DAY)).toBe(15);
});

// Known gap, not a harness mistake: a key's first call of the day is still
// free when the shared pool is already full (isFirstCallToday). Money is
// not charged and the free counter grows. The assertions below are the
// required behaviour; they fail on current main.
it.fails('paid key is not refused when the shared free pool is empty, and the free counter does not grow', async () => {
  redisData.set(`free-tier-pool:${DAY}`, 100);
  const key = seedKey(1, 0);
  const response = await riskGet(MINT, { authorization: `Bearer ${key.raw}` });
  expect(response.status).toBe(200);
  expect(creditOf(key.id)).toBeCloseTo(0.98, 6);
  expect(usageOf(key.id, DAY)).toBe(0);
});

it('two parallel calls on the last free slot produce only one free call', async () => {
  const key = seedKey(0, 14);
  const [first, second] = await Promise.all([
    riskGet(MINT, { authorization: `Bearer ${key.raw}` }),
    riskGet(MINT, { authorization: `Bearer ${key.raw}` }),
  ]);
  const statuses = [first.status, second.status].sort();
  expect(statuses.filter((status) => status === 200)).toHaveLength(1);
  expect(usageOf(key.id, DAY)).toBe(15);
  expect(creditOf(key.id)).toBe(0);
});

it('two parallel paid calls with $0.02 leave the balance at exactly 0', async () => {
  const key = seedKey(0.02, 15);
  const [first, second] = await Promise.all([
    riskGet(MINT, { authorization: `Bearer ${key.raw}` }),
    riskGet(MINT, { authorization: `Bearer ${key.raw}` }),
  ]);
  const ok = [first, second].filter((response) => response.status === 200);
  expect(ok).toHaveLength(1);
  expect(creditOf(key.id)).toBe(0);
  expect(creditOf(key.id)).toBeGreaterThanOrEqual(0);
});

// Known gap: the 6th guest call correctly returns 429 and Retry-After,
// but checkDemoLimit increments first and does not roll the slot back,
// so the Redis counter becomes 6. The last assertion is the required
// behaviour and fails on current main.
it.fails('REST guest: 5 checks pass, the 6th is 429 with Retry-After, counter stays at most 5', async () => {
  for (let n = 1; n <= 5; n += 1) {
    const response = await riskGet(MINT);
    expect(response.status, `guest ${n}`).toBe(200);
  }
  expect(demoCount()).toBe(5);
  const blocked = await riskGet(MINT);
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get('retry-after')).toBe(String(secondsUntilUtcMidnight()));
  expect(demoCount()).toBeLessThanOrEqual(5);
});

it('MCP guest keeps the same limit of 5, but answers HTTP 200 with a tool error', async () => {
  const { POST } = await import('@/app/api/mcp/route');
  async function call() {
    return POST(
      new NextRequest('https://www.tnt-audit.com/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-forwarded-for': IP,
          'user-agent': 'vitest-guest',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'check_token_risk', arguments: { mint: MINT } },
        }),
      }),
    );
  }

  for (let n = 1; n <= 5; n += 1) {
    const response = await call();
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).not.toContain('anon_limit_reached');
  }
  const blocked = await call();
  const text = await blocked.text();
  expect(blocked.status).toBe(200);
  expect(blocked.status).not.toBe(429);
  expect(text).toContain('anon_limit_reached');
  for (const count of identityCounts()) expect(count).toBeLessThanOrEqual(5);
});

it('a bad key is 401 and does not touch the guest counter; a blank Bearer is a guest', async () => {
  const unknown = generateApiKey().rawKey;
  const bad = await riskGet(MINT, { authorization: `Bearer ${unknown}` });
  expect(bad.status).toBe(401);
  expect(demoCount()).toBe(0);

  const guest = await riskGet(MINT, { authorization: 'Bearer ' });
  expect(guest.status).toBe(200);
  expect(demoCount()).toBe(1);
});

it('a tnt_demo_ key is rejected as an invalid key even if DEMO_PUBLIC_KEY is set', async () => {
  const previous = process.env.DEMO_PUBLIC_KEY;
  const demoStyleKey = 'tnt_demo_placeholder_not_a_real_secret';
  process.env.DEMO_PUBLIC_KEY = demoStyleKey;
  try {
    const response = await riskGet(MINT, { authorization: `Bearer ${demoStyleKey}` });
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body.error).toBe('API key not found or invalid');
    expect(body.demo).toBeUndefined();
    expect(body._demo).toBeUndefined();
    expect(demoCount()).toBe(0);
  } finally {
    if (previous === undefined) delete process.env.DEMO_PUBLIC_KEY;
    else process.env.DEMO_PUBLIC_KEY = previous;
  }
});

it('a key with a missing or invalid mint gets 400 and spends nothing', async () => {
  const key = seedKey(1, 3);
  const missing = await riskGet(undefined, { authorization: `Bearer ${key.raw}` });
  expect(missing.status).toBe(400);
  const invalid = await riskGet('not-a-mint', { authorization: `Bearer ${key.raw}` });
  expect(invalid.status).toBe(400);
  expect(usageOf(key.id, DAY)).toBe(3);
  expect(creditOf(key.id)).toBe(1);
});

it('batch charges only valid mints, and charges nothing when every mint is invalid', async () => {
  const key = seedKey(1, 0);
  const mixed = await batchPost(key.raw, [MINT, 'not-a-mint', MINT_B]);
  expect(mixed.status).toBe(200);
  const mixedBody = await mixed.json();
  expect(mixedBody.charged_calls).toBe(2);
  expect(usageOf(key.id, DAY)).toBe(2);
  expect(creditOf(key.id)).toBe(1);

  const empty = seedKey(1, 0);
  const allBad = await batchPost(empty.raw, ['not-a-mint', 'also-bad']);
  expect(allBad.status).toBe(400);
  expect(usageOf(empty.id, DAY)).toBe(0);
  expect(creditOf(empty.id)).toBe(1);
});

it('after UTC midnight the same key is free again and the Redis day key changes', async () => {
  vi.setSystemTime(new Date('2026-10-30T23:30:00.000Z'));
  const key = seedKey(0, 0);
  for (let n = 1; n <= 15; n += 1) {
    const response = await riskGet(MINT, { authorization: `Bearer ${key.raw}` });
    expect(response.status, `evening ${n}`).toBe(200);
  }
  expect(usageOf(key.id, '2026-10-30')).toBe(15);
  expect(redisData.has('free-tier-pool:2026-10-30')).toBe(true);

  vi.setSystemTime(new Date('2026-10-31T00:30:00.000Z'));
  const again = await riskGet(MINT, { authorization: `Bearer ${key.raw}` });
  expect(again.status).toBe(200);
  expect(usageOf(key.id, '2026-10-31')).toBe(1);
  expect(usageOf(key.id, '2026-10-30')).toBe(15);
  expect(creditOf(key.id)).toBe(0);
  expect(redisData.has('free-tier-pool:2026-10-31')).toBe(true);
});

it('x402 binds a receipt to one mint, does not settle a repeat, and still pays when Redis is down', async () => {
  const first = await x402Get(MINT, 'tx-same');
  expect(first.status).toBe(200);
  expect(settles).toBe(1);

  const otherMint = await x402Get(MINT_B, 'tx-same');
  expect(otherMint.status).toBe(409);
  expect(settles).toBe(1);

  const repeat = await x402Get(MINT, 'tx-same');
  expect(repeat.status).toBe(200);
  expect(settles).toBe(1);

  setRedisDown(true);
  settles = 0;
  const withoutRedis = await x402Get(MINT, 'tx-other');
  expect(withoutRedis.status).toBe(200);
  expect(settles).toBe(1);
});

it('x402: no mint and no payment is the same 402 challenge as a minted unpaid call', async () => {
  const probe = await x402Get();
  const withMint = await x402Get(MINT);
  expect(probe.status).toBe(402);
  expect(withMint.status).toBe(402);

  const probeBody = await probe.json();
  const withMintBody = await withMint.json();
  expect(probeBody).toEqual(withMintBody);
  expect(probeBody).toMatchObject({
    x402Version: 2,
    error: 'Payment required',
    resource: {
      url: 'https://www.tnt-audit.com/api/v1/token-risk/x402',
      mimeType: 'application/json',
    },
    accepts: [expect.objectContaining({ scheme: 'exact', amount: '20000' })],
  });

  const encoded = probe.headers.get('payment-required');
  expect(encoded).toBeTruthy();
  expect(encoded).toBe(withMint.headers.get('payment-required'));
  expect(JSON.parse(Buffer.from(encoded!, 'base64').toString('utf8'))).toEqual(probeBody);
  expect(settles).toBe(0);
});

it('x402: a payment or API key with no mint is 400 and is not settled', async () => {
  const paid = await x402Get(undefined, 'tx-no-mint');
  expect(paid.status).toBe(400);
  expect(await paid.json()).toEqual({ error: 'Missing required parameter: mint (or ca)' });
  expect(paid.headers.get('payment-required')).toBeNull();
  expect(settles).toBe(0);

  const signed = await x402Get(undefined, undefined, {
    'payment-signature': paymentHeader('tx-sig-no-mint'),
  });
  expect(signed.status).toBe(400);
  expect(await signed.json()).toEqual({ error: 'Missing required parameter: mint (or ca)' });
  expect(settles).toBe(0);

  const key = seedKey(1, 3);
  const keyed = await x402Get(undefined, undefined, { authorization: `Bearer ${key.raw}` });
  expect(keyed.status).toBe(400);
  expect(await keyed.json()).toEqual({ error: 'Missing required parameter: mint (or ca)' });
  expect(settles).toBe(0);
  expect(usageOf(key.id, DAY)).toBe(3);
  expect(creditOf(key.id)).toBe(1);

  const keyedWithMint = await x402Get(MINT, undefined, { authorization: `Bearer ${key.raw}` });
  expect(keyedWithMint.status).toBe(402);
  expect(settles).toBe(0);
  expect(usageOf(key.id, DAY)).toBe(3);
  expect(creditOf(key.id)).toBe(1);

  const retried = await x402Get(MINT, 'tx-no-mint');
  expect(retried.status).toBe(200);
  expect(settles).toBe(1);
});

it('x402: an invalid payment with no mint is a 402 and is not settled', async () => {
  setFetchHandler(async (url) => {
    if (url.includes('/verify')) {
      return new Response(JSON.stringify({ isValid: false, invalidReason: 'wrong amount' }), { status: 200 });
    }
    if (url.includes('/settle')) {
      settles += 1;
      return new Response(JSON.stringify({ success: true, transaction: 'settled-tx' }), { status: 200 });
    }
    throw new Error(`unexpected outbound request: ${url}`);
  });

  const response = await x402Get(undefined, 'tx-invalid');
  expect(response.status).toBe(402);
  const body = await response.json();
  expect(body.x402Version).toBe(2);
  expect(body.error).toBe('wrong amount');
  expect(response.headers.get('payment-required')).toBeTruthy();
  expect(settles).toBe(0);
});

it('USDC must match to the millionth; a neighbor $0.000001 away does not', async () => {
  const expected = 1.000001;
  heliusBody = [
    transfer('sig-exact', expected),
    transfer('sig-neighbor', expected + 0.000001),
  ];
  const match = await findMatchingPayment(expected, 'USDC', Date.now() - 60_000);
  expect(match.found).toBe(true);
  expect(match.signature).toBe('sig-exact');

  heliusBody = [transfer('sig-neighbor-only', expected + 0.000001)];
  const neighbor = await findMatchingPayment(expected, 'USDC', Date.now() - 60_000);
  expect(neighbor.found).toBe(false);
});

it('subscription is free inside 5000 calls and then charges $0.015', async () => {
  const inside = seedSubscription(1, 0);
  const freeCall = await riskGet(MINT, { authorization: `Bearer ${inside.raw}` });
  expect(freeCall.status).toBe(200);
  expect(cycleOf(inside.id)).toBe(1);
  expect(creditOf(inside.id)).toBe(1);

  const over = seedSubscription(1, 5000);
  const paidCall = await riskGet(MINT, { authorization: `Bearer ${over.raw}` });
  expect(paidCall.status).toBe(200);
  expect(cycleOf(over.id)).toBe(5001);
  expect(creditOf(over.id)).toBeCloseTo(0.985, 6);
});

it('an MCP call with a key charges the same way as REST', async () => {
  const key = seedKey(1, 14);
  const freeCall = await mcpCall(key.raw);
  const freeText = await freeCall.text();
  expect(freeCall.status, freeText).toBe(200);
  expect(freeText).not.toContain('free_daily_limit_reached');
  expect(usageOf(key.id, DAY)).toBe(15);
  expect(creditOf(key.id)).toBe(1);

  const paidCall = await mcpCall(key.raw);
  const paidText = await paidCall.text();
  expect(paidCall.status, paidText).toBe(200);
  expect(paidText).not.toContain('free_daily_limit_reached');
  expect(usageOf(key.id, DAY)).toBe(15);
  expect(creditOf(key.id)).toBeCloseTo(0.98, 6);
});

it('Redis down does not hand out a free check to a key or a guest', async () => {
  const key = seedKey(0, 1);
  setRedisDown(true);
  const keyed = await riskGet(MINT, { authorization: `Bearer ${key.raw}` });
  expect(keyed.status).toBe(503);
  expect(usageOf(key.id, DAY)).toBe(1);
  expect(creditOf(key.id)).toBe(0);

  const guest = await riskGet(MINT);
  expect(guest.status).toBe(429);
  expect(demoCount()).toBe(0);
});

function transfer(signature: string, amount: number) {
  return {
    signature,
    timestamp: Math.floor(Date.now() / 1000),
    transactionError: null,
    tokenTransfers: [
      {
        mint: USDC,
        toUserAccount: WALLET,
        tokenAmount: amount,
      },
    ],
  };
}
