-- Version 1.0 — migrations/2026-12-04-payment-reconcile.sql
--
-- NOT APPLIED. Run in the Supabase SQL editor of project
-- pjtvjslcffuulsqxerpx only after a backup and the owner's OK.
-- Every statement is safe to run more than once.
--
-- The code on branch fix/payment-reconcile works without this file:
--   - late payments and tolerant matching need nothing new;
--   - 'partial' payments are reported to the owner in Telegram but not
--     stored until (1) is applied;
--   - x402 payments are not stored until (2) is applied (warning in logs).

-- (1) risk_api_payments: allow status 'partial' and store the amount
--     actually received.
alter table public.risk_api_payments
  add column if not exists received_amount numeric;

do $$
declare
  c record;
begin
  -- Drop only the plain "status in (...)" CHECK (whatever its name),
  -- never a combined rule such as "confirmed needs tx_signature".
  -- Run first to see what exists:
  --   select conname, pg_get_constraintdef(oid) from pg_constraint
  --   where conrelid = 'public.risk_api_payments'::regclass and contype = 'c';
  for c in
    select con.conname
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
    where nsp.nspname = 'public'
      and rel.relname = 'risk_api_payments'
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%status%'
      and pg_get_constraintdef(con.oid) ilike '%pending%'
      and pg_get_constraintdef(con.oid) ilike '%expired%'
      and pg_get_constraintdef(con.oid) not ilike '%tx_signature%'
      and pg_get_constraintdef(con.oid) not ilike '%partial%'
  loop
    execute format('alter table public.risk_api_payments drop constraint %I', c.conname);
  end loop;
end $$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.risk_api_payments'::regclass
      and conname = 'risk_api_payments_status_check'
  ) then
    alter table public.risk_api_payments
      add constraint risk_api_payments_status_check
      check (status in ('pending', 'confirmed', 'expired', 'partial'));
  end if;
end $$;

-- Speeds up the reconciler's "open invoices of the last 72 h" query.
create index if not exists risk_api_payments_status_created_idx
  on public.risk_api_payments (status, created_at);

-- (2) Durable log of settled x402 pay-per-call payments.
create table if not exists public.x402_payments (
  id            uuid        primary key default gen_random_uuid(),
  tx_signature  text        not null,
  payer         text,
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
