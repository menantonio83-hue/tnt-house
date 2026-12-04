// Version 1.1 — lib/owner-notify.ts
//
// v1.1: optional dedupeKey (Redis, 7 days) so repeated cron runs do not
// repeat the same alert.
//
// Version 1.0 — lib/owner-notify.ts
//
// Tells the owner about billing events: an invoice was created, a
// payment was confirmed, a payment was too small (partial), or a late
// payment needs a manual look.
//
// Channels (each one is skipped quietly when its env is missing):
//   - Telegram: TELEGRAM_BOT_TOKEN (already set in Production) to the
//     same private admin chat lib/telegram-alert.ts uses ("Bonus X").
//     OWNER_NOTIFY_CHAT_ID overrides the chat.
//   - Email: OWNER_NOTIFY_EMAIL (not set today) via Resend, using the
//     existing RESEND_API_KEY + RESEND_EMAIL_DOMAIN.
//
// Never throws, never blocks a payment response. No API keys and no
// full emails are ever put in a message.

import { Redis } from '@upstash/redis';

const redis =
  process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN
    ? new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN })
    : null;
const DEDUPE_TTL_SECONDS = 7 * 24 * 3600;

// True when this exact alert was already sent in the last 7 days. Fails
// open (sends) if Redis is missing or down: a repeat is better than a
// payment alert nobody sees.
async function alreadySent(dedupeKey: string): Promise<boolean> {
  if (!redis) return false;
  try {
    const ok = await redis.set(`owner-notify:${dedupeKey}`, '1', { nx: true, ex: DEDUPE_TTL_SECONDS });
    return ok !== 'OK';
  } catch {
    return false;
  }
}

const DEFAULT_ADMIN_CHAT_ID = '-5051939937';

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export interface OwnerNotice {
  title: string;
  lines: string[];
}

async function sendTelegram(notice: OwnerNotice): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  const chatId = process.env.OWNER_NOTIFY_CHAT_ID || DEFAULT_ADMIN_CHAT_ID;
  const text =
    `<b>${escapeHtml(notice.title)}</b>\n\n` +
    notice.lines.map((l) => escapeHtml(l)).join('\n') +
    `\n\n${new Date().toISOString()}`;
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 3900), parse_mode: 'HTML' }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) console.error('[owner-notify] Telegram error:', res.status);
}

async function sendEmail(notice: OwnerNotice): Promise<void> {
  const to = process.env.OWNER_NOTIFY_EMAIL?.trim();
  const apiKey = process.env.RESEND_API_KEY;
  const domain = process.env.RESEND_EMAIL_DOMAIN?.trim();
  if (!to || !apiKey || !domain) return;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: `TNT House Billing <noreply@${domain}>`,
      to: [to],
      subject: notice.title,
      text: notice.lines.join('\n'),
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) console.error('[owner-notify] email error:', res.status);
}

// dedupeKey: the cron re-sees the same payment every run, so alerts about
// a specific transfer pass a key (e.g. "review:<invoice>:<signature>") and
// are sent once.
export async function notifyOwner(notice: OwnerNotice, dedupeKey?: string): Promise<void> {
  if (dedupeKey && (await alreadySent(dedupeKey))) return;
  const results = await Promise.allSettled([sendTelegram(notice), sendEmail(notice)]);
  for (const r of results) {
    if (r.status === 'rejected') {
      console.error('[owner-notify] send failed:', r.reason instanceof Error ? r.reason.message : r.reason);
    }
  }
}
