import { verifyWebhookRequest } from '../../protocol/signer.js';
import { getPlanById } from '../../config/plans.js';
import {
  evaluateEffectiveSubscriptionStatus,
  getRemainingSubscriptionDays,
  resolveSubscriptionEndsAt,
} from '../../domain/routing/billing.js';
import type {
  IMerchantRoutingRepository,
  Merchant,
  SubscriptionStatus,
} from '../../domain/routing/types.js';
import type { IDeviceRepository, INonceCache, HttpRequest, HttpResponse } from '../webhook/types.js';
import type { IPushSubscriptionRepository } from '../push/types.js';
import { FCM_ENDPOINT_PREFIX } from '../push/fcm-client.js';
import type {
  HeartbeatBillingConfig,
  HeartbeatPayload,
  HeartbeatResponseBody,
  IDeviceHealthRepository,
} from './types.js';

export const DEFAULT_PLAN_PRO_AMOUNT_COP = 49_900;
export const DEFAULT_NEQUI_BILLING_QR_PAYLOAD =
  'https://recarga.nequi.com.co/bdigital/?phone=3113654315&amount=49900';

export interface HeartbeatHandlerDependencies {
  deviceRepository: IDeviceRepository;
  deviceHealthRepository: IDeviceHealthRepository;
  merchantRoutingRepository?: IMerchantRoutingRepository;
  pushSubscriptionRepository?: IPushSubscriptionRepository;
  nonceCache: INonceCache;
  nowProvider?: () => number;
  billingConfig?: HeartbeatBillingConfig;
}

/**
 * Controlador para la ingesta de telemetría Heartbeat y monitoreo de salud del Centinela (Ticket 07 / ADR-0003).
 */
export class DeviceHeartbeatHandler {
  private nowProvider: () => number;

  constructor(private dependencies: HeartbeatHandlerDependencies) {
    this.nowProvider = dependencies.nowProvider ?? Date.now;
  }

  async handle(req: HttpRequest): Promise<HttpResponse> {
    const now = this.nowProvider();

    // 1. Normalizar cabeceras a minúsculas
    const headers: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      headers[key.toLowerCase()] = value;
    }

    const deviceId = headers['x-device-id'];
    const timestamp = headers['x-timestamp'];
    const nonce = headers['x-nonce'];
    const signature = headers['x-signature'];

    // 2. Validar presencia de cabeceras obligatorias
    if (!deviceId || !timestamp || !nonce || !signature) {
      return {
        statusCode: 401,
        body: {
          success: false,
          error: 'UNAUTHORIZED',
          message: 'Faltan cabeceras de autenticación en la petición de Heartbeat',
        },
      };
    }

    // 3. Obtener el secreto criptográfico del Centinela
    const deviceSecret = await this.dependencies.deviceRepository.getDeviceSecret(deviceId);
    if (!deviceSecret) {
      return {
        statusCode: 401,
        body: {
          success: false,
          error: 'UNAUTHORIZED',
          message: 'Dispositivo no reconocido o inactivo en la plataforma',
        },
      };
    }

    // 4. Validar firma criptográfica y ventana temporal (ADR-0002)
    const verification = verifyWebhookRequest(
      req.headers,
      req.body as string | object,
      deviceSecret,
      {
        currentTimeMs: now,
        maxTimestampDriftMs: 30000,
        path: req.path ?? '/api/v1/devices/heartbeat',
        method: req.method ?? 'POST',
      },
    );

    if (!verification.success) {
      return {
        statusCode: 401,
        body: {
          success: false,
          error: verification.error,
          message: verification.details ?? 'Firma HMAC de Heartbeat inválida',
        },
      };
    }

    // 5. Deduplicación de nonces (Anti-Replay)
    const nonceAcquired = await this.dependencies.nonceCache.acquireNonce(deviceId, nonce, 60);
    if (!nonceAcquired) {
      return {
        statusCode: 409,
        body: {
          success: false,
          error: 'REPLAY_ATTACK_DETECTED',
          message: 'Nonce de Heartbeat ya utilizado',
        },
      };
    }

    // 6. Actualizar registro de salud y marcar como ONLINE
    const payload = req.body as HeartbeatPayload;
    await this.dependencies.deviceHealthRepository.upsertDeviceHeartbeat({
      deviceId,
      lastSeenAt: now,
      batteryLevel: payload.battery_level,
      isCharging: payload.is_charging,
      networkType: payload.network_type,
      appVersion: payload.app_version,
      status: 'ONLINE',
    });

    let subscriptionStatus: SubscriptionStatus = 'ACTIVE';
    let subscriptionEndsAtIso: string | null = null;
    let subscriptionEndsAtMs: number | null = null;
    let remainingDays = 0;

    let matchedMerchant: Merchant | null = null;
    if (this.dependencies.merchantRoutingRepository) {
      const merchant = await this.dependencies.merchantRoutingRepository.getMerchantByDeviceId(deviceId);
      if (merchant) {
        matchedMerchant = merchant;
        subscriptionStatus = evaluateEffectiveSubscriptionStatus(merchant, now);
        subscriptionEndsAtMs = resolveSubscriptionEndsAt(merchant);
        subscriptionEndsAtIso = subscriptionEndsAtMs
          ? new Date(subscriptionEndsAtMs).toISOString()
          : null;
        remainingDays = getRemainingSubscriptionDays(subscriptionEndsAtMs, now);
      }
    }

    // 6.5. Sincronizar token FCM nativo de Android Centinela (Soundbox en la nube) de forma no bloqueante
    const rawFcmToken =
      typeof payload.fcm_token === 'string' ? payload.fcm_token.trim() : '';
    if (
      rawFcmToken.length >= 20 &&
      matchedMerchant?.id &&
      this.dependencies.pushSubscriptionRepository
    ) {
      try {
        await this.dependencies.pushSubscriptionRepository.saveSubscription({
          merchantId: matchedMerchant.id,
          endpoint: `${FCM_ENDPOINT_PREFIX}${rawFcmToken}`,
          keys: {
            p256dh: 'fcm_native',
            auth: deviceId,
          },
          userAgent: `TransferYA-Sentinel-Android/${payload.app_version || 'unknown'}`,
        });
      } catch (fcmSaveErr) {
        console.warn(
          '[Heartbeat] Advertencia guardando token FCM de Centinela:',
          fcmSaveErr,
        );
      }
    }

    let defaultAmount = DEFAULT_PLAN_PRO_AMOUNT_COP;
    if (matchedMerchant?.planId) {
      const plan = getPlanById(matchedMerchant.planId);
      if (plan) defaultAmount = plan.priceMonthlyCop;
    }

    const billingAmountCop =
      this.dependencies.billingConfig?.planAmountCop ??
      Number(process.env.PLAN_PRO_PRICE_COP || defaultAmount);

    let billingQrPayload =
      this.dependencies.billingConfig?.qrPayload ??
      process.env.BILLING_NEQUI_QR_PAYLOAD ??
      DEFAULT_NEQUI_BILLING_QR_PAYLOAD;

    if (billingQrPayload.includes('amount=') && matchedMerchant?.planId) {
      billingQrPayload = billingQrPayload.replace(/amount=\d+/, `amount=${billingAmountCop}`);
    }

    const responseBody: HeartbeatResponseBody = {
      success: true,
      message: 'Heartbeat recibido y registrado exitosamente',
      subscription_status: subscriptionStatus,
      subscription_ends_at: subscriptionEndsAtIso,
      subscription_ends_at_ms: subscriptionEndsAtMs,
      remaining_days: remainingDays,
      billing_qr_payload: billingQrPayload,
      billing_amount_cop: billingAmountCop,
    };

    return {
      statusCode: 200,
      body: responseBody,
    };
  }

  async checkOfflineDevices(inactivityThresholdMs: number = 600000): Promise<string[]> {
    const now = this.nowProvider();
    const offlineDevices = await this.dependencies.deviceHealthRepository.findOfflineDevices(
      inactivityThresholdMs,
      now,
    );
    return offlineDevices.map((d) => d.deviceId);
  }
}
