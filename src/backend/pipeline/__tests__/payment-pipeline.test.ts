import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryPaymentFingerprintRepository } from '../../../domain/idempotency/fingerprint.js';
import {
  InMemoryMerchantRoutingRepository,
  MerchantRoutingService,
} from '../../../domain/routing/service.js';
import type { CashierRecipient, Merchant } from '../../../domain/routing/types.js';
import type {
  IWhatsAppCloudApiClient,
  PaymentAlertOptions,
  RenewalConfirmationOptions,
  SubscriptionNoticeOptions,
  WhatsAppSendResult,
} from '../../../whatsapp/types.js';
import type { StoredNotificationRecord } from '../../webhook/types.js';
import { PaymentProcessingPipeline } from '../orchestrator.js';
import { BillingReconciliationService } from '../../billing/reconciliation.js';
import type { IBillingInvoicesRepository } from '../../billing/types.js';
import type {
  IPipelineNotificationRepository,
  PipelineNotificationUpdate,
} from '../types.js';

class InMemoryPipelineNotificationRepository
  implements IPipelineNotificationRepository
{
  private notifications = new Map<string, StoredNotificationRecord>();
  public updates: Array<{ id: string; update: PipelineNotificationUpdate }> = [];

  seed(record: StoredNotificationRecord & { id: string }): void {
    this.notifications.set(record.id, record);
  }

  async getNotificationById(id: string): Promise<StoredNotificationRecord | null> {
    return this.notifications.get(id) ?? null;
  }

  async updateNotification(
    id: string,
    update: PipelineNotificationUpdate,
  ): Promise<void> {
    const existing = this.notifications.get(id);
    if (existing) {
      const merged: StoredNotificationRecord = {
        ...existing,
        ...update,
        status: update.status ?? existing.status,
      };
      this.notifications.set(id, merged);
    }
    this.updates.push({ id, update });
  }

  async findRecentDuplicatePayment(params: {
    merchantId: string;
    amount: number;
    capturedAt: number;
    currentDeviceId: string;
    currentNotificationId: string;
    reference?: string | null;
    senderName?: string;
    rawTitle?: string;
    rawText?: string;
    currentCreatedAt?: string | null;
    currentReceivedAt?: number;
  }): Promise<{ id: string; deviceId?: string; capturedAt?: number; amount?: number; paymentReference?: string | null; senderName?: string | null } | null> {
    for (const [id, notif] of this.notifications.entries()) {
      if (id === params.currentNotificationId) continue;
      if (notif.status !== 'PROCESSED' && notif.status !== 'PROCESSING') continue;
      if (notif.amount !== params.amount) continue;

      const isOfficialBankRef = Boolean(
        params.reference &&
          !params.reference.startsWith('BREB-') &&
          !params.reference.startsWith('TRF-'),
      );

      if (
        isOfficialBankRef &&
        params.reference &&
        notif.paymentReference &&
        params.reference.trim().toUpperCase() === notif.paymentReference.trim().toUpperCase()
      ) {
        return {
          id,
          deviceId: notif.deviceId,
          capturedAt: notif.capturedAt,
          amount: notif.amount ?? undefined,
          paymentReference: notif.paymentReference,
          senderName: notif.senderName ?? null,
        };
      }

      const timeDiff = Math.abs(notif.capturedAt - params.capturedAt);
      const isCrossChannel =
        (notif.deviceId.startsWith('cloud_email_') && !params.currentDeviceId.startsWith('cloud_email_')) ||
        (!notif.deviceId.startsWith('cloud_email_') && params.currentDeviceId.startsWith('cloud_email_'));

      if (isCrossChannel && timeDiff <= 120_000) {
        return {
          id,
          deviceId: notif.deviceId,
          capturedAt: notif.capturedAt,
          amount: notif.amount ?? undefined,
          paymentReference: notif.paymentReference,
          senderName: notif.senderName ?? null,
        };
      }
    }
    return null;
  }
}

describe('Orquestador de Procesamiento de Pagos y Despacho WhatsApp (Ticket 12)', () => {
  let notificationRepo: InMemoryPipelineNotificationRepository;
  let fingerprintRepo: InMemoryPaymentFingerprintRepository;
  let routingRepo: InMemoryMerchantRoutingRepository;
  let routingService: MerchantRoutingService;
  let mockWhatsappClient: IWhatsAppCloudApiClient;
  let pipeline: PaymentProcessingPipeline;

  const now = 1715000000000;
  const deviceId = 'dev_centinela_caja_1';

  const merchant: Merchant = {
    id: 'merchant_minimarket_el_sol',
    name: 'Minimarket El Sol',
    status: 'ACTIVE',
    subscriptionExpiresAt: now + 86400000 * 30,
    createdAt: now - 86400000,
  };

  const cashier1: CashierRecipient = {
    id: 'caja_1',
    merchantId: merchant.id,
    deviceId: deviceId,
    name: 'Cajero Principal',
    phoneNumber: '+573001112233',
    isActive: true,
  };

  const cashier2: CashierRecipient = {
    id: 'caja_2',
    merchantId: merchant.id,
    deviceId: null, // Global
    name: 'Dueño Administrador',
    phoneNumber: '+573009998877',
    isActive: true,
  };

  beforeEach(() => {
    notificationRepo = new InMemoryPipelineNotificationRepository();
    fingerprintRepo = new InMemoryPaymentFingerprintRepository();
    routingRepo = new InMemoryMerchantRoutingRepository();

    routingRepo.registerDeviceMerchant(deviceId, merchant);
    routingRepo.registerCashierRecipient(cashier1);
    routingRepo.registerCashierRecipient(cashier2);

    routingService = new MerchantRoutingService({
      repository: routingRepo,
      nowProvider: () => now,
    });

    mockWhatsappClient = {
      sendTemplate: vi.fn(),
      sendPaymentAlert: vi.fn(),
      sendSubscriptionNotice: vi.fn().mockResolvedValue({
        success: true,
        messageId: 'wamid.BILLING_NOTICE_DEFAULT',
      }),
      sendRenewalConfirmation: vi.fn().mockResolvedValue({
        success: true,
        messageId: 'wamid.RENEWAL_CONFIRM_DEFAULT',
      }),
      sendTrialWelcome: vi.fn().mockResolvedValue({
        success: true,
        messageId: 'wamid.TRIAL_WELCOME_DEFAULT',
      }),
      sendTrialReminder: vi.fn().mockResolvedValue({
        success: true,
        messageId: 'wamid.TRIAL_REMINDER_DEFAULT',
      }),
    };

    pipeline = new PaymentProcessingPipeline({
      notificationRepository: notificationRepo,
      fingerprintRepository: fingerprintRepo,
      routingService,
      whatsappClient: mockWhatsappClient,
      nowProvider: () => now,
    });
  });

  it('1. Flujo Feliz E2E Completo (Nequi - Notificación Regular)', async () => {
    const notification: StoredNotificationRecord & { id: string } = {
      id: 'notif_nequi_001',
      deviceId,
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Nequi',
      rawText: '¡Plata recibida! Juan Perez te envió $45.000 a tu Nequi.',
      capturedAt: now - 2000,
      dispatchedAt: now - 1500,
      receivedAt: now,
      latencyMs: 2000,
      isStale: false,
      status: 'RECEIVED',
    };

    notificationRepo.seed(notification);

    vi.spyOn(mockWhatsappClient, 'sendPaymentAlert').mockResolvedValue({
      success: true,
      messageId: 'wamid.HBgL_MSG_123',
    });

    const result = await pipeline.processCapturedNotification('notif_nequi_001');

    expect(result.status).toBe('PROCESSED');
    if (result.status === 'PROCESSED') {
      expect(result.receipt.amount).toBe(45000);
      expect(result.receipt.senderName).toBe('Juan Perez');
      expect(result.receipt.wallet).toBe('NEQUI');
      expect(result.merchantId).toBe(merchant.id);
      expect(result.dispatches).toHaveLength(2);
      expect(result.dispatches.every((d) => d.success)).toBe(true);
    }

    // Verificar que WhatsApp client fue llamado para cada cajero activo con isStale = false
    expect(mockWhatsappClient.sendPaymentAlert).toHaveBeenCalledTimes(2);
    expect(mockWhatsappClient.sendPaymentAlert).toHaveBeenCalledWith(
      '+573001112233',
      expect.objectContaining({ amount: 45000 }),
      expect.objectContaining({ isStale: false }),
    );

    // Verificar actualización final en el repositorio
    const updated = await notificationRepo.getNotificationById('notif_nequi_001');
    expect(updated?.status).toBe('PROCESSED');
    expect(updated?.amount).toBe(45000);
    expect(updated?.senderName).toBe('Juan Perez');
  });

  it('2. Flujo Feliz E2E con Stale Alert (Daviplata - Latencia > 90s)', async () => {
    const notification: StoredNotificationRecord & { id: string } = {
      id: 'notif_daviplata_stale_002',
      deviceId,
      walletPackage: 'com.davivienda.daviplata',
      rawTitle: 'Daviplata',
      rawText: 'Recibiste una transferencia de $120.000 de MARIA GOMEZ',
      capturedAt: now - 120000,
      dispatchedAt: now - 500,
      receivedAt: now,
      latencyMs: 120000, // 2 minutos de retraso
      isStale: true,
      status: 'RECEIVED',
    };

    notificationRepo.seed(notification);

    vi.spyOn(mockWhatsappClient, 'sendPaymentAlert').mockResolvedValue({
      success: true,
      messageId: 'wamid.HBgL_STALE_MSG_456',
    });

    const result = await pipeline.processCapturedNotification(
      'notif_daviplata_stale_002',
    );

    expect(result.status).toBe('PROCESSED');
    if (result.status === 'PROCESSED') {
      expect(result.receipt.amount).toBe(120000);
      expect(result.receipt.senderName).toBe('Maria Gomez');
      expect(result.receipt.wallet).toBe('DAVIPLATA');
    }

    // Comprobar que sendPaymentAlert recibió isStale: true
    expect(mockWhatsappClient.sendPaymentAlert).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ amount: 120000 }),
      expect.objectContaining({ isStale: true, latencyMs: 120000 }),
    );
  });

  it('3. Descarte de Falsos Positivos (Notificaciones no monetarias -> IGNORED_NON_PAYMENT)', async () => {
    const notification: StoredNotificationRecord & { id: string } = {
      id: 'notif_promo_003',
      deviceId,
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Nequi',
      rawText: '¡Pide tu tarjeta de crédito Nequi sin cuota de manejo hoy!',
      capturedAt: now,
      dispatchedAt: now,
      receivedAt: now,
      latencyMs: 100,
      isStale: false,
      status: 'RECEIVED',
    };

    notificationRepo.seed(notification);

    const result = await pipeline.processCapturedNotification('notif_promo_003');

    expect(result.status).toBe('IGNORED_NON_PAYMENT');
    // WhatsApp NO debe ser invocado
    expect(mockWhatsappClient.sendPaymentAlert).not.toHaveBeenCalled();

    const updated = await notificationRepo.getNotificationById('notif_promo_003');
    expect(updated?.status).toBe('IGNORED_NON_PAYMENT');
  });

  it('4. Deduplicación por Huella de Idempotencia (DUPLICATE_PAYMENT)', async () => {
    const notificationA: StoredNotificationRecord & { id: string } = {
      id: 'notif_payment_original',
      deviceId,
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Nequi',
      rawText: 'Carlos Andres te envio $30.000 a tu Nequi',
      capturedAt: now,
      dispatchedAt: now,
      receivedAt: now,
      latencyMs: 100,
      isStale: false,
      status: 'RECEIVED',
    };

    const notificationDuplicate: StoredNotificationRecord & { id: string } = {
      id: 'notif_payment_sms_burst',
      deviceId,
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Nequi SMS',
      rawText: 'Carlos Andres te envio $30.000 a tu Nequi',
      capturedAt: now + 30000, // 30s después (mismo bucket de 5 min)
      dispatchedAt: now + 30000,
      receivedAt: now + 30000,
      latencyMs: 100,
      isStale: false,
      status: 'RECEIVED',
    };

    notificationRepo.seed(notificationA);
    notificationRepo.seed(notificationDuplicate);

    vi.spyOn(mockWhatsappClient, 'sendPaymentAlert').mockResolvedValue({
      success: true,
      messageId: 'wamid.FIRST_PAYMENT',
    });

    // 1er procesamiento: Exitoso
    const result1 = await pipeline.processCapturedNotification(
      'notif_payment_original',
    );
    expect(result1.status).toBe('PROCESSED');
    expect(mockWhatsappClient.sendPaymentAlert).toHaveBeenCalledTimes(2);

    // 2do procesamiento del duplicado en ráfaga: Debe ser descartado por idempotencia
    const result2 = await pipeline.processCapturedNotification(
      'notif_payment_sms_burst',
    );
    expect(result2.status).toBe('DUPLICATE_PAYMENT');
    if (result2.status === 'DUPLICATE_PAYMENT') {
      expect(result2.fingerprint).toBeDefined();
    }

    // Los llamados a WhatsApp no deben haber aumentado (siguen en 2)
    expect(mockWhatsappClient.sendPaymentAlert).toHaveBeenCalledTimes(2);

    const updatedDup = await notificationRepo.getNotificationById(
      'notif_payment_sms_burst',
    );
    expect(updatedDup?.status).toBe('DUPLICATE_PAYMENT');
  });

  it('4.b Deduplicación Cruzada Multicanal (Gmail procesa primero, Centinela llega acumulada y se marca DUPLICATE_PAYMENT)', async () => {
    const cloudDeviceId = `cloud_email_${merchant.id}`;
    routingRepo.registerDeviceMerchant(cloudDeviceId, merchant);

    // 1. Notificación que llega primero vía Gmail (Canal B)
    const emailNotif: StoredNotificationRecord & { id: string } = {
      id: 'notif_email_breb_001',
      deviceId: cloudDeviceId,
      walletPackage: 'com.nequi.inbound.email',
      rawTitle: '¡Recibiste plata por Bre-B!',
      rawText: 'Recibiste 120 de YEISON STIVEN MURCIA CALVO a la 1:28 p.m.',
      capturedAt: now,
      dispatchedAt: now + 500,
      receivedAt: now + 500,
      latencyMs: 500,
      isStale: false,
      status: 'RECEIVED',
    };

    // 2. Notificación que llega 40 minutos después por Centinela (cuando el celular se reconecta)
    const centinelaNotif: StoredNotificationRecord & { id: string } = {
      id: 'notif_centinela_breb_delayed_002',
      deviceId,
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Te enviaron plata por Bre-B',
      rawText: 'Te enviaron $120. Entra a tu app y revisa tu saldo.',
      capturedAt: now + 800, // Menos de 1 segundo de diferencia con la original
      dispatchedAt: now + 2_400_000, // 40 minutos después
      receivedAt: now + 2_400_000,
      latencyMs: 2_400_000,
      isStale: true,
      status: 'RECEIVED',
    };

    notificationRepo.seed(emailNotif);
    notificationRepo.seed(centinelaNotif);

    vi.spyOn(mockWhatsappClient, 'sendPaymentAlert').mockResolvedValue({
      success: true,
      messageId: 'wamid.EMAIL_FIRST',
    });

    // 1er procesamiento (Gmail): Debe ser PROCESSED
    const res1 = await pipeline.processCapturedNotification('notif_email_breb_001');
    expect(res1.status).toBe('PROCESSED');
    expect(mockWhatsappClient.sendPaymentAlert).toHaveBeenCalledTimes(1);

    // 2do procesamiento (Centinela con retraso): Debe ser DUPLICATE_PAYMENT
    const res2 = await pipeline.processCapturedNotification('notif_centinela_breb_delayed_002');
    expect(res2.status).toBe('DUPLICATE_PAYMENT');

    // No debe reenviar WhatsApp para el duplicado (sigue en 1)
    expect(mockWhatsappClient.sendPaymentAlert).toHaveBeenCalledTimes(1);

    const updated = await notificationRepo.getNotificationById('notif_centinela_breb_delayed_002');
    expect(updated?.status).toBe('DUPLICATE_PAYMENT');
  });

  it('4.c Permite dos pagos legítimos del mismo valor ($20.000) si son de personas o momentos distintos', async () => {
    const notifClientA: StoredNotificationRecord & { id: string } = {
      id: 'notif_client_A',
      deviceId,
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Nequi',
      rawText: 'Pedro Gomez te envio $20.000 a tu Nequi',
      capturedAt: now,
      dispatchedAt: now,
      receivedAt: now,
      latencyMs: 100,
      isStale: false,
      status: 'RECEIVED',
    };

    const notifClientB: StoredNotificationRecord & { id: string } = {
      id: 'notif_client_B',
      deviceId,
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Nequi',
      rawText: 'Maria Rodriguez te envio $20.000 a tu Nequi',
      capturedAt: now + 4000, // 4 segundos después, pero remitente distinto
      dispatchedAt: now + 4000,
      receivedAt: now + 4000,
      latencyMs: 100,
      isStale: false,
      status: 'RECEIVED',
    };

    notificationRepo.seed(notifClientA);
    notificationRepo.seed(notifClientB);

    vi.spyOn(mockWhatsappClient, 'sendPaymentAlert').mockResolvedValue({
      success: true,
      messageId: 'wamid.VALID_P2P',
    });

    const resA = await pipeline.processCapturedNotification('notif_client_A');
    expect(resA.status).toBe('PROCESSED');

    const resB = await pipeline.processCapturedNotification('notif_client_B');
    expect(resB.status).toBe('PROCESSED');
  });

  it('5. Fallo de Enrutamiento (Dispositivo no mapeado -> ROUTING_FAILED)', async () => {
    const notification: StoredNotificationRecord & { id: string } = {
      id: 'notif_merchant_unmapped',
      deviceId: 'dev_no_registrado',
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Nequi',
      rawText: 'Laura te envio $25.000 a tu Nequi',
      capturedAt: now,
      dispatchedAt: now,
      receivedAt: now,
      latencyMs: 100,
      isStale: false,
      status: 'RECEIVED',
    };

    notificationRepo.seed(notification);

    const result = await pipeline.processCapturedNotification(
      'notif_merchant_unmapped',
    );

    expect(result.status).toBe('ROUTING_FAILED');
    expect(mockWhatsappClient.sendPaymentAlert).not.toHaveBeenCalled();

    const updated = await notificationRepo.getNotificationById(
      'notif_merchant_unmapped',
    );
    expect(updated?.status).toBe('ROUTING_FAILED');
  });

  it('6. Fallo Total de Despacho en WhatsApp (DISPATCH_FAILED)', async () => {
    const notification: StoredNotificationRecord & { id: string } = {
      id: 'notif_meta_down',
      deviceId,
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Nequi',
      rawText: 'Laura te envio $25.000 a tu Nequi',
      capturedAt: now,
      dispatchedAt: now,
      receivedAt: now,
      latencyMs: 100,
      isStale: false,
      status: 'RECEIVED',
    };

    notificationRepo.seed(notification);

    vi.spyOn(mockWhatsappClient, 'sendPaymentAlert').mockResolvedValue({
      success: false,
      error: 'RATE_LIMITED',
      message: 'Meta Cloud API rate limit exceeded',
    });

    const result = await pipeline.processCapturedNotification('notif_meta_down');

    expect(result.status).toBe('DISPATCH_FAILED');

    const updated = await notificationRepo.getNotificationById('notif_meta_down');
    expect(updated?.status).toBe('DISPATCH_FAILED');
  });

  it('7. Condición de Carrera 409 Conflict (isDuplicate: true sin existingRecord igual bloquea duplicado)', async () => {
    const notification: StoredNotificationRecord & { id: string } = {
      id: 'notif_race_dup',
      deviceId,
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Envío',
      rawText: 'KAROLL SIERRA te envió 200, ¡lo mejor!',
      capturedAt: now,
      dispatchedAt: now,
      receivedAt: now,
      latencyMs: 50,
      isStale: false,
      status: 'RECEIVED',
    };

    notificationRepo.seed(notification);

    vi.spyOn(fingerprintRepo, 'registerFingerprint').mockResolvedValueOnce({
      isDuplicate: true,
    });

    const result = await pipeline.processCapturedNotification('notif_race_dup');
    expect(result.status).toBe('DUPLICATE_PAYMENT');
    expect(mockWhatsappClient.sendPaymentAlert).not.toHaveBeenCalled();
  });

  it('8. Kill Switch (PAST_DUE -> IGNORED_SUSPENDED_ACCOUNT, cero mensajes a cajeros, alerta al dueño)', async () => {
    const pastDueMerchant: Merchant = {
      ...merchant,
      id: 'merchant_vencido_id',
      name: 'Tienda La Esquina',
      status: 'ACTIVE',
      subscriptionStatus: 'PAST_DUE',
      subscriptionEndsAt: now - 3600_000,
      billingPhone: '+573113654315',
    };
    routingRepo.registerDeviceMerchant('dev_vencido_kill', pastDueMerchant);
    routingRepo.registerCashierRecipient({
      id: 'cajero_vencido_1',
      merchantId: pastDueMerchant.id,
      deviceId: 'dev_vencido_kill',
      name: 'Cajero Bloqueado',
      phoneNumber: '+573001112233',
      isActive: true,
    });

    const notification: StoredNotificationRecord & { id: string } = {
      id: 'notif_kill_past_due',
      deviceId: 'dev_vencido_kill',
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Nequi',
      rawText: 'Pedro Gomez te envió $15.000 a tu Nequi',
      capturedAt: now,
      dispatchedAt: now,
      receivedAt: now,
      latencyMs: 80,
      isStale: false,
      status: 'RECEIVED',
    };
    notificationRepo.seed(notification);

    const result = await pipeline.processCapturedNotification('notif_kill_past_due');

    expect(result.status).toBe('IGNORED_SUSPENDED_ACCOUNT');
    if (result.status === 'IGNORED_SUSPENDED_ACCOUNT') {
      expect(result.reason).toBe('SUBSCRIPTION_PAST_DUE');
      expect(result.receipt.amount).toBe(15000);
      expect(result.billingNoticeSent).toBe(true);
    }
    expect(mockWhatsappClient.sendPaymentAlert).not.toHaveBeenCalled();
    expect(mockWhatsappClient.sendSubscriptionNotice).toHaveBeenCalledTimes(1);
    expect(mockWhatsappClient.sendSubscriptionNotice).toHaveBeenCalledWith(
      '+573113654315',
      expect.objectContaining({
        amount: 15000,
        storeName: 'Tienda La Esquina',
        isSuspended: false,
        renewalPriceCop: 49900,
      }),
    );

    const updated = await notificationRepo.getNotificationById('notif_kill_past_due');
    expect(updated?.status).toBe('IGNORED_SUSPENDED_ACCOUNT');
    expect(updated?.amount).toBe(15000);
    expect(updated?.senderName).toBe('Pedro Gomez');
  });

  it('8.1. Kill Switch despacha aviso con precio dinámico del Plan Emprendedor ($29.900) si merchant.planId es emprendedor', async () => {
    const emprendedorMerchant: Merchant = {
      ...merchant,
      id: 'merchant_emprendedor_past_due',
      status: 'ACTIVE',
      subscriptionStatus: 'PAST_DUE',
      planId: 'emprendedor',
      billingPhone: '+573113654315',
    };
    routingRepo.registerDeviceMerchant('dev_emprendedor_pd', emprendedorMerchant);

    notificationRepo.seed({
      id: 'notif_emprendedor_pd',
      deviceId: 'dev_emprendedor_pd',
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Nequi',
      rawText: 'Carlos te envió $20.000 a tu Nequi',
      capturedAt: now,
      dispatchedAt: now,
      receivedAt: now,
      latencyMs: 0,
      isStale: false,
      status: 'RECEIVED',
    });

    const result = await pipeline.processCapturedNotification('notif_emprendedor_pd');

    expect(result.status).toBe('IGNORED_SUSPENDED_ACCOUNT');
    expect(mockWhatsappClient.sendSubscriptionNotice).toHaveBeenCalledWith(
      '+573113654315',
      expect.objectContaining({
        renewalPriceCop: 29900,
      }),
    );
  });

  it('9. Kill Switch aplica cooldown anti-spam de 6h en avisos de cobro al dueño', async () => {
    const pastDueMerchant: Merchant = {
      ...merchant,
      id: 'merchant_cooldown_id',
      status: 'ACTIVE',
      subscriptionStatus: 'TRIAL',
      subscriptionEndsAt: now - 1000, // Venció hace 1s -> PAST_DUE efectivo
      billingPhone: '+573113654315',
    };
    routingRepo.registerDeviceMerchant('dev_cooldown', pastDueMerchant);

    notificationRepo.seed({
      id: 'notif_cd_1',
      deviceId: 'dev_cooldown',
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Nequi',
      rawText: 'Ana te envió $15.000 a tu Nequi',
      capturedAt: now - 1000,
      dispatchedAt: now,
      receivedAt: now,
      latencyMs: 50,
      isStale: false,
      status: 'RECEIVED',
    });
    notificationRepo.seed({
      id: 'notif_cd_2',
      deviceId: 'dev_cooldown',
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Nequi',
      rawText: 'Luis te envió $22.000 a tu Nequi',
      capturedAt: now,
      dispatchedAt: now,
      receivedAt: now,
      latencyMs: 50,
      isStale: false,
      status: 'RECEIVED',
    });

    const r1 = await pipeline.processCapturedNotification('notif_cd_1');
    const r2 = await pipeline.processCapturedNotification('notif_cd_2');

    expect(r1.status).toBe('IGNORED_SUSPENDED_ACCOUNT');
    expect(r2.status).toBe('IGNORED_SUSPENDED_ACCOUNT');
    if (r1.status === 'IGNORED_SUSPENDED_ACCOUNT') expect(r1.billingNoticeSent).toBe(true);
    if (r2.status === 'IGNORED_SUSPENDED_ACCOUNT') expect(r2.billingNoticeSent).toBe(false);
    expect(mockWhatsappClient.sendSubscriptionNotice).toHaveBeenCalledTimes(1);
    expect(mockWhatsappClient.sendPaymentAlert).not.toHaveBeenCalled();
  });

  it('10. Kill Switch en cuenta SUSPENDED sin billingPhone aborta despacho sin error', async () => {
    const pausedMerchant: Merchant = {
      ...merchant,
      id: 'merchant_paused_nophone',
      status: 'SUSPENDED',
      subscriptionStatus: 'SUSPENDED',
      billingPhone: null,
    };
    routingRepo.registerDeviceMerchant('dev_paused', pausedMerchant);

    notificationRepo.seed({
      id: 'notif_paused_1',
      deviceId: 'dev_paused',
      walletPackage: 'com.nequi.MobileApp',
      rawTitle: 'Nequi',
      rawText: 'Maria te envió $30.000 a tu Nequi',
      capturedAt: now,
      dispatchedAt: now,
      receivedAt: now,
      latencyMs: 50,
      isStale: false,
      status: 'RECEIVED',
    });

    const result = await pipeline.processCapturedNotification('notif_paused_1');
    expect(result.status).toBe('IGNORED_SUSPENDED_ACCOUNT');
    if (result.status === 'IGNORED_SUSPENDED_ACCOUNT') {
      expect(result.reason).toBe('SUBSCRIPTION_SUSPENDED');
      expect(result.billingNoticeSent).toBe(false);
    }
    expect(mockWhatsappClient.sendPaymentAlert).not.toHaveBeenCalled();
    expect(mockWhatsappClient.sendSubscriptionNotice).not.toHaveBeenCalled();
  });

  describe('Ticket 22 — Integración de Auto-Renovación por Dogfooding en el Pipeline', () => {
    const billingSentinelId = 'dev_mursat_billing_sentinel';
    let mockBillingRepo: IBillingInvoicesRepository;
    let billingService: BillingReconciliationService;

    beforeEach(() => {
      mockBillingRepo = {
        findMerchantByBillingPhone: vi.fn(),
        findMerchantById: vi.fn(),
        findInvoiceByReference: vi.fn(),
        getPendingInvoiceForMerchant: vi.fn(),
        createInvoice: vi.fn(),
        markInvoicePaid: vi.fn(),
        extendMerchantSubscription: vi.fn(),
      };

      billingService = new BillingReconciliationService({
        config: {
          billingSentinelDeviceId: billingSentinelId,
          minPlanPriceCop: 50_000,
          defaultPlanDays: 30,
        },
        repository: mockBillingRepo,
        whatsappClient: mockWhatsappClient,
        nowProvider: () => now,
      });

      pipeline = new PaymentProcessingPipeline({
        notificationRepository: notificationRepo,
        fingerprintRepository: fingerprintRepo,
        routingService,
        whatsappClient: mockWhatsappClient,
        billingReconciliationService: billingService,
        nowProvider: () => now,
      });
    });

    it('debe procesar exitosamente la auto-renovación dogfooding sin despachar a cajeros de tienda', async () => {
      const clientMerchant: Merchant = {
        id: 'merchant_client_auto',
        name: 'Droguería El Alivio',
        status: 'ACTIVE',
        subscriptionStatus: 'ACTIVE',
        subscriptionEndsAt: now + 2 * 86_400_000,
        billingPhone: '+573113654315',
        createdAt: now - 86_400_000,
      };

      vi.mocked(mockBillingRepo.findInvoiceByReference).mockResolvedValueOnce({
        id: 'inv_dogfood_1',
        merchant_id: clientMerchant.id,
        amount_cop: 50_000,
        reference_code: 'TYA-7B8K2M',
        status: 'PENDING',
        notification_id: null,
        paid_at: null,
        expires_at: new Date(now + 30 * 86_400_000).toISOString(),
        created_at: new Date(now).toISOString(),
        updated_at: new Date(now).toISOString(),
      });
      vi.mocked(mockBillingRepo.findMerchantById).mockResolvedValueOnce(clientMerchant);
      vi.mocked(mockBillingRepo.extendMerchantSubscription).mockResolvedValueOnce({
        previousEndsAt: new Date(clientMerchant.subscriptionEndsAt!).toISOString(),
        newEndsAt: new Date(now + 32 * 86_400_000).toISOString(),
        daysRemaining: 32,
      });
      vi.mocked(mockBillingRepo.markInvoicePaid).mockResolvedValueOnce({
        id: 'inv_dogfood_1',
        merchant_id: clientMerchant.id,
        amount_cop: 50_000,
        reference_code: 'TYA-7B8K2M',
        status: 'PAID',
        notification_id: 'notif_dogfood_ok',
        paid_at: new Date(now).toISOString(),
        expires_at: new Date(now + 30 * 86_400_000).toISOString(),
        created_at: new Date(now).toISOString(),
        updated_at: new Date(now).toISOString(),
      });
      vi.mocked(mockWhatsappClient.sendRenewalConfirmation).mockResolvedValueOnce({
        success: true,
        messageId: 'wamid.DOGFOOD_CONFIRM_1',
      });

      notificationRepo.seed({
        id: 'notif_dogfood_ok',
        deviceId: billingSentinelId, // Proviene de MurSat Billing Sentinel
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: 'Nequi',
        rawText: 'EDWIN MURCIA te envió 50000, ¡lo mejor! Ref: TYA-7B8K2M',
        capturedAt: now,
        dispatchedAt: now,
        receivedAt: now,
        latencyMs: 50,
        isStale: false,
        status: 'RECEIVED',
      });

      const result = await pipeline.processCapturedNotification('notif_dogfood_ok');

      expect(result.status).toBe('PROCESSED');
      if (result.status === 'PROCESSED') {
        expect(result.isDogfooding).toBe(true);
        expect(result.merchantId).toBe(clientMerchant.id);
        expect(result.invoiceId).toBe('inv_dogfood_1');
        expect(result.daysRemaining).toBe(32);
      }

      // No debe despachar a cajeros de caja retail
      expect(mockWhatsappClient.sendPaymentAlert).not.toHaveBeenCalled();
      expect(mockWhatsappClient.sendRenewalConfirmation).toHaveBeenCalledWith(
        '+573113654315',
        expect.objectContaining({
          amountCop: 50_000,
          storeName: 'Droguería El Alivio',
          referenceCode: 'TYA-7B8K2M',
        }),
      );

      // La notificación en base de datos debe estar PROCESSED
      const updated = await notificationRepo.getNotificationById('notif_dogfood_ok');
      expect(updated?.status).toBe('PROCESSED');
      expect(updated?.whatsappMessageIds).toEqual(['wamid.DOGFOOD_CONFIRM_1']);
    });

    it('debe proteger contra duplicados (Huella SHA-256): el segundo intento no acredita doble renovación', async () => {
      const clientMerchant: Merchant = {
        id: 'merchant_client_auto',
        name: 'Droguería El Alivio',
        status: 'ACTIVE',
        subscriptionStatus: 'ACTIVE',
        subscriptionEndsAt: now + 2 * 86_400_000,
        billingPhone: '+573113654315',
        createdAt: now - 86_400_000,
      };

      vi.mocked(mockBillingRepo.findInvoiceByReference).mockResolvedValue({
        id: 'inv_dogfood_1',
        merchant_id: clientMerchant.id,
        amount_cop: 50_000,
        reference_code: 'TYA-7B8K2M',
        status: 'PENDING',
        notification_id: null,
        paid_at: null,
        expires_at: new Date(now + 30 * 86_400_000).toISOString(),
        created_at: new Date(now).toISOString(),
        updated_at: new Date(now).toISOString(),
      });
      vi.mocked(mockBillingRepo.findMerchantById).mockResolvedValue(clientMerchant);
      vi.mocked(mockBillingRepo.extendMerchantSubscription).mockResolvedValue({
        previousEndsAt: new Date(clientMerchant.subscriptionEndsAt!).toISOString(),
        newEndsAt: new Date(now + 32 * 86_400_000).toISOString(),
        daysRemaining: 32,
      });
      vi.mocked(mockBillingRepo.markInvoicePaid).mockResolvedValue({
        id: 'inv_dogfood_1',
        merchant_id: clientMerchant.id,
        amount_cop: 50_000,
        reference_code: 'TYA-7B8K2M',
        status: 'PAID',
        notification_id: 'notif_first_attempt',
        paid_at: new Date(now).toISOString(),
        expires_at: new Date(now + 30 * 86_400_000).toISOString(),
        created_at: new Date(now).toISOString(),
        updated_at: new Date(now).toISOString(),
      });

      notificationRepo.seed({
        id: 'notif_first_attempt',
        deviceId: billingSentinelId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: 'Nequi',
        rawText: 'EDWIN MURCIA te envió 50000, ¡lo mejor! Ref: TYA-7B8K2M',
        capturedAt: now,
        dispatchedAt: now,
        receivedAt: now,
        latencyMs: 50,
        isStale: false,
        status: 'RECEIVED',
      });

      const firstResult = await pipeline.processCapturedNotification('notif_first_attempt');
      expect(firstResult.status).toBe('PROCESSED');
      expect(mockBillingRepo.extendMerchantSubscription).toHaveBeenCalledTimes(1);

      // Segundo intento con la misma huella/captura
      notificationRepo.seed({
        id: 'notif_duplicate_attempt',
        deviceId: billingSentinelId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: 'Nequi',
        rawText: 'EDWIN MURCIA te envió 50000, ¡lo mejor! Ref: TYA-7B8K2M',
        capturedAt: now,
        dispatchedAt: now,
        receivedAt: now,
        latencyMs: 50,
        isStale: false,
        status: 'RECEIVED',
      });

      const duplicateResult = await pipeline.processCapturedNotification('notif_duplicate_attempt');
      expect(duplicateResult.status).toBe('DUPLICATE_PAYMENT');

      // No se volvió a llamar a extendMerchantSubscription
      expect(mockBillingRepo.extendMerchantSubscription).toHaveBeenCalledTimes(1);
    });

    it('debe registrar falla de enrutamiento y no renovar cuando el monto transferido a MurSat es inferior a 50.000 COP', async () => {
      notificationRepo.seed({
        id: 'notif_low_amount',
        deviceId: billingSentinelId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: 'Nequi',
        rawText: 'EDWIN MURCIA te envió 10000, ¡lo mejor! Ref: TYA-7B8K2M',
        capturedAt: now,
        dispatchedAt: now,
        receivedAt: now,
        latencyMs: 50,
        isStale: false,
        status: 'RECEIVED',
      });

      const result = await pipeline.processCapturedNotification('notif_low_amount');

      expect(result.status).toBe('ROUTING_FAILED');
      if (result.status === 'ROUTING_FAILED') {
        expect(result.isDogfooding).toBe(true);
        expect(result.reason).toBe('INSUFFICIENT_AMOUNT');
      }

      expect(mockBillingRepo.extendMerchantSubscription).not.toHaveBeenCalled();
      const updated = await notificationRepo.getNotificationById('notif_low_amount');
      expect(updated?.status).toBe('ROUTING_FAILED');
      expect(updated?.failureReason).toContain('inferior al precio oficial del Plan Pro');
    });

    it('debe serializar y deduplicar pagos concurrentes multicanal (Centinela Push + Gmail Inbound) para despachar exactamente 1 WhatsApp', async () => {
      vi.spyOn(mockWhatsappClient, 'sendPaymentAlert').mockResolvedValue({
        success: true,
        messageId: 'wa_multi_race_1',
      });

      const cloudDeviceId = `cloud_email_${merchant.id}`;
      routingRepo.registerDeviceMerchant(cloudDeviceId, merchant);
      routingRepo.registerCashierRecipient({
        id: 'cajero_multi_1',
        merchantId: merchant.id,
        deviceId: cloudDeviceId,
        name: 'Caja Multicanal',
        phoneNumber: '+573001112233',
        isActive: true,
      });

      // Simular dos notificaciones que llegan al mismo milisegundo (Centinela Push + Correo Gmail)
      const pushNotification: StoredNotificationRecord & { id: string } = {
        id: 'notif_push_breb_race',
        deviceId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: 'Te enviaron plata por Bre-B',
        rawText: 'Te enviaron $11. Entra a tu app y revisa tu saldo.',
        capturedAt: now,
        dispatchedAt: now,
        receivedAt: now,
        latencyMs: 120,
        isStale: false,
        status: 'RECEIVED',
      };

      const emailNotification: StoredNotificationRecord & { id: string } = {
        id: 'notif_email_breb_race',
        deviceId: cloudDeviceId,
        walletPackage: 'com.nequi.inbound.email',
        rawTitle: '¡Recibiste plata por Bre-B!',
        rawText: 'NEQUI ¡Recibiste plata por Bre-B! ¡Hola, Yeison Murcia! Recibiste 11 de YEISON STIVEN MURCIA CALVO el 18 de noviembre...',
        capturedAt: now + 50,
        dispatchedAt: now + 50,
        receivedAt: now + 50,
        latencyMs: 500,
        isStale: false,
        status: 'RECEIVED',
      };

      notificationRepo.seed(pushNotification);
      notificationRepo.seed(emailNotification);

      // Ejecutar ambos procesamientos simultáneamente en paralelo
      const [resPush, resEmail] = await Promise.all([
        pipeline.processCapturedNotification('notif_push_breb_race'),
        pipeline.processCapturedNotification('notif_email_breb_race'),
      ]);

      const statuses = [resPush.status, resEmail.status];
      expect(statuses.filter((s) => s === 'PROCESSED')).toHaveLength(1);
      expect(statuses.filter((s) => s === 'DUPLICATE_PAYMENT')).toHaveLength(1);

      // WhatsApp debe haberse llamado únicamente para los cajeros del pago ganador (2 cajeros de dev_caja_1)
      expect(mockWhatsappClient.sendPaymentAlert).toHaveBeenCalledTimes(2);
    });
  });

  describe('Fase 4: Control de Cuotas de WhatsApp, Auditoría y Semáforo de Consumo', () => {
    it('debe pausar el despacho a WhatsApp cuando se alcanza el 100% del cupo, pero mantener el estado PROCESSED', async () => {
      const mockUsageRepo = {
        getMerchantUsage: vi.fn().mockResolvedValue({
          usedAlerts: 1500,
          quotaAlerts: 1500,
          planId: 'emprendedor',
        }),
        recordWhatsAppDispatch: vi.fn(),
        recordQuotaWarningSent: vi.fn(),
      };

      const customPipeline = new PaymentProcessingPipeline({
        notificationRepository: notificationRepo,
        fingerprintRepository: fingerprintRepo,
        routingService,
        whatsappClient: mockWhatsappClient,
        usageRepository: mockUsageRepo,
        nowProvider: () => now,
      });

      const notification: StoredNotificationRecord & { id: string } = {
        id: 'notif_quota_100',
        deviceId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: 'Nequi',
        rawText: '¡Plata recibida! Carlos Gomez te envió $50.000 a tu Nequi.',
        capturedAt: now - 1000,
        dispatchedAt: now - 500,
        receivedAt: now,
        latencyMs: 1000,
        isStale: false,
        status: 'RECEIVED',
      };
      notificationRepo.seed(notification);

      const result = await customPipeline.processCapturedNotification('notif_quota_100');

      expect(result.status).toBe('PROCESSED');
      if (result.status === 'PROCESSED') {
        expect(result.whatsappQuotaExceeded).toBe(true);
        expect(result.dispatches).toHaveLength(0);
      }

      // WhatsApp no debe haberse llamado para proteger el presupuesto de Meta
      expect(mockWhatsappClient.sendPaymentAlert).not.toHaveBeenCalled();

      // La notificación en base de datos debe figurar como PROCESSED para el dashboard web
      const updated = await notificationRepo.getNotificationById('notif_quota_100');
      expect(updated?.status).toBe('PROCESSED');
      expect(updated?.failureReason).toContain('100%');
    });

    it('debe registrar el costo de $2.95 COP en auditoría por cada despacho exitoso', async () => {
      (mockWhatsappClient.sendPaymentAlert as any).mockResolvedValue({
        success: true,
        messageId: 'wamid.HBgLMzAwMTIzNDU2Nw==',
      });

      const mockUsageRepo = {
        getMerchantUsage: vi.fn().mockResolvedValue({
          usedAlerts: 500,
          quotaAlerts: 1500,
          planId: 'emprendedor',
        }),
        recordWhatsAppDispatch: vi.fn().mockResolvedValue(undefined),
        recordQuotaWarningSent: vi.fn().mockResolvedValue(undefined),
      };

      const customPipeline = new PaymentProcessingPipeline({
        notificationRepository: notificationRepo,
        fingerprintRepository: fingerprintRepo,
        routingService,
        whatsappClient: mockWhatsappClient,
        usageRepository: mockUsageRepo,
        nowProvider: () => now,
      });

      const notification: StoredNotificationRecord & { id: string } = {
        id: 'notif_usage_audit',
        deviceId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: 'Nequi',
        rawText: '¡Plata recibida! Maria te envió $25.000 a tu Nequi.',
        capturedAt: now - 1000,
        dispatchedAt: now - 500,
        receivedAt: now,
        latencyMs: 1000,
        isStale: false,
        status: 'RECEIVED',
      };
      notificationRepo.seed(notification);

      const result = await customPipeline.processCapturedNotification('notif_usage_audit');
      expect(result.status).toBe('PROCESSED');

      // Se debe haber registrado auditoría para los 2 cajeros con costo $2.95 COP
      expect(mockUsageRepo.recordWhatsAppDispatch).toHaveBeenCalledTimes(2);
      expect(mockUsageRepo.recordWhatsAppDispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          merchantId: merchant.id,
          category: 'utility',
          estimatedCostCop: 2.95,
          notificationId: 'notif_usage_audit',
        }),
      );
    });

    it('debe registrar la alerta del 80% cuando el consumo cruza el umbral preventivo', async () => {
      (mockWhatsappClient.sendPaymentAlert as any).mockResolvedValue({
        success: true,
        messageId: 'wamid.WARNING_80_TEST',
      });

      const mockUsageRepo = {
        getMerchantUsage: vi.fn().mockResolvedValue({
          usedAlerts: 1199,
          quotaAlerts: 1500,
          planId: 'emprendedor',
          warning80SentAt: null,
        }),
        recordWhatsAppDispatch: vi.fn().mockResolvedValue(undefined),
        recordQuotaWarningSent: vi.fn().mockResolvedValue(undefined),
      };

      const customPipeline = new PaymentProcessingPipeline({
        notificationRepository: notificationRepo,
        fingerprintRepository: fingerprintRepo,
        routingService,
        whatsappClient: mockWhatsappClient,
        usageRepository: mockUsageRepo,
        nowProvider: () => now,
      });

      const notification: StoredNotificationRecord & { id: string } = {
        id: 'notif_warning_80',
        deviceId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: 'Nequi',
        rawText: '¡Plata recibida! Pedro te envió $10.000 a tu Nequi.',
        capturedAt: now - 1000,
        dispatchedAt: now - 500,
        receivedAt: now,
        latencyMs: 1000,
        isStale: false,
        status: 'RECEIVED',
      };
      notificationRepo.seed(notification);

      await customPipeline.processCapturedNotification('notif_warning_80');

      expect(mockUsageRepo.recordQuotaWarningSent).toHaveBeenCalledTimes(1);
      expect(mockUsageRepo.recordQuotaWarningSent).toHaveBeenCalledWith(merchant.id, now);
    });
  });

  describe('Despacho de Web Push en Segundo Plano (Fase 2)', () => {
    it('debe disparar broadcastToMerchant cuando una notificación es procesada exitosamente', async () => {
      vi.mocked(mockWhatsappClient.sendPaymentAlert).mockResolvedValue({
        success: true,
        messageId: 'wamid.web_push_123',
      });

      const mockPushService = {
        broadcastToMerchant: vi.fn().mockResolvedValue({ total: 1, sent: 1, failed: 0 }),
      } as any;

      const pushPipeline = new PaymentProcessingPipeline({
        notificationRepository: notificationRepo,
        fingerprintRepository: fingerprintRepo,
        routingService,
        whatsappClient: mockWhatsappClient,
        webPushService: mockPushService,
        nowProvider: () => now,
      });

      const notification: StoredNotificationRecord & { id: string } = {
        id: 'notif_web_push_test',
        deviceId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: 'Nequi',
        rawText: '¡Plata recibida! Carlos te envió $45.000 a tu Nequi.',
        capturedAt: now - 500,
        dispatchedAt: now - 200,
        receivedAt: now,
        latencyMs: 500,
        isStale: false,
        status: 'RECEIVED',
      };
      notificationRepo.seed(notification);

      const result = await pushPipeline.processCapturedNotification('notif_web_push_test');
      expect(result.status).toBe('PROCESSED');

      expect(mockPushService.broadcastToMerchant).toHaveBeenCalledTimes(1);
      const [calledMerchantId, payload] = mockPushService.broadcastToMerchant.mock.calls[0];
      expect(calledMerchantId).toBe(merchant.id);
      expect(payload.title).toContain('¡Pago Verificado');
      expect(payload.body).toContain('45.000');
      expect(payload.body).toContain('Carlos');
    });

    it('debe esperar (await) a que broadcastToMerchant termine antes de retornar del pipeline serverless', async () => {
      vi.mocked(mockWhatsappClient.sendPaymentAlert).mockResolvedValue({
        success: true,
        messageId: 'wamid.push_await_test',
      });

      let pushCompleted = false;
      const mockPushService = {
        broadcastToMerchant: vi.fn().mockImplementation(
          () =>
            new Promise((resolve) => {
              setTimeout(() => {
                pushCompleted = true;
                resolve({ total: 1, sent: 1, failed: 0 });
              }, 30);
            }),
        ),
      } as any;

      const pushPipeline = new PaymentProcessingPipeline({
        notificationRepository: notificationRepo,
        fingerprintRepository: fingerprintRepo,
        routingService,
        whatsappClient: mockWhatsappClient,
        webPushService: mockPushService,
        nowProvider: () => now,
      });

      notificationRepo.seed({
        id: 'notif_web_push_await',
        deviceId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: 'Nequi',
        rawText: 'Laura te envió $25.000 a tu Nequi.',
        capturedAt: now - 300,
        dispatchedAt: now - 100,
        receivedAt: now,
        latencyMs: 300,
        isStale: false,
        status: 'RECEIVED',
      });

      const result = await pushPipeline.processCapturedNotification('notif_web_push_await');
      expect(result.status).toBe('PROCESSED');
      expect(pushCompleted).toBe(true);
    });
  });

  describe('Protección Anti-Históricos (Capa 2: TTL máximo 30 minutos)', () => {
    it('debe descartar como IGNORED_EXPIRED pagos de ayer (> 30 min) sin enviar WhatsApp ni Web Push', async () => {
      const sendSpy = vi.spyOn(mockWhatsappClient, 'sendPaymentAlert');
      const mockPushService = {
        broadcastToMerchant: vi.fn().mockResolvedValue({ total: 1, sent: 1, failed: 0 }),
      } as any;

      const guardedPipeline = new PaymentProcessingPipeline({
        notificationRepository: notificationRepo,
        fingerprintRepository: fingerprintRepo,
        routingService,
        whatsappClient: mockWhatsappClient,
        webPushService: mockPushService,
        nowProvider: () => now,
      });

      const yesterdayAgeMs = 58_253_000; // ~16 horas atrás (caso real de reinstalación)
      notificationRepo.seed({
        id: 'notif_expired_yesterday',
        deviceId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: 'Te enviaron plata por Bre-B',
        rawText: 'Te enviaron $1.000. Entra a tu app y revisa tu saldo.',
        capturedAt: now - yesterdayAgeMs,
        dispatchedAt: now - 500,
        receivedAt: now,
        latencyMs: yesterdayAgeMs,
        isStale: true,
        status: 'RECEIVED',
      });

      const result = await guardedPipeline.processCapturedNotification('notif_expired_yesterday');
      expect(result.status).toBe('IGNORED_EXPIRED');
      expect(sendSpy).not.toHaveBeenCalled();
      expect(mockPushService.broadcastToMerchant).not.toHaveBeenCalled();

      const updated = await notificationRepo.getNotificationById('notif_expired_yesterday');
      expect(updated?.status).toBe('IGNORED_EXPIRED');
    });

    it('debe seguir procesando Stale Alerts legítimas dentro de los 30 minutos (ej. 10 min de corte Wi-Fi)', async () => {
      vi.mocked(mockWhatsappClient.sendPaymentAlert).mockResolvedValue({
        success: true,
        messageId: 'wamid.stale_10m',
      });

      const tenMinMs = 10 * 60 * 1000;
      notificationRepo.seed({
        id: 'notif_stale_10m_valid',
        deviceId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: 'Nequi',
        rawText: 'Laura Restrepo te envió 15.000, ¡lo mejor!',
        capturedAt: now - tenMinMs,
        dispatchedAt: now - 500,
        receivedAt: now,
        latencyMs: tenMinMs,
        isStale: true,
        status: 'RECEIVED',
      });

      const result = await pipeline.processCapturedNotification('notif_stale_10m_valid');
      expect(result.status).toBe('PROCESSED');
      expect(mockWhatsappClient.sendPaymentAlert).toHaveBeenCalledTimes(2);
    });
  });

  describe('Desempate y enriquecimiento de referencia oficial en duplicados multicanal', () => {
    it('debe pasar currentCreatedAt y currentReceivedAt a findRecentDuplicatePayment y enriquecer el ganador con la referencia bancaria oficial sin tocar su status', async () => {
      const cloudDeviceId = `cloud_email_${merchant.id}`;
      routingRepo.registerDeviceMerchant(cloudDeviceId, merchant);

      const winnerSms: StoredNotificationRecord & { id: string } = {
        id: 'notif_sms_winner_breb',
        deviceId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: '890806',
        rawText: 'Nequi: Tu negocio DIVANAS recibio $17.000 de MARIA ALEJANDRA NANDAR el 12/12/2026 a las 07:22 p.m. a través de Bre-B',
        capturedAt: now,
        dispatchedAt: now + 100,
        receivedAt: now + 150,
        latencyMs: 150,
        isStale: false,
        status: 'PROCESSED',
        amount: 17000,
        senderName: 'Transferencia Bre-B',
        paymentReference: 'BREB-NERBREB1',
        createdAt: '2026-12-13T00:22:59.622603+00:00',
      };

      const loserEmail: StoredNotificationRecord & { id: string } = {
        id: 'notif_email_loser_ref',
        deviceId: cloudDeviceId,
        walletPackage: 'com.nequi.inbound.email',
        rawTitle: 'Detalle de tu venta por Bre-B',
        rawText: 'Venta exitosa por $ 17.000\nMonto: $ 17.000\nPagador: Maria Alejandra Nandar\nReferencia: M24089321',
        capturedAt: now + 47,
        dispatchedAt: now + 200,
        receivedAt: now + 220,
        latencyMs: 173,
        isStale: false,
        status: 'RECEIVED',
        createdAt: '2026-12-13T00:22:59.669899+00:00',
      };

      notificationRepo.seed(winnerSms);
      notificationRepo.seed(loserEmail);

      const findDupSpy = vi.spyOn(notificationRepo, 'findRecentDuplicatePayment');

      const res = await pipeline.processCapturedNotification(loserEmail.id);
      expect(res.status).toBe('DUPLICATE_PAYMENT');

      expect(findDupSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          currentCreatedAt: loserEmail.createdAt,
          currentReceivedAt: loserEmail.receivedAt,
        }),
      );

      // El ganador debe quedar enriquecido con el nombre real y la referencia bancaria oficial M24089321, manteniendo status PROCESSED
      const updatedWinner = await notificationRepo.getNotificationById(winnerSms.id);
      expect(updatedWinner?.status).toBe('PROCESSED');
      expect(updatedWinner?.senderName).toBe('Maria Alejandra Nandar');
      expect(updatedWinner?.paymentReference).toBe('M24089321');
    });
  });

  describe('Deduplicación y control de antigüedad por fecha/hora embebida en SMS retrasados', () => {
    function buildPipelineAt(fixedNowMs: number) {
      const localMerchant: Merchant = {
        ...merchant,
        subscriptionExpiresAt: fixedNowMs + 86400000 * 30,
        createdAt: fixedNowMs - 86400000,
      };
      const localRoutingRepo = new InMemoryMerchantRoutingRepository();
      localRoutingRepo.registerDeviceMerchant(deviceId, localMerchant);
      localRoutingRepo.registerCashierRecipient(cashier1);
      localRoutingRepo.registerCashierRecipient(cashier2);

      const localRoutingService = new MerchantRoutingService({
        repository: localRoutingRepo,
        nowProvider: () => fixedNowMs,
      });

      const localPipeline = new PaymentProcessingPipeline({
        notificationRepository: notificationRepo,
        fingerprintRepository: fingerprintRepo,
        routingService: localRoutingService,
        whatsappClient: mockWhatsappClient,
        nowProvider: () => fixedNowMs,
      });

      return { localPipeline, localRoutingRepo, localMerchant };
    }

    it('marca DUPLICATE_PAYMENT antes de IGNORED_EXPIRED si el SMS 890806 tardío (+1h50m) ya fue procesado por Gmail', async () => {
      const paymentTime = Date.UTC(2026, 11, 16, 1, 50, 47); // 20:50:47 COT
      const delayedNow = Date.UTC(2026, 11, 16, 3, 40, 59); // 22:40:59 COT (+1h50m)
      const { localPipeline, localRoutingRepo, localMerchant } = buildPipelineAt(delayedNow);

      const cloudId = `cloud_email_${localMerchant.id}`;
      localRoutingRepo.registerDeviceMerchant(cloudId, localMerchant);

      notificationRepo.seed({
        id: 'sms_delayed_110m_dup',
        deviceId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: '890806',
        rawText:
          'Nequi: Tu negocio LOS 2 KRNALESLD recibio $25 de YEISON MURCIA el 15/12/2026 a las 08:50 p.m. a través de Bre-B - Vende mas con Nequi Negocios.',
        capturedAt: delayedNow - 500,
        dispatchedAt: delayedNow - 200,
        receivedAt: delayedNow - 100,
        latencyMs: 400,
        isStale: false,
        status: 'RECEIVED',
      });

      vi.spyOn(notificationRepo, 'findRecentDuplicatePayment').mockResolvedValueOnce({
        id: 'gmail_m30013309',
        deviceId: cloudId,
        capturedAt: paymentTime,
        amount: 25,
        paymentReference: 'M30013309',
        senderName: 'Yeison Murcia',
      });

      const result = await localPipeline.processCapturedNotification('sms_delayed_110m_dup');
      expect(result.status).toBe('DUPLICATE_PAYMENT');
      expect(mockWhatsappClient.sendPaymentAlert).not.toHaveBeenCalled();

      const updated = await notificationRepo.getNotificationById('sms_delayed_110m_dup');
      expect(updated?.status).toBe('DUPLICATE_PAYMENT');
      expect(updated?.paymentReference).toBe('M30013309');
    });

    it('marca IGNORED_EXPIRED si el SMS 890806 tardío (+1h50m) NO tiene pago previo en el sistema', async () => {
      const delayedNow = Date.UTC(2026, 11, 16, 3, 40, 59); // 22:40:59 COT (+1h50m respecto a 20:50)
      const { localPipeline } = buildPipelineAt(delayedNow);

      notificationRepo.seed({
        id: 'sms_delayed_110m_orphan',
        deviceId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: '890806',
        rawText:
          'Nequi: Tu negocio LOS 2 KRNALESLD recibio $25 de YEISON MURCIA el 15/12/2026 a las 08:50 p.m. a través de Bre-B - Vende mas con Nequi Negocios.',
        capturedAt: delayedNow - 500,
        dispatchedAt: delayedNow - 200,
        receivedAt: delayedNow - 100,
        latencyMs: 400,
        isStale: false,
        status: 'RECEIVED',
      });

      const result = await localPipeline.processCapturedNotification('sms_delayed_110m_orphan');
      expect(result.status).toBe('IGNORED_EXPIRED');
      expect(mockWhatsappClient.sendPaymentAlert).not.toHaveBeenCalled();
    });

    it('procesa normalmente un SMS 890806 retrasado +15 min cuando NO existe pago previo (dentro del TTL de 30 min)', async () => {
      const delayed15mNow = Date.UTC(2026, 11, 16, 2, 5, 0); // 21:05:00 COT (+15m respecto a 20:50)
      const { localPipeline } = buildPipelineAt(delayed15mNow);

      vi.mocked(mockWhatsappClient.sendPaymentAlert).mockResolvedValue({
        success: true,
        messageId: 'wamid.delayed_15m_ok',
      });

      notificationRepo.seed({
        id: 'sms_delayed_15m_valid',
        deviceId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: '890806',
        rawText:
          'Nequi: Tu negocio LOS 2 KRNALESLD recibio $25000 de YEISON MURCIA el 15/12/2026 a las 08:50 p.m. a través de Bre-B - Vende mas con Nequi Negocios.',
        capturedAt: delayed15mNow - 400,
        dispatchedAt: delayed15mNow - 200,
        receivedAt: delayed15mNow - 100,
        latencyMs: 300,
        isStale: false,
        status: 'RECEIVED',
      });

      const result = await localPipeline.processCapturedNotification('sms_delayed_15m_valid');
      expect(result.status).toBe('PROCESSED');
      expect(mockWhatsappClient.sendPaymentAlert).toHaveBeenCalledTimes(2);
    });

    it('deduplica por fingerprintRepository usando el timestamp embebido cuando dos SMS del mismo pago llegan con 15 min de diferencia', async () => {
      const firstArrival = Date.UTC(2026, 11, 16, 1, 51, 0); // 20:51:00 COT
      const secondArrival = Date.UTC(2026, 11, 16, 2, 6, 0); // 21:06:00 COT (+15m después)

      const firstEnv = buildPipelineAt(firstArrival);
      // Desactivar findRecentDuplicatePayment para validar la segunda capa (fingerprintRepository)
      vi.spyOn(notificationRepo, 'findRecentDuplicatePayment').mockResolvedValue(null);
      vi.mocked(mockWhatsappClient.sendPaymentAlert).mockResolvedValue({
        success: true,
        messageId: 'wamid.fp_embedded_ok',
      });

      notificationRepo.seed({
        id: 'sms_caja1_first',
        deviceId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: '890806',
        rawText:
          'Nequi: Tu negocio TEST recibio $21.000 de LINDA TALIA ORTIZ CATUCHE el 15/12/2026 a las 08:50 p.m. a través de Bre-B',
        capturedAt: firstArrival - 300,
        dispatchedAt: firstArrival - 150,
        receivedAt: firstArrival - 50,
        latencyMs: 250,
        isStale: false,
        status: 'RECEIVED',
      });

      const res1 = await firstEnv.localPipeline.processCapturedNotification('sms_caja1_first');
      expect(res1.status).toBe('PROCESSED');

      const secondEnv = buildPipelineAt(secondArrival);
      const caja3DeviceId = 'dev_centinela_caja_3';
      secondEnv.localRoutingRepo.registerDeviceMerchant(caja3DeviceId, secondEnv.localMerchant);

      notificationRepo.seed({
        id: 'sms_caja3_delayed_15m',
        deviceId: caja3DeviceId,
        walletPackage: 'com.nequi.MobileApp',
        rawTitle: '890806',
        rawText:
          'Notificacion Nequi: el negocio TEST recibio $21.000 de LINDA TALIA ORTIZ CATUCHE el 15/12/2026 a las 08:50 p.m. a través de Bre-B.',
        capturedAt: secondArrival - 300,
        dispatchedAt: secondArrival - 150,
        receivedAt: secondArrival - 50,
        latencyMs: 250,
        isStale: false,
        status: 'RECEIVED',
      });

      const res2 = await secondEnv.localPipeline.processCapturedNotification('sms_caja3_delayed_15m');
      expect(res2.status).toBe('DUPLICATE_PAYMENT');
      expect(mockWhatsappClient.sendPaymentAlert).toHaveBeenCalledTimes(2);
    });
  });
});
