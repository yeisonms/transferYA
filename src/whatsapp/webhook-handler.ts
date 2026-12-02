import type { IncomingMessage, ServerResponse } from 'node:http';

export interface MetaStatusUpdate {
  wamid: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  timestamp: number;
  recipientId?: string;
  errorCode?: number;
  errorMessage?: string;
}

export interface MetaIncomingMessage {
  wamid: string;
  from: string;
  contactName?: string;
  type: string;
  textBody: string;
  timestamp: number;
  phoneNumberId?: string;
  displayPhoneNumber?: string;
}

export interface MetaWebhookOptions {
  onStatusUpdate?: (update: MetaStatusUpdate) => Promise<void> | void;
  onIncomingMessage?: (message: MetaIncomingMessage) => Promise<void> | void;
  processingTimeoutMs?: number;
}

function extractIncomingMessageText(msg: any): string {
  const type = String(msg?.type || 'unknown');
  if (type === 'text') return String(msg?.text?.body || '').trim();
  if (type === 'button') return String(msg?.button?.text || '[Botón]').trim();
  if (type === 'interactive') {
    return String(
      msg?.interactive?.button_reply?.title ||
        msg?.interactive?.list_reply?.title ||
        '[Respuesta interactiva]',
    ).trim();
  }
  if (type === 'image') {
    const caption = String(msg?.image?.caption || '').trim();
    return caption ? `[Imagen] ${caption}` : '[Imagen]';
  }
  if (type === 'document') {
    const caption = String(msg?.document?.caption || '').trim();
    return caption ? `[Documento] ${caption}` : '[Documento]';
  }
  if (type === 'audio') return '[Audio / Nota de voz]';
  if (type === 'video') return '[Video]';
  if (type === 'sticker') return '[Sticker]';
  if (type === 'location') return '[Ubicación]';
  if (type === 'contacts') return '[Contacto]';
  return `[${type}]`;
}

async function readWebhookRawBody(req: IncomingMessage): Promise<string> {
  const preParsedBody = (req as any).body;
  if (preParsedBody !== undefined) {
    return typeof preParsedBody === 'string'
      ? preParsedBody
      : JSON.stringify(preParsedBody);
  }

  return new Promise<string>((resolve) => {
    let rawBody = '';
    const onData = (chunk: any) => {
      rawBody += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8');
    };
    const onEnd = () => {
      cleanup();
      resolve(rawBody);
    };
    const onError = () => {
      cleanup();
      resolve(rawBody);
    };
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

async function dispatchMetaWebhookPayload(
  rawBody: string,
  options: MetaWebhookOptions,
): Promise<void> {
  if (!rawBody) return;

  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return;
  }

  const entries = payload?.entry || [];
  for (const entry of entries) {
    const changes = entry?.changes || [];
    for (const change of changes) {
      const value = change?.value || {};
      const statuses = value.statuses || [];
      if (options.onStatusUpdate) {
        for (const st of statuses) {
          if (st?.id && st?.status) {
            const update: MetaStatusUpdate = {
              wamid: st.id,
              status: st.status,
              timestamp: Number(st.timestamp) || Math.floor(Date.now() / 1000),
              recipientId: st.recipient_id,
              errorCode: st.errors?.[0]?.code,
              errorMessage: st.errors?.[0]?.title || st.errors?.[0]?.message,
            };
            try {
              await options.onStatusUpdate(update);
            } catch (updateErr) {
              console.warn('Error en callback onStatusUpdate:', updateErr);
            }
          }
        }
      }

      const messages = value.messages || [];
      if (options.onIncomingMessage && Array.isArray(messages) && messages.length > 0) {
        const contacts = Array.isArray(value.contacts) ? value.contacts : [];
        const phoneNumberId = value.metadata?.phone_number_id;
        const displayPhoneNumber = value.metadata?.display_phone_number;

        for (const msg of messages) {
          if (!msg?.from || !msg?.id) continue;
          const contact = contacts.find((c: any) => c?.wa_id === msg.from);
          const incoming: MetaIncomingMessage = {
            wamid: String(msg.id),
            from: String(msg.from),
            contactName: contact?.profile?.name
              ? String(contact.profile.name)
              : undefined,
            type: String(msg.type || 'unknown'),
            textBody: extractIncomingMessageText(msg),
            timestamp: Number(msg.timestamp) || Math.floor(Date.now() / 1000),
            phoneNumberId: phoneNumberId ? String(phoneNumberId) : undefined,
            displayPhoneNumber: displayPhoneNumber
              ? String(displayPhoneNumber)
              : undefined,
          };
          try {
            await options.onIncomingMessage(incoming);
          } catch (incomingErr) {
            console.warn('Error en callback onIncomingMessage:', incomingErr);
          }
        }
      }
    }
  }
}

/**
 * Webhook oficial para Meta WhatsApp Cloud API (Graph API v21+ / Fase 5).
 *
 * Cumple con tres funciones:
 * 1. GET: Handshake de verificación de Meta (`hub.mode`, `hub.verify_token`, `hub.challenge`).
 * 2. POST (statuses): Actualización de estados de entrega (`sent`, `delivered`, `read`, `failed`).
 * 3. POST (messages): Procesamiento de mensajes entrantes con auto-respuesta antes de responder 200 OK.
 */
export async function handleMetaWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  options?: MetaWebhookOptions,
): Promise<void> {
  const method = req.method ?? 'GET';

  if (method === 'GET') {
    try {
      const host = req.headers.host ?? 'localhost';
      const fullUrl = new URL(req.url ?? '', `https://${host}`);
      const mode = fullUrl.searchParams.get('hub.mode');
      const token = fullUrl.searchParams.get('hub.verify_token');
      const challenge = fullUrl.searchParams.get('hub.challenge');

      const expectedToken =
        process.env.META_WEBHOOK_VERIFY_TOKEN || 'transferya_meta_webhook_2026';

      if (mode === 'subscribe' && token === expectedToken) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain');
        res.end(challenge);
        return;
      }

      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          success: false,
          error: 'FORBIDDEN',
          message: 'Token de verificación de webhook no coincide',
        }),
      );
      return;
    } catch (err: any) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          success: false,
          error: 'INTERNAL_SERVER_ERROR',
          message: err?.message ?? 'Error validando handshake de Meta',
        }),
      );
      return;
    }
  }

  if (method === 'POST') {
    const hasCallbacks = Boolean(options?.onStatusUpdate || options?.onIncomingMessage);

    if (hasCallbacks && options) {
      const timeoutMs = options.processingTimeoutMs ?? 2500;
      const processPromise = (async () => {
        const rawBody = await readWebhookRawBody(req);
        await dispatchMetaWebhookPayload(rawBody, options);
      })();

      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<void>((resolve) => {
        timeoutId = setTimeout(resolve, timeoutMs);
      });

      try {
        await Promise.race([processPromise, timeoutPromise]);
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    }

    // Confirmar recepción a Meta (HTTP 200 obligatorio en < 3 seg)
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 'EVENT_RECEIVED' }));
    return;
  }

  res.statusCode = 405;
  res.setHeader('Content-Type', 'application/json');
  res.end(
    JSON.stringify({
      success: false,
      error: 'METHOD_NOT_ALLOWED',
      message: 'Método no soportado',
    }),
  );
}
