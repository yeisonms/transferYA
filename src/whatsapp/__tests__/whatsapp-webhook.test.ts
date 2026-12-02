import { describe, expect, it, vi } from 'vitest';
import { handleMetaWebhook, type MetaIncomingMessage } from '../webhook-handler.js';
import { createMetaIncomingReplyHandler } from '../incoming-reply.js';
import { EventEmitter } from 'node:events';

function createMockReqRes(method: string, url: string) {
  const req = new EventEmitter() as any;
  req.method = method;
  req.url = url;
  req.headers = { host: 'www.transferya.app' };

  let statusCode = 200;
  const headers: Record<string, string> = {};
  let body = '';

  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    setHeader(key: string, value: string) {
      headers[key] = value;
    },
    end(data?: string) {
      if (data) body += data;
    },
    getBody() {
      return body;
    },
  } as any;

  return { req, res };
}

describe('Webhook de Meta WhatsApp Cloud API (src/whatsapp/webhook-handler)', () => {
  it('debe responder con el hub.challenge cuando el verify_token es correcto (GET handshake)', async () => {
    const { req, res } = createMockReqRes(
      'GET',
      '/api/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=transferya_meta_webhook_2026&hub.challenge=1158201444',
    );

    await handleMetaWebhook(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.getBody()).toBe('1158201444');
  });

  it('debe responder 403 Forbidden cuando el verify_token es incorrecto', async () => {
    const { req, res } = createMockReqRes(
      'GET',
      '/api/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=token_invalido&hub.challenge=1158201444',
    );

    await handleMetaWebhook(req, res);

    expect(res.statusCode).toBe(403);
    const parsed = JSON.parse(res.getBody());
    expect(parsed.error).toBe('FORBIDDEN');
  });

  it('debe responder 200 EVENT_RECEIVED a los eventos entrantes POST de Meta', async () => {
    const { req, res } = createMockReqRes('POST', '/api/v1/webhooks/whatsapp');

    await handleMetaWebhook(req, res);

    expect(res.statusCode).toBe(200);
    const parsed = JSON.parse(res.getBody());
    expect(parsed.status).toBe('EVENT_RECEIVED');
  });

  it('debe procesar eventos de actualización de entrega (delivered, read) vía onStatusUpdate', async () => {
    const { req, res } = createMockReqRes('POST', '/api/v1/webhooks/whatsapp');
    const statusUpdates: any[] = [];

    const promise = handleMetaWebhook(req, res, {
      onStatusUpdate: async (st) => {
        statusUpdates.push(st);
      },
    });

    const metaPayload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '123456789',
          changes: [
            {
              value: {
                messaging_product: 'whatsapp',
                statuses: [
                  {
                    id: 'wamid.HBgLMjAyNjExMjAxM',
                    status: 'delivered',
                    timestamp: '1732140000',
                    recipient_id: '573113654315',
                  },
                ],
              },
              field: 'messages',
            },
          ],
        },
      ],
    };

    req.emit('data', Buffer.from(JSON.stringify(metaPayload)));
    req.emit('end');

    await promise;

    expect(res.statusCode).toBe(200);
    expect(statusUpdates).toHaveLength(1);
    expect(statusUpdates[0].wamid).toBe('wamid.HBgLMjAyNjExMjAxM');
    expect(statusUpdates[0].status).toBe('delivered');
    expect(statusUpdates[0].recipientId).toBe('573113654315');
  });

  it('debe rechazar métodos no soportados con 405', async () => {
    const { req, res } = createMockReqRes('PUT', '/api/v1/webhooks/whatsapp');

    await handleMetaWebhook(req, res);

    expect(res.statusCode).toBe(405);
  });

  it('debe esperar y procesar mensajes entrantes (texto e imagen) antes de responder 200 OK', async () => {
    const { req, res } = createMockReqRes('POST', '/api/v1/webhooks/whatsapp');
    const incomingMessages: MetaIncomingMessage[] = [];

    const promise = handleMetaWebhook(req, res, {
      onIncomingMessage: async (msg) => {
        incomingMessages.push(msg);
      },
    });

    const metaPayload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '1903206514007407',
          changes: [
            {
              value: {
                messaging_product: 'whatsapp',
                metadata: {
                  display_phone_number: '573133437934',
                  phone_number_id: '1541112255749953',
                },
                contacts: [
                  {
                    profile: { name: 'Carlos Pérez' },
                    wa_id: '573113654315',
                  },
                ],
                messages: [
                  {
                    from: '573113654315',
                    id: 'wamid.INCOMING_TEXT_1',
                    timestamp: '1732140100',
                    type: 'text',
                    text: { body: 'Hola, ya realicé el pago' },
                  },
                  {
                    from: '573113654315',
                    id: 'wamid.INCOMING_IMAGE_1',
                    timestamp: '1732140105',
                    type: 'image',
                    image: { id: 'img_123', caption: 'Comprobante Nequi' },
                  },
                ],
              },
              field: 'messages',
            },
          ],
        },
      ],
    };

    req.emit('data', Buffer.from(JSON.stringify(metaPayload)));
    req.emit('end');

    await promise;

    expect(res.statusCode).toBe(200);
    expect(incomingMessages).toHaveLength(2);
    expect(incomingMessages[0]).toMatchObject({
      wamid: 'wamid.INCOMING_TEXT_1',
      from: '573113654315',
      contactName: 'Carlos Pérez',
      type: 'text',
      textBody: 'Hola, ya realicé el pago',
      displayPhoneNumber: '573133437934',
    });
    expect(incomingMessages[1]).toMatchObject({
      wamid: 'wamid.INCOMING_IMAGE_1',
      type: 'image',
      textBody: '[Imagen] Comprobante Nequi',
    });
  });
});

describe('Manejador de auto-respuesta y redirección a soporte (src/whatsapp/incoming-reply)', () => {
  it('debe responder automáticamente con el WhatsApp de MurSat (+57 314 488 6484) y reenviar aviso interno con el comercio', async () => {
    const sendTextMessage = vi.fn().mockResolvedValue({ success: true });
    const findMerchantByBillingPhone = vi.fn().mockResolvedValue({
      id: 'bc8b5b58-1111-2222-3333-444455556666',
      businessName: 'Droguería La Salud',
      planId: 'negocio',
    });

    const handleIncoming = createMetaIncomingReplyHandler({
      whatsappClient: { sendTextMessage },
      merchantLookup: { findMerchantByBillingPhone },
      supportWhatsappPhone: '+573144886484',
      supportWhatsappDisplay: '+57 314 488 6484',
    });

    const result = await handleIncoming({
      wamid: 'wamid.MSG_1',
      from: '573113654315',
      contactName: 'Carlos Pérez',
      type: 'text',
      textBody: 'Ya pagué la renovación',
      timestamp: 1732140100,
      displayPhoneNumber: '573133437934',
      phoneNumberId: '1541112255749953',
    });

    expect(result).toEqual({
      autoReplied: true,
      throttledByCooldown: false,
      forwardedToSupport: true,
      merchantId: 'bc8b5b58-1111-2222-3333-444455556666',
    });

    expect(findMerchantByBillingPhone).toHaveBeenCalledWith('+573113654315');
    expect(sendTextMessage).toHaveBeenCalledTimes(2);

    const [customerTo, customerBody] = sendTextMessage.mock.calls[0];
    expect(customerTo).toBe('+573113654315');
    expect(customerBody).toContain('canal automático exclusivo para notificaciones');
    expect(customerBody).toContain('https://wa.me/573144886484');
    expect(customerBody).toContain('+57 314 488 6484');
    expect(customerBody).toContain('https://www.transferya.app');

    const [supportTo, supportBody] = sendTextMessage.mock.calls[1];
    expect(supportTo).toBe('+573144886484');
    expect(supportBody).toContain('Droguería La Salud');
    expect(supportBody).toContain('+573113654315');
    expect(supportBody).toContain('Ya pagué la renovación');
  });

  it('debe deduplicar reintentos por wamid y aplicar cooldown de 10 minutos para evitar spam', async () => {
    const sendTextMessage = vi.fn().mockResolvedValue({ success: true });
    let fakeNow = 1_000_000;

    const handleIncoming = createMetaIncomingReplyHandler({
      whatsappClient: { sendTextMessage },
      supportWhatsappPhone: '+573144886484',
      cooldownMs: 10 * 60 * 1000,
      now: () => fakeNow,
    });

    const baseMsg: MetaIncomingMessage = {
      wamid: 'wamid.DUP_1',
      from: '573001112233',
      type: 'text',
      textBody: 'Hola',
      timestamp: 1732140100,
      displayPhoneNumber: '573133437934',
    };

    const r1 = await handleIncoming(baseMsg);
    expect(r1.autoReplied).toBe(true);
    expect(sendTextMessage).toHaveBeenCalledTimes(2);

    // Reintento de Meta con mismo wamid -> ignorado totalmente
    const rDup = await handleIncoming(baseMsg);
    expect(rDup.ignored).toBe(true);
    expect(rDup.reason).toBe('duplicate_wamid');
    expect(sendTextMessage).toHaveBeenCalledTimes(2);

    // Nuevo mensaje del mismo número 1 min después -> no re-envía auto-respuesta (cooldown), pero sí reenvía contexto a soporte
    fakeNow += 60 * 1000;
    const r2 = await handleIncoming({
      ...baseMsg,
      wamid: 'wamid.MSG_2',
      type: 'audio',
      textBody: '[Audio / Nota de voz]',
    });
    expect(r2.autoReplied).toBe(false);
    expect(r2.throttledByCooldown).toBe(true);
    expect(r2.forwardedToSupport).toBe(true);
    expect(sendTextMessage).toHaveBeenCalledTimes(3);

    // 11 minutos después -> se vuelve a habilitar la auto-respuesta
    fakeNow += 11 * 60 * 1000;
    const r3 = await handleIncoming({
      ...baseMsg,
      wamid: 'wamid.MSG_3',
      textBody: 'Gracias',
    });
    expect(r3.autoReplied).toBe(true);
    expect(r3.throttledByCooldown).toBe(false);
    expect(sendTextMessage).toHaveBeenCalledTimes(5);
  });

  it('debe ignorar ecos del propio bot, reacciones y tolerar fallo en el reenvío a soporte', async () => {
    const sendTextMessage = vi
      .fn()
      .mockResolvedValueOnce({ success: true }) // auto-respuesta al cliente OK
      .mockResolvedValueOnce({
        success: false,
        error: 'META_API_ERROR',
        message: 'Re-engagement message outside 24h window',
      });

    const handleIncoming = createMetaIncomingReplyHandler({
      whatsappClient: { sendTextMessage },
      supportWhatsappPhone: '+573144886484',
    });

    const selfMsg = await handleIncoming({
      wamid: 'wamid.SELF_1',
      from: '573133437934',
      type: 'text',
      textBody: 'Eco',
      timestamp: 1732140100,
      displayPhoneNumber: '573133437934',
    });
    expect(selfMsg.ignored).toBe(true);
    expect(selfMsg.reason).toBe('self_message');

    const reactionMsg = await handleIncoming({
      wamid: 'wamid.REACT_1',
      from: '573113654315',
      type: 'reaction',
      textBody: '[reaction]',
      timestamp: 1732140101,
      displayPhoneNumber: '573133437934',
    });
    expect(reactionMsg.ignored).toBe(true);
    expect(reactionMsg.reason).toBe('ignored_type');

    const customerMsg = await handleIncoming({
      wamid: 'wamid.CUST_1',
      from: '573113654315',
      type: 'text',
      textBody: 'Necesito factura',
      timestamp: 1732140102,
      displayPhoneNumber: '573133437934',
    });
    expect(customerMsg.autoReplied).toBe(true);
    expect(customerMsg.forwardedToSupport).toBe(false);
  });
});
