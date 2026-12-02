import type { MetaIncomingMessage } from './webhook-handler.js';

export interface WhatsAppReplySender {
  sendTextMessage(
    to: string,
    text: string,
  ): Promise<{ success: boolean; error?: string; message?: string }>;
}

export interface MerchantPhoneMatch {
  id: string;
  businessName: string;
  planId?: string;
}

export interface MerchantPhoneLookup {
  findMerchantByBillingPhone(normalizedPhone: string): Promise<MerchantPhoneMatch | null>;
}

export interface IncomingReplyHandlerOptions {
  whatsappClient: WhatsAppReplySender;
  merchantLookup?: MerchantPhoneLookup;
  /** Número visible en el mensaje al usuario (ej. "+57 314 488 6484"). */
  supportWhatsappDisplay?: string;
  /** Teléfono destino E.164 de MurSat Solutions para alertas internas. */
  supportWhatsappPhone?: string;
  /** Tiempo mínimo entre auto-respuestas al mismo número (por defecto 10 minutos). */
  cooldownMs?: number;
  /** Reloj inyectable para pruebas unitarias. */
  now?: () => number;
}

export interface IncomingReplyResult {
  ignored?: boolean;
  reason?: 'duplicate_wamid' | 'self_message' | 'ignored_type' | 'invalid_sender';
  autoReplied: boolean;
  throttledByCooldown: boolean;
  forwardedToSupport: boolean;
  merchantId?: string;
}

const DEFAULT_SUPPORT_DISPLAY = '+57 314 488 6484';
const DEFAULT_SUPPORT_PHONE = '+573144886484';
const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_CACHE_SIZE = 500;
const IGNORED_INCOMING_TYPES = new Set(['reaction', 'system', 'ephemeral', 'unsupported']);

function normalizeDigits(phone?: string): string {
  return String(phone || '').replace(/\D/g, '');
}

function formatE164(phone: string): string {
  const digits = normalizeDigits(phone);
  return digits ? `+${digits}` : '';
}

function buildWaMeUrl(phone: string): string {
  const digits = normalizeDigits(phone);
  return digits ? `https://wa.me/${digits}` : 'https://www.transferya.app';
}

function truncatePreview(text: string, maxLength = 300): string {
  const clean = text.trim();
  if (!clean) return '(sin contenido de texto)';
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 1)}…`;
}

/**
 * Crea un manejador para respuestas entrantes al bot de WhatsApp de TransferYA:
 * 1. Ignora duplicados (`wamid`), reacciones y eco propio.
 * 2. Responde automáticamente al remitente (con cooldown de 10 min) aclarando que
 *    es un canal automático y redirigiendo al WhatsApp de soporte de MurSat Solutions.
 * 3. Intenta identificar al comercio en Supabase y reenvía un aviso interno a MurSat.
 */
export function createMetaIncomingReplyHandler(options: IncomingReplyHandlerOptions) {
  const processedMessageIds = new Set<string>();
  const lastReplyByPhone = new Map<string, number>();

  const supportPhone = formatE164(
    options.supportWhatsappPhone || DEFAULT_SUPPORT_PHONE,
  );
  const supportDisplay = options.supportWhatsappDisplay || DEFAULT_SUPPORT_DISPLAY;
  const supportWaMeUrl = buildWaMeUrl(supportPhone || supportDisplay);
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const now = options.now ?? (() => Date.now());

  function rememberWamid(wamid: string): void {
    if (processedMessageIds.size >= MAX_CACHE_SIZE) {
      const oldest = processedMessageIds.values().next().value;
      if (oldest) processedMessageIds.delete(oldest);
    }
    processedMessageIds.add(wamid);
  }

  function rememberCooldown(digits: string, timestampMs: number): void {
    if (lastReplyByPhone.size >= MAX_CACHE_SIZE) {
      const oldestKey = lastReplyByPhone.keys().next().value;
      if (oldestKey) lastReplyByPhone.delete(oldestKey);
    }
    lastReplyByPhone.set(digits, timestampMs);
  }

  return async function handleIncomingMessage(
    message: MetaIncomingMessage,
  ): Promise<IncomingReplyResult> {
    const senderDigits = normalizeDigits(message.from);
    if (!senderDigits) {
      return {
        ignored: true,
        reason: 'invalid_sender',
        autoReplied: false,
        throttledByCooldown: false,
        forwardedToSupport: false,
      };
    }

    const botDigits = normalizeDigits(message.displayPhoneNumber);
    if (
      (botDigits && senderDigits === botDigits) ||
      (message.phoneNumberId && message.from === message.phoneNumberId)
    ) {
      return {
        ignored: true,
        reason: 'self_message',
        autoReplied: false,
        throttledByCooldown: false,
        forwardedToSupport: false,
      };
    }

    if (IGNORED_INCOMING_TYPES.has(message.type)) {
      return {
        ignored: true,
        reason: 'ignored_type',
        autoReplied: false,
        throttledByCooldown: false,
        forwardedToSupport: false,
      };
    }

    if (message.wamid && processedMessageIds.has(message.wamid)) {
      return {
        ignored: true,
        reason: 'duplicate_wamid',
        autoReplied: false,
        throttledByCooldown: false,
        forwardedToSupport: false,
      };
    }
    if (message.wamid) {
      rememberWamid(message.wamid);
    }

    const senderE164 = `+${senderDigits}`;
    const currentMs = now();
    const lastRepliedAt = lastReplyByPhone.get(senderDigits);
    const isWithinCooldown =
      typeof lastRepliedAt === 'number' && currentMs - lastRepliedAt < cooldownMs;

    const greetingName = message.contactName?.trim()
      ? ` ${message.contactName.trim().split(/\s+/)[0]}`
      : '';

    const replyPromise = (async (): Promise<boolean> => {
      if (isWithinCooldown) return false;
      // Marcamos el cooldown antes de esperar la red para evitar ráfagas concurrentes
      rememberCooldown(senderDigits, currentMs);
      const replyText =
        `🤖 *Hola${greetingName}, gracias por escribir a TransferYA.*\n\n` +
        `Esta línea es un *canal automático exclusivo para notificaciones* y no es atendida por un asesor.\n\n` +
        `💬 *¿Necesitas soporte, reportar un pago o ayuda con tu suscripción?*\n` +
        `Escríbenos directamente al WhatsApp oficial de *MurSat Solutions*:\n` +
        `👉 ${supportWaMeUrl} (*${supportDisplay}*)\n\n` +
        `🌐 También puedes gestionar tu cuenta en: https://www.transferya.app`;

      try {
        const res = await options.whatsappClient.sendTextMessage(senderE164, replyText);
        if (!res.success) {
          console.warn(
            `[WhatsApp Bot] Error enviando auto-respuesta a ${senderE164}:`,
            res.error,
            res.message,
          );
          return false;
        }
        return true;
      } catch (err) {
        console.warn('[WhatsApp Bot] Excepción enviando auto-respuesta:', err);
        return false;
      }
    })();

    const merchantPromise = (async (): Promise<MerchantPhoneMatch | null> => {
      if (!options.merchantLookup) return null;
      try {
        return await options.merchantLookup.findMerchantByBillingPhone(senderE164);
      } catch (err) {
        console.warn('[WhatsApp Bot] Error consultando comercio por teléfono:', err);
        return null;
      }
    })();

    const [autoReplied, merchant] = await Promise.all([replyPromise, merchantPromise]);

    let forwardedToSupport = false;
    const supportDigits = normalizeDigits(supportPhone);
    if (supportPhone && supportDigits !== senderDigits) {
      const contactLabel = message.contactName?.trim()
        ? `${message.contactName.trim()} `
        : '';
      const merchantLabel = merchant
        ? `${merchant.businessName} (ID: ${merchant.id.slice(0, 8)}…)`
        : 'Comercio no identificado';
      const alertText =
        `📩 *Mensaje recibido en el bot TransferYA*\n` +
        `• *Remitente:* ${contactLabel}(${senderE164})\n` +
        `• *Comercio:* ${merchantLabel}\n` +
        `• *Tipo:* ${message.type}\n` +
        `• *Mensaje:* ${truncatePreview(message.textBody)}`;

      try {
        const forwardRes = await options.whatsappClient.sendTextMessage(
          supportPhone,
          alertText,
        );
        forwardedToSupport = forwardRes.success;
        if (!forwardRes.success) {
          console.warn(
            `[WhatsApp Bot] Aviso interno a soporte (${supportPhone}) no entregado:`,
            forwardRes.error,
            forwardRes.message,
          );
        }
      } catch (err) {
        console.warn('[WhatsApp Bot] Excepción reenviando aviso a soporte:', err);
      }
    }

    return {
      autoReplied,
      throttledByCooldown: isWithinCooldown,
      forwardedToSupport,
      merchantId: merchant?.id,
    };
  };
}
