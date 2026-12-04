-- Version 1.0 — migrations/2026-12-04-payment-reconcile-cron.sql
--
-- NOT APPLIED. Schedules the payment reconciler inside Supabase with
-- pg_cron + pg_net. It calls the protected endpoint
--   https://www.tnt-audit.com/api/v1/admin/reconcile-payments
-- every 10 minutes (24 h window) and hourly (72 h window).
-- The secret is read from Supabase Vault when each job runs; it is never
-- written in this file.
--
-- ONE-TIME STEPS BEFORE RUNNING THIS FILE
--   1. Dashboard -> Database -> Extensions: enable "pg_cron" and "pg_net"
--      (and "supabase_vault" if it is not already on).
--   2. Store the secret ONCE in the SQL editor. The value is the same as
--      RECONCILE_SECRET in Vercel Production (not CRON_SECRET: it is Sensitive and cannot be read back) (paste it in place of <PASTE>):
--
--        select vault.create_secret('<PASTE>', 'tnt_reconcile_secret',
--                                   'Bearer secret for tnt-audit reconcile endpoint');
--
--      To rotate later:
--        select vault.update_secret(
--          (select id from vault.secrets where name = 'tnt_reconcile_secret'),
--          '<NEW VALUE>');
--      Do not leave the value in the SQL editor history or in chat.
--
-- Safe to run more than once: each job is removed first, then re-created.
-- The endpoint is idempotent (no double credit, no repeated alerts), so
-- overlapping runs are harmless.
--
-- CHECKING IT WORKS
--   select jobid, jobname, schedule, active from cron.job where jobname like 'tnt-payment-reconcile%';
--   select * from cron.job_run_details order by start_time desc limit 10;
--   select id, status_code, left(content, 300), created
--     from net._http_response order by created desc limit 10;   -- expect 200
--
-- STOPPING IT
--   select cron.unschedule('tnt-payment-reconcile-10min');
--   select cron.unschedule('tnt-payment-reconcile-hourly');

-- Supabase layout: pg_cron lives in pg_catalog, pg_net in extensions.
create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

do $$
declare
  j text;
begin
  foreach j in array array['tnt-payment-reconcile-10min', 'tnt-payment-reconcile-hourly'] loop
    if exists (select 1 from cron.job where jobname = j) then
      perform cron.unschedule(j);
    end if;
  end loop;
end $$;

select cron.schedule(
  'tnt-payment-reconcile-10min',
  '*/10 * * * *',
  $job$
  select net.http_get(
    url := 'https://www.tnt-audit.com/api/v1/admin/reconcile-payments?window_hours=24',
    headers := jsonb_build_object(
      'Authorization',
      'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'tnt_reconcile_secret' limit 1)
    ),
    timeout_milliseconds := 55000
  );
  $job$
);

select cron.schedule(
  'tnt-payment-reconcile-hourly',
  '7 * * * *',
  $job$
  select net.http_get(
    url := 'https://www.tnt-audit.com/api/v1/admin/reconcile-payments?window_hours=72',
    headers := jsonb_build_object(
      'Authorization',
      'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'tnt_reconcile_secret' limit 1)
    ),
    timeout_milliseconds := 55000
  );
  $job$
);
