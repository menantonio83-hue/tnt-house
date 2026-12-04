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

export async function notifyOwner(notice: OwnerNotice): Promise<void> {
  const results = await Promise.allSettled([sendTelegram(notice), sendEmail(notice)]);
  for (const r of results) {
    if (r.status === 'rejected') {
      console.error('[owner-notify] send failed:', r.reason instanceof Error ? r.reason.message : r.reason);
    }
  }
}
