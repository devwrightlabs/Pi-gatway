import { v4 as uuidv4 } from 'uuid';
import { getDb, nowMs } from '../db';
import { validateWebhookUrl } from '../webhooks/ssrf';
import { alertChannelVaultAad, decryptVaultSecret, isEncryptedVaultValue } from '../merchants/pi-vault';

export type AlertEventType =
  | 'charge.completed'
  | 'subscription.renewed'
  | 'refund.recorded'
  | 'alert.test';

export interface MerchantAlertInput {
  eventType: AlertEventType;
  title: string;
  message: string;
  usdAmount?: number;
  piAmount?: number;
  chargeId?: string;
  customerHandle?: string;
  mode?: 'test' | 'live';
}

export interface TelegramPayload {
  chat_id: string;
  text: string;
  parse_mode: 'Markdown';
}

export interface DiscordPayload {
  username: string;
  embeds: Array<{
    title: string;
    description: string;
    color: number;
    fields: Array<{ name: string; value: string; inline: boolean }>;
    timestamp: string;
  }>;
}

/** Turnkey Telegram Bot API sendMessage Markdown payload formatter. */
export function formatTelegramPaymentAlert(event: MerchantAlertInput, chatId = ''): TelegramPayload {
  const badge = event.mode === 'live' ? 'LIVE' : 'TEST';
  const lines = [
    `*PegPay [${badge}] — ${event.title}*`,
    event.message,
  ];
  if (typeof event.usdAmount === 'number') {
    lines.push(`Amount: *$${event.usdAmount.toFixed(2)} USD*` + (typeof event.piAmount === 'number' ? ` (${event.piAmount.toFixed(4)} π)` : ''));
  }
  if (event.customerHandle) lines.push('Customer: `' + event.customerHandle + '`');
  if (event.chargeId) lines.push('Charge: `' + event.chargeId + '`');
  return {
    chat_id: chatId,
    text: lines.join('\n'),
    parse_mode: 'Markdown',
  };
}

/** Turnkey Discord Webhook rich embed payload formatter. */
export function formatDiscordPaymentAlert(event: MerchantAlertInput): DiscordPayload {
  const color =
    event.eventType === 'refund.recorded'
      ? 0xd97706
      : event.eventType === 'subscription.renewed'
        ? 0x0f6b70
        : 0x047857;
  const fields: Array<{ name: string; value: string; inline: boolean }> = [];
  if (typeof event.usdAmount === 'number') {
    fields.push({ name: 'USD Amount', value: `$${event.usdAmount.toFixed(2)}`, inline: true });
  }
  if (typeof event.piAmount === 'number') {
    fields.push({ name: 'Pi Amount', value: `${event.piAmount.toFixed(4)} π`, inline: true });
  }
  fields.push({ name: 'Mode', value: (event.mode ?? 'test').toUpperCase(), inline: true });
  if (event.customerHandle) {
    fields.push({ name: 'Customer', value: event.customerHandle, inline: true });
  }
  if (event.chargeId) {
    fields.push({ name: 'Charge ID', value: event.chargeId, inline: false });
  }
  return {
    username: 'PegPay Payment Alerts',
    embeds: [
      {
        title: event.title,
        description: event.message,
        color,
        fields,
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

/**
 * Record an in-app alert event immediately and best-effort deliver to all
 * enabled Telegram / Discord merchant channels (never blocks or throws).
 */
export async function dispatchMerchantAlert(
  merchantId: string,
  event: MerchantAlertInput,
): Promise<{
  inAppEventId: string;
  telegramPreview: TelegramPayload;
  discordPreview: DiscordPayload;
  channelResults: Array<{ channelId: string; type: string; status: string }>;
}> {
  const db = getDb();
  const now = nowMs();
  const inAppEventId = uuidv4();
  const telegramPreview = formatTelegramPaymentAlert(event);
  const discordPreview = formatDiscordPaymentAlert(event);

  db.prepare(
    `INSERT INTO alert_events
       (id, merchant_id, channel_id, channel_type, event_type, title, message, payload, delivery_status, last_error, created_at)
     VALUES (?, ?, NULL, 'in_app', ?, ?, ?, ?, 'in_app', NULL, ?)`,
  ).run(
    inAppEventId,
    merchantId,
    event.eventType,
    event.title,
    event.message,
    JSON.stringify({ ...event, telegramPreview, discordPreview }),
    now,
  );

  const channels = db
    .prepare(`SELECT id, type, label, target FROM alert_channels WHERE merchant_id=? AND enabled=1`)
    .all(merchantId) as Array<{ id: string; type: string; label: string; target: string }>;

  const channelResults: Array<{ channelId: string; type: string; status: string }> = [];

  for (const ch of channels) {
    if (ch.type === 'push') {
      const evId = uuidv4();
      db.prepare(
        `INSERT INTO alert_events
           (id, merchant_id, channel_id, channel_type, event_type, title, message, payload, delivery_status, last_error, created_at)
         VALUES (?, ?, ?, 'push', ?, ?, ?, ?, 'queued', NULL, ?)`,
      ).run(evId, merchantId, ch.id, event.eventType, event.title, event.message, JSON.stringify(event), now);
      channelResults.push({ channelId: ch.id, type: 'push', status: 'queued' });
      continue;
    }

    let url = '';
    let payload: unknown = null;

    if (ch.type === 'discord') {
      const ssrf = validateWebhookUrl(ch.target);
      if (!ssrf.ok) {
        channelResults.push({ channelId: ch.id, type: 'discord', status: 'blocked_ssrf' });
        continue;
      }
      url = ch.target;
      payload = discordPreview;
    } else if (ch.type === 'telegram') {
      // Decrypt bot token in-memory only at send time (never store plaintext token in DB or logs)
      let resolvedTarget = ch.target;
      if (isEncryptedVaultValue(ch.target)) {
        try {
          resolvedTarget = decryptVaultSecret(ch.target, alertChannelVaultAad(merchantId, 'telegram'));
        } catch {
          channelResults.push({ channelId: ch.id, type: 'telegram', status: 'decrypt_failed' });
          continue;
        }
      }
      // target format: "<botToken>:<chatId>" or full https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>
      if (resolvedTarget.startsWith('https://api.telegram.org/')) {
        url = resolvedTarget;
        const parsed = new URL(resolvedTarget);
        const chatId = parsed.searchParams.get('chat_id') ?? '';
        payload = formatTelegramPaymentAlert(event, chatId);
      } else {
        const lastColon = resolvedTarget.lastIndexOf(':');
        if (lastColon === -1) {
          channelResults.push({ channelId: ch.id, type: 'telegram', status: 'invalid_target' });
          continue;
        }
        const botToken = resolvedTarget.slice(0, lastColon);
        const chatId = resolvedTarget.slice(lastColon + 1);
        url = `https://api.telegram.org/bot${botToken}/sendMessage`;
        payload = formatTelegramPaymentAlert(event, chatId);
      }
    } else {
      continue;
    }

    const evId = uuidv4();
    let deliveryStatus: 'delivered' | 'failed' | 'queued' = 'queued';
    let lastError: string | null = null;

    if (process.env['NODE_ENV'] === 'test') {
      deliveryStatus = 'queued';
    } else {
      try {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 5000);
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        clearTimeout(t);
        if (res.ok) deliveryStatus = 'delivered';
        else {
          deliveryStatus = 'failed';
          lastError = `HTTP ${res.status}`;
        }
      } catch (err) {
        deliveryStatus = 'failed';
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    db.prepare(
      `INSERT INTO alert_events
         (id, merchant_id, channel_id, channel_type, event_type, title, message, payload, delivery_status, last_error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      evId,
      merchantId,
      ch.id,
      ch.type,
      event.eventType,
      event.title,
      event.message,
      JSON.stringify(payload),
      deliveryStatus,
      lastError,
      now,
    );
    channelResults.push({ channelId: ch.id, type: ch.type, status: deliveryStatus });
  }

  return { inAppEventId, telegramPreview, discordPreview, channelResults };
}
