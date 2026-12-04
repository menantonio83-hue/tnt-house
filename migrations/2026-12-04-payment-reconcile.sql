-- Version 3.1 — migrations/2026-12-04-payment-reconcile.sql
--
-- NOT APPLIED. Run in the Supabase SQL editor of project
-- pjtvjslcffuulsqxerpx only after a backup and the owner's OK.
-- Every statement is safe to run more than once.
--
-- The code on branch fix/payment-reconcile works without this file:
--   - late payments, tolerant amounts and overpay credit need nothing new
--     (overpay amounts are only alerted, not stored);
--   - partial and needs_review transfers are alerted in Telegram (once per
--     transfer) but not stored, and nothing is credited;
--   - x402 payments are not stored (warning in logs);
--   - without risk_api_payments.reference, invoices get no Solana Pay
--     reference: matching falls back to exact salted amount / range, and
--     the invoice response has reference = null (solana_pay_url is still
--     given, just without &reference=);
--   - without risk_api_payment_receipts.key_id the shared-payer guard has
--     no data (every payer then counts as not shared).
--   Apply this file BEFORE deploying the code for the reference to work.

-- (1) risk_api_payments: new statuses 'partial' and 'needs_review', plus
--     the amount really received and any overpay.
alter table public.risk_api_payments
  add column if not exists received_amount numeric,   -- in the invoice currency
  add column if not exists overpaid_amount numeric,   -- in the invoice currency
  add column if not exists overpaid_usd    numeric;   -- same, in USD

-- Solana Pay reference: a random public key per invoice, shown in the
-- transfer URL / QR; the reconciler matches a payment by finding it among
-- the transaction's account keys. Old invoices keep null.
alter table public.risk_api_payments
  add column if not exists reference text;
create unique index if not exists risk_api_payments_reference_uidx
  on public.risk_api_payments (reference) where reference is not null;

-- Look first at what exists:
--   select conname, pg_get_constraintdef(oid) from pg_constraint
--   where conrelid = 'public.risk_api_payments'::regclass and contype = 'c';
do $$
declare
  c record;
begin
  -- Drop only the plain "status in (...)" CHECK (whatever its name),
  -- never a combined rule such as "confirmed needs tx_signature".
  for c in
    select con.conname
    from pg_constraint con
    where con.conrelid = 'public.risk_api_payments'::regclass
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%status%'
      and pg_get_constraintdef(con.oid) ilike '%pending%'
      and pg_get_constraintdef(con.oid) ilike '%expired%'
      and pg_get_constraintdef(con.oid) not ilike '%tx_signature%'
  loop
    execute format('alter table public.risk_api_payments drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.risk_api_payments
  drop constraint if exists risk_api_payments_status_check;
-- Production (checked 2026-12-04) has NO status check today. The new one is
-- added NOT VALID: it guards new writes only and cannot fail on old rows.
-- Optional later, after checking the data:  alter table
--   public.risk_api_payments validate constraint risk_api_payments_status_check;
alter table public.risk_api_payments
  add constraint risk_api_payments_status_check
  check (status in ('pending', 'confirmed', 'expired', 'partial', 'needs_review')) not valid;

-- One on-chain transfer can confirm only one invoice. Production has no
-- such index yet (all existing tx_signature values are null).
create unique index if not exists risk_api_payments_tx_signature_uniq
  on public.risk_api_payments (tx_signature) where tx_signature is not null;

-- Speeds up the reconciler's "open invoices of the last 72 h" query.
create index if not exists risk_api_payments_status_created_idx
  on public.risk_api_payments (status, created_at);

-- (2) One row per on-chain transfer linked to an invoice, so partial and
--     needs_review payments never get lost, and a later transfer from the
--     same payer can be added up.
create table if not exists public.risk_api_payment_receipts (
  id           uuid        primary key default gen_random_uuid(),
  payment_id   uuid        not null references public.risk_api_payments (id),
  tx_signature text        not null,
  payer        text,
  currency     text        not null,
  amount       numeric     not null,
  kind         text        not null check (kind in ('partial', 'review', 'payment')),
  created_at   timestamptz not null default now()
);

create unique index if not exists risk_api_payment_receipts_sig_uniq
  on public.risk_api_payment_receipts (tx_signature);
create index if not exists risk_api_payment_receipts_payment_idx
  on public.risk_api_payment_receipts (payment_id);

-- Which key the receipt belongs to (a payer wallet used for several keys is
-- "shared" and cannot bind a top-up by itself).
alter table public.risk_api_payment_receipts
  add column if not exists key_id uuid;
create index if not exists risk_api_payment_receipts_payer_idx
  on public.risk_api_payment_receipts (payer);

alter table public.risk_api_payment_receipts enable row level security;
revoke all on public.risk_api_payment_receipts from anon, authenticated;

-- (3) Durable log of settled x402 pay-per-call payments.
create table if not exists public.x402_payments (
  id            uuid        primary key default gen_random_uuid(),
  tx_signature  text        not null,
  payer         text,                       -- may be missing: not every facilitator returns it
  amount_atomic text        not null,
  asset         text        not null,
  network       text        not null,
  pay_to        text        not null,
  resource      text        not null,
  token_mint    text,
  created_at    timestamptz not null default now()
);

create unique index if not exists x402_payments_tx_signature_uniq
  on public.x402_payments (tx_signature);
create index if not exists x402_payments_created_idx
  on public.x402_payments (created_at);

-- Same lockdown as risk_api_payments / site_orders: RLS on, no policies,
-- no grants to anon/authenticated. Only the service role can read/write.
alter table public.x402_payments enable row level security;
revoke all on public.x402_payments from anon, authenticated;
