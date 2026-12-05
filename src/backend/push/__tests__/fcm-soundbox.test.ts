import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { FcmSoundboxClient, parseFirebaseServiceAccount } from '../fcm-client.js';
import { WebPushService } from '../service.js';
import { DeviceHeartbeatHandler } from '../../heartbeat/handler.js';
import { buildCanonicalString, computeHmacSignature } from '../../../protocol/signer.js';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const MOCK_SERVICE_ACCOUNT = JSON.stringify({
  project_id: 'transferya-prod',
  client_email: 'firebase-adminsdk@transferya-prod.iam.gserviceaccount.com',
  private_key: privateKey,
  token_uri: 'https://oauth2.googleapis.com/token',
});

describe('FCM Cloud Soundbox & Heartbeat Token Sync', () => {
  it('parsea credenciales Firebase tanto en JSON directo como en Base64', () => {
    const quoted = `"${MOCK_SERVICE_ACCOUNT.replace(/"/g, '"')}"`;
    expect(parseFirebaseServiceAccount(quoted.slice(1, -1))?.project_id).toBe('transferya-prod');

    // Vercel a veces expande "\n" a saltos reales dentro de private_key
    const withRealNewlines = MOCK_SERVICE_ACCOUNT.replace(/\\n/g, '\n');
    expect(parseFirebaseServiceAccount(withRealNewlines)?.client_email).toBe(
      'firebase-adminsdk@transferya-prod.iam.gserviceaccount.com',
    );
    expect(parseFirebaseServiceAccount(`'${MOCK_SERVICE_ACCOUNT}'`)?.project_id).toBe('transferya-prod');
    const parsedDirect = parseFirebaseServiceAccount(MOCK_SERVICE_ACCOUNT);
    expect(parsedDirect?.project_id).toBe('transferya-prod');

    const b64 = Buffer.from(MOCK_SERVICE_ACCOUNT, 'utf-8').toString('base64');
    const parsedB64 = parseFirebaseServiceAccount(b64);
    expect(parsedB64?.client_email).toBe(
      'firebase-adminsdk@transferya-prod.iam.gserviceaccount.com',
    );
  });

  it('retorna FCM_NOT_CONFIGURED sin lanzar excepción cuando no hay credenciales', async () => {
    const client = new FcmSoundboxClient({ serviceAccountJson: '' });
    expect(client.isConfigured()).toBe(false);

    const res = await client.sendPaymentVoiceWakeup('token_abc_12345678901234567890', {
      title: 'Pago Verificado',
      body: 'Recibiste $50.000',
    });
    expect(res).toEqual({ success: false, error: 'FCM_NOT_CONFIGURED' });
  });

  it('firma JWT RS256, cachea access_token y despacha data-message high-priority a FCM v1', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'ya29.mock_token', expires_in: 3600 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ name: 'projects/transferya-prod/messages/msg_1' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ name: 'projects/transferya-prod/messages/msg_2' }),
      });

    const client = new FcmSoundboxClient({
      serviceAccountJson: MOCK_SERVICE_ACCOUNT,
      fetchImpl: mockFetch as any,
      nowProvider: () => 1_733_260_000_000,
    });

    const payload = {
      title: '⚡ ¡Pago Verificado en Muzo a mil!',
      body: 'BANCOLOMBIA · Recibiste $ 50.000 COP de Brayan Miranda.',
      timestamp: 1_733_260_000_000,
      data: {
        notificationId: 'notif_s24_1',
        amount: 50000,
        wallet: 'BANCOLOMBIA',
        senderName: 'Brayan Miranda',
        merchantName: 'Muzo a mil',
      },
    };

    const r1 = await client.sendPaymentVoiceWakeup('fcm_device_token_1', payload);
    const r2 = await client.sendPaymentVoiceWakeup('fcm_device_token_2', payload);

    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    // OAuth llamado solo 1 vez gracias al caché en memoria
    expect(mockFetch).toHaveBeenCalledTimes(3);

    const [fcmUrl, fcmInit] = mockFetch.mock.calls[1];
    expect(fcmUrl).toBe(
      'https://fcm.googleapis.com/v1/projects/transferya-prod/messages:send',
    );
    const sentBody = JSON.parse(fcmInit.body);
    expect(sentBody.message.android).toEqual({
      priority: 'high',
      ttl: '60s',
    });
    expect(sentBody.message.data).toMatchObject({
      type: 'PAYMENT_VERIFIED',
      notificationId: 'notif_s24_1',
      amount: '50000',
      wallet: 'BANCOLOMBIA',
      senderName: 'Brayan Miranda',
    });
  });

  it('WebPushService enruta endpoints fcm:// por FcmSoundboxClient y limpia tokens UNREGISTERED', async () => {
    const deleteSubscription = vi.fn().mockResolvedValue(undefined);
    const repo = {
      saveSubscription: vi.fn(),
      deleteSubscription,
      getSubscriptionsByMerchantId: vi.fn().mockResolvedValue([
        {
          merchantId: 'merchant_1',
          endpoint: 'fcm://stale_token_s24_ultra',
          keys: { p256dh: 'fcm_native', auth: 'dev_1' },
        },
      ]),
    };

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'ya29.mock', expires_in: 3600 }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: async () => '{"error":{"status":"UNREGISTERED"}}',
      });

    const fcmClient = new FcmSoundboxClient({
      serviceAccountJson: MOCK_SERVICE_ACCOUNT,
      fetchImpl: mockFetch as any,
    });

    const service = new WebPushService(repo, { fcmClient });
    const summary = await service.broadcastToMerchant('merchant_1', {
      title: 'Pago',
      body: 'Test',
    });

    expect(summary.total).toBe(1);
    expect(summary.failed).toBe(1);
    expect(deleteSubscription).toHaveBeenCalledWith('fcm://stale_token_s24_ultra');
  });

  it('envía solo al token FCM más reciente cuando un mismo Android reinstaló la app', async () => {
    const repo = {
      saveSubscription: vi.fn(),
      deleteSubscription: vi.fn(),
      getSubscriptionsByMerchantId: vi.fn().mockResolvedValue([
        {
          merchantId: 'm1',
          endpoint: 'fcm://token_viejo_s24',
          keys: { p256dh: 'fcm_native', auth: 'dev_s24' },
          createdAt: 1000,
        },
        {
          merchantId: 'm1',
          endpoint: 'fcm://token_nuevo_s24',
          keys: { p256dh: 'fcm_native', auth: 'dev_s24' },
          createdAt: 2000,
        },
      ]),
    };
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ access_token: 't', expires_in: 3600 }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ name: 'msg' }) });
    const fcmClient = new FcmSoundboxClient({ serviceAccountJson: MOCK_SERVICE_ACCOUNT, fetchImpl: mockFetch as any });
    const service = new WebPushService(repo, { fcmClient });
    const summary = await service.broadcastToMerchant('m1', { title: 'T', body: 'B', data: { type: 'TEST_SOUND_ALERT' } });
    expect(summary.total).toBe(1);
    const sent = JSON.parse(mockFetch.mock.calls[1][1].body).message;
    expect(sent.token).toBe('token_nuevo_s24');
    expect(sent.data.type).toBe('TEST_SOUND_ALERT');
  });

  it('omite enviar eco FCM al mismo Android sourceDeviceId que capturó el pago local pero sí notifica a otras cajas', async () => {
    const repo = {
      saveSubscription: vi.fn(),
      deleteSubscription: vi.fn(),
      getSubscriptionsByMerchantId: vi.fn().mockResolvedValue([
        {
          merchantId: 'merchant_1',
          endpoint: 'fcm://token_caja_1_origen',
          keys: { p256dh: 'fcm_native', auth: 'dev_caja_1' },
        },
        {
          merchantId: 'merchant_1',
          endpoint: 'fcm://token_caja_2_secundaria',
          keys: { p256dh: 'fcm_native', auth: 'dev_caja_2' },
        },
      ]),
    };

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'ya29.mock', expires_in: 3600 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ name: 'projects/transferya-prod/messages/msg_caja_2' }),
      });

    const fcmClient = new FcmSoundboxClient({
      serviceAccountJson: MOCK_SERVICE_ACCOUNT,
      fetchImpl: mockFetch as any,
    });

    const service = new WebPushService(repo, { fcmClient });
    const summary = await service.broadcastToMerchant('merchant_1', {
      title: 'Pago Verificado',
      body: 'Recibiste $20.000',
      data: {
        notificationId: 'notif_local_1',
        amount: 20000,
        wallet: 'NEQUI',
        sourceDeviceId: 'dev_caja_1',
      },
    });

    // Solo debe enviarse a dev_caja_2 (dev_caja_1 ya sonó localmente)
    expect(summary.total).toBe(1);
    expect(summary.sent).toBe(1);
    const [, fcmCallInit] = mockFetch.mock.calls[1];
    expect(JSON.parse(fcmCallInit.body).message.token).toBe('token_caja_2_secundaria');
  });

  it('DeviceHeartbeatHandler registra fcm_token opcional como fcm://<token> sin romper heartbeats clásicos', async () => {
    const saveSubscription = vi.fn().mockResolvedValue(undefined);
    const now = 1_733_260_000_000;
    const secret = 'test_hmac_secret_123456';
    const bodyObj = {
      device_id: 'dev_s24_caja_1',
      battery_level: 47,
      is_charging: false,
      network_type: 'WIFI' as const,
      app_version: '0.5.0',
      sent_at: now,
      fcm_token: 'fcm_real_token_galaxy_s24_ultra_1234567890',
    };
    const canonical = buildCanonicalString({
      method: 'POST',
      path: '/api/v1/devices/heartbeat',
      timestamp: now,
      nonce: 'nonce_s24_1',
      body: bodyObj,
    });
    const signature = computeHmacSignature(secret, canonical);

    const handler = new DeviceHeartbeatHandler({
      deviceRepository: {
        getDeviceSecret: vi.fn().mockResolvedValue(secret),
      } as any,
      deviceHealthRepository: {
        upsertDeviceHeartbeat: vi.fn().mockResolvedValue(undefined),
        getDeviceHealth: vi.fn(),
        findOfflineDevices: vi.fn(),
      },
      merchantRoutingRepository: {
        getMerchantByDeviceId: vi.fn().mockResolvedValue({
          id: 'merchant_s24',
          name: 'Comercio S24',
          subscriptionStatus: 'ACTIVE',
          planId: 'negocio',
        }),
      } as any,
      pushSubscriptionRepository: {
        saveSubscription,
        deleteSubscription: vi.fn(),
        getSubscriptionsByMerchantId: vi.fn(),
      },
      nonceCache: {
        acquireNonce: vi.fn().mockResolvedValue(true),
      },
      nowProvider: () => now,
    });

    const res = await handler.handle({
      method: 'POST',
      path: '/api/v1/devices/heartbeat',
      headers: {
        'x-device-id': 'dev_s24_caja_1',
        'x-timestamp': String(now),
        'x-nonce': 'nonce_s24_1',
        'x-signature': signature,
      },
      body: bodyObj,
    });

    expect(res.statusCode).toBe(200);
    expect(saveSubscription).toHaveBeenCalledWith({
      merchantId: 'merchant_s24',
      endpoint: 'fcm://fcm_real_token_galaxy_s24_ultra_1234567890',
      keys: {
        p256dh: 'fcm_native',
        auth: 'dev_s24_caja_1',
      },
      userAgent: 'TransferYA-Sentinel-Android/0.5.0',
    });

    // Verificar compatibilidad hacia atrás con APK v0.4.4-beta (sin fcm_token)
    saveSubscription.mockClear();
    const legacyBody = {
      device_id: 'dev_s24_caja_1',
      battery_level: 80,
      is_charging: true,
      network_type: 'WIFI' as const,
      app_version: '0.4.4-beta',
      sent_at: now,
    };
    const legacySig = computeHmacSignature(
      secret,
      buildCanonicalString({
        method: 'POST',
        path: '/api/v1/devices/heartbeat',
        timestamp: now,
        nonce: 'nonce_legacy_1',
        body: legacyBody,
      }),
    );
    const legacyRes = await handler.handle({
      method: 'POST',
      path: '/api/v1/devices/heartbeat',
      headers: {
        'x-device-id': 'dev_s24_caja_1',
        'x-timestamp': String(now),
        'x-nonce': 'nonce_legacy_1',
        'x-signature': legacySig,
      },
      body: legacyBody,
    });
    expect(legacyRes.statusCode).toBe(200);
    expect(saveSubscription).not.toHaveBeenCalled();
  });
});
