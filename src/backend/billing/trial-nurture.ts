import { getPlanById } from '../../config/plans.js';
import { normalizePhoneNumberE164 } from '../../domain/routing/phone-utils.js';
import {
  getRemainingSubscriptionDays,
  resolveSubscriptionEndsAt,
} from '../../domain/routing/billing.js';
import type { Merchant } from '../../domain/routing/types.js';
import type { IWhatsAppCloudApiClient } from '../../whatsapp/types.js';

export type TrialNoticeStep = 'WELCOME' | 'DAY_5' | 'DAY_6' | 'DAY_7';
export type RenewalReminderStep = 'DAY_2' | 'DAY_1';

export interface ITrialNurtureRepository {
  findMerchantById?(merchantId: string): Promise<Merchant | null>;
  getMerchantById?(merchantId: string): Promise<any>;
  getTrialMerchants(): Promise<Merchant[]>;
  getActiveMerchants?(): Promise<Merchant[]>;
  recordTrialNoticeSent(
    merchantId: string,
    noticeType: TrialNoticeStep,
    timestampIso?: string,
  ): Promise<void>;
  recordRenewalNoticeSent?(
    merchantId: string,
    noticeType: RenewalReminderStep,
    timestampIso?: string,
  ): Promise<void>;
  getPendingInvoiceForMerchant?(merchantId: string): Promise<{ reference_code: string; amount_cop?: number } | null>;
  createInvoice?(input: {
    merchantId: string;
    amountCop?: number;
    status?: 'PENDING' | 'PAID';
    itemType?: 'plan_subscription' | 'addon_alerts' | 'addon_cashier';
    itemDescription?: string;
    expiresAt?: string;
  }): Promise<{ reference_code: string }>;
}

export interface TrialNurtureDependencies {
  repository: ITrialNurtureRepository;
  whatsappClient: IWhatsAppCloudApiClient;
  nowProvider?: () => number;
}

/**
 * Servicio de nutrición, bienvenida y retención preventiva para comercios en período de prueba gratuito (Trial).
 *
 * Flujo de acompañamiento comercial:
 * - Día 1: Mensaje de bienvenida y confirmación de que la caja está protegida.
 * - Día 5: Recordatorio preventivo suave (faltan ~2 días para el corte).
 * - Día 6: Comparativa de planes (Emprendedor $29.900 / Negocio $49.900 / Pro $89.900).
 * - Día 7: Aviso de último día de prueba para asegurar renovación antes del corte.
 * - Día 8+: Corte automático (Kill Switch) en orchestrator.ts al detectar cobros con suscripción vencida.
 */
export class TrialNurtureService {
  private readonly nowProvider: () => number;

  constructor(private readonly deps: TrialNurtureDependencies) {
    this.nowProvider = deps.nowProvider ?? (() => Date.now());
  }

  private async resolveMerchant(merchantId: string): Promise<any | null> {
    if (this.deps.repository.findMerchantById) {
      return this.deps.repository.findMerchantById(merchantId);
    }
    if (this.deps.repository.getMerchantById) {
      return this.deps.repository.getMerchantById(merchantId);
    }
    return null;
  }

  /**
   * Envía mensaje de bienvenida al dueño al registrar WhatsApp o vincular su primera caja durante el Trial (Día 1).
   */
  async sendWelcomeIfEligible(merchantId: string): Promise<boolean> {
    try {
      const merchant = await this.resolveMerchant(merchantId);
      if (!merchant) return false;
      const billingPhone = (merchant as any).billingPhone || (merchant as any).billing_phone;
      const trialWelcomeSentAt =
        (merchant as any).trialWelcomeSentAt || (merchant as any).trial_welcome_sent_at;
      const subStatus = (merchant as any).subscriptionStatus || (merchant as any).subscription_status;
      if (subStatus && subStatus !== 'TRIAL') return false;
      if (!billingPhone || trialWelcomeSentAt) return false;

      const ownerPhone = normalizePhoneNumberE164(billingPhone);
      const res = await this.deps.whatsappClient.sendTrialWelcome(ownerPhone, {
        storeName: merchant.name,
        trialDays: 7,
      });

      if (res.success && res.deliveryMode !== 'text_fallback') {
        await this.deps.repository.recordTrialNoticeSent(
          merchantId,
          'WELCOME',
          new Date(this.nowProvider()).toISOString(),
        );
        return true;
      }
      if (res.success && res.deliveryMode === 'text_fallback') {
        console.warn('Bienvenida Trial enviada solo como texto libre (falta plantilla aprobada en Meta):', res.templateError);
        return false;
      }
      console.warn('Meta WhatsApp rechazó bienvenida Trial:', res);
    } catch (err) {
      console.error('Error enviando bienvenida de trial a WhatsApp:', err);
    }
    return false;
  }

  /**
   * Evalúa un comercio específico en Trial y envía el recordatorio correspondiente (Día 5, Día 6 Planes o Día 7).
   */
  async evaluateMerchantTrial(
    merchant: Merchant,
  ): Promise<{ sent: boolean; step?: 'DAY_5' | 'DAY_6' | 'DAY_7' }> {
    if (merchant.subscriptionStatus !== 'TRIAL') {
      return { sent: false };
    }
    if (!merchant.billingPhone) {
      return { sent: false };
    }

    const now = this.nowProvider();
    const endsAtMs = resolveSubscriptionEndsAt(merchant);
    if (!endsAtMs || endsAtMs <= now) {
      // Ya expiró; el Kill Switch en el orquestador maneja este estado
      return { sent: false };
    }

    const remainingMs = endsAtMs - now;
    const remainingHours = remainingMs / 3600_000;
    const daysRemaining = getRemainingSubscriptionDays(endsAtMs, now);
    let ownerPhone: string;
    try {
      ownerPhone = normalizePhoneNumberE164(merchant.billingPhone);
    } catch {
      return { sent: false };
    }

    // Caso 1: Día 5 (quedan entre 24h y 60h para el corte)
    if (remainingHours > 24 && remainingHours <= 60 && !merchant.trialDay5SentAt) {
      try {
        const res = await this.deps.whatsappClient.sendTrialReminder(ownerPhone, {
          storeName: merchant.name,
          daysRemaining: Math.max(2, daysRemaining),
          minPriceCop: 29900,
          step: 'DAY_5',
        });
        if (res.success && res.deliveryMode !== 'text_fallback') {
          await this.deps.repository.recordTrialNoticeSent(
            merchant.id,
            'DAY_5',
            new Date(now).toISOString(),
          );
          return { sent: true, step: 'DAY_5' };
        }
      } catch (err) {
        console.error('Error enviando recordatorio Día 5:', err);
      }
    }

    // Caso 2: Día 6 con planes (quedan entre 12h y 36h, cuando ya recibió Día 5 o está en penúltima jornada)
    if (
      remainingHours > 12 &&
      remainingHours <= 36 &&
      !merchant.trialDay6SentAt
    ) {
      try {
        const res = await this.deps.whatsappClient.sendTrialReminder(ownerPhone, {
          storeName: merchant.name,
          daysRemaining: 1,
          minPriceCop: 29900,
          step: 'DAY_6',
        });
        if (res.success && res.deliveryMode !== 'text_fallback') {
          await this.deps.repository.recordTrialNoticeSent(
            merchant.id,
            'DAY_6',
            new Date(now).toISOString(),
          );
          return { sent: true, step: 'DAY_6' };
        }
      } catch (err) {
        console.error('Error enviando recordatorio Día 6 (Planes):', err);
      }
    }

    // Caso 3: Día 7 / Último día (quedan <= 12h o <= 24h si ya recibió Día 6)
    const eligibleForDay7 =
      remainingHours > 0 &&
      (remainingHours <= 12 || (remainingHours <= 24 && Boolean(merchant.trialDay6SentAt)));

    if (eligibleForDay7 && !merchant.trialDay7SentAt) {
      try {
        const res = await this.deps.whatsappClient.sendTrialReminder(ownerPhone, {
          storeName: merchant.name,
          daysRemaining,
          minPriceCop: 29900,
          step: 'DAY_7',
        });
        if (res.success && res.deliveryMode !== 'text_fallback') {
          await this.deps.repository.recordTrialNoticeSent(
            merchant.id,
            'DAY_7',
            new Date(now).toISOString(),
          );
          return { sent: true, step: 'DAY_7' };
        }
      } catch (err) {
        console.error('Error enviando recordatorio Día 7:', err);
      }
    }

    return { sent: false };
  }

  /**
   * Permite a Super-Admin disparar/probar manualmente cualquier paso del seguimiento Trial
   * y obtener el diagnóstico exacto de Meta WhatsApp Cloud API.
   */
  async dispatchManualTrialNotice(
    merchantId: string,
    requestedStep: TrialNoticeStep | 'AUTO' = 'WELCOME',
  ): Promise<{
    sent: boolean;
    step: TrialNoticeStep;
    phone: string;
    messageId?: string;
    usedTextFallback?: boolean;
    templateError?: string;
    errorDetails?: string;
  }> {
    const merchant = await this.resolveMerchant(merchantId);
    if (!merchant) {
      throw new Error(`Comercio ${merchantId} no encontrado.`);
    }
    const rawPhone = (merchant as any).billingPhone || (merchant as any).billing_phone;
    if (!rawPhone) {
      throw new Error('Este comercio no tiene un número WhatsApp de cobro (billing_phone) configurado.');
    }

    const ownerPhone = normalizePhoneNumberE164(rawPhone);
    const now = this.nowProvider();
    const endsAtMs = resolveSubscriptionEndsAt({
      subscriptionEndsAt: (merchant as any).subscriptionEndsAt ?? ((merchant as any).subscription_ends_at ? new Date((merchant as any).subscription_ends_at).getTime() : null),
      subscriptionExpiresAt: (merchant as any).subscriptionExpiresAt ?? ((merchant as any).subscription_expires_at ? new Date((merchant as any).subscription_expires_at).getTime() : null),
    });
    const daysRemaining = getRemainingSubscriptionDays(endsAtMs, now);

    let step: TrialNoticeStep = requestedStep === 'AUTO' ? 'WELCOME' : requestedStep;
    if (requestedStep === 'AUTO') {
      if (!(merchant as any).trialWelcomeSentAt && !(merchant as any).trial_welcome_sent_at) step = 'WELCOME';
      else if (!(merchant as any).trialDay5SentAt && !(merchant as any).trial_day5_sent_at) step = 'DAY_5';
      else if (!(merchant as any).trialDay6SentAt && !(merchant as any).trial_day6_sent_at) step = 'DAY_6';
      else step = 'DAY_7';
    }

    const res =
      step === 'WELCOME'
        ? await this.deps.whatsappClient.sendTrialWelcome(ownerPhone, {
            storeName: merchant.name,
            trialDays: 7,
          })
        : await this.deps.whatsappClient.sendTrialReminder(ownerPhone, {
            storeName: merchant.name,
            daysRemaining: step === 'DAY_5' ? Math.max(2, daysRemaining || 2) : step === 'DAY_6' ? 1 : Math.min(1, daysRemaining),
            minPriceCop: 29900,
            step,
          });

    if (res.success) {
      const usedTextFallback = res.deliveryMode === 'text_fallback';
      if (!usedTextFallback) {
        await this.deps.repository.recordTrialNoticeSent(
          merchantId,
          step,
          new Date(now).toISOString(),
        );
      }
      return {
        sent: true,
        step,
        phone: ownerPhone,
        messageId: res.messageId,
        usedTextFallback,
        templateError: res.templateError,
      };
    }

    return {
      sent: false,
      step,
      phone: ownerPhone,
      errorDetails: `${res.error || 'WHATSAPP_SEND_FAILED'}${res.details ? `: ${res.details}` : ''}`,
    };
  }

  /**
   * Evalúa todos los comercios activos en Trial (para ser ejecutado por Cron diario).
   */
  async evaluateAllTrialMerchants(): Promise<{
    processed: number;
    sentDay5: number;
    sentDay6: number;
    sentDay7: number;
  }> {
    const merchants = await this.deps.repository.getTrialMerchants();
    let sentDay5 = 0;
    let sentDay6 = 0;
    let sentDay7 = 0;

    for (const merchant of merchants) {
      const res = await this.evaluateMerchantTrial(merchant);
      if (res.sent) {
        if (res.step === 'DAY_5') sentDay5++;
        if (res.step === 'DAY_6') sentDay6++;
        if (res.step === 'DAY_7') sentDay7++;
      }
    }

    return {
      processed: merchants.length,
      sentDay5,
      sentDay6,
      sentDay7,
    };
  }

  private formatColombiaShortDate(epochMs: number): string {
    const bogota = new Date(epochMs - 5 * 3600_000);
    const months = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
    const day = String(bogota.getUTCDate()).padStart(2, '0');
    const month = months[bogota.getUTCMonth()] || '';
    return `${day} ${month}`;
  }

  private isRenewalSentForCurrentCycle(sentAtMs: number | null | undefined, endsAtMs: number): boolean {
    if (!sentAtMs) return false;
    // Si fue enviado hace más de 10 días respecto al corte actual, pertenece a un ciclo anterior
    return endsAtMs - sentAtMs <= 10 * 86_400_000;
  }

  private async resolveOrCreatePendingRenewalReference(
    merchantId: string,
    planName: string,
    amountCop: number,
    endsAtMs: number,
  ): Promise<string | undefined> {
    try {
      if (this.deps.repository.getPendingInvoiceForMerchant) {
        const existing = await this.deps.repository.getPendingInvoiceForMerchant(merchantId);
        if (existing?.reference_code) {
          return existing.reference_code;
        }
      }
      if (this.deps.repository.createInvoice) {
        const created = await this.deps.repository.createInvoice({
          merchantId,
          amountCop,
          status: 'PENDING',
          itemType: 'plan_subscription',
          itemDescription: `Renovación Plan ${planName} (Recordatorio automático)`,
          expiresAt: new Date(endsAtMs + 5 * 86_400_000).toISOString(),
        });
        return created?.reference_code;
      }
    } catch (err) {
      console.warn('Advertencia generando pre-factura de renovación:', err);
    }
    return undefined;
  }

  /**
   * Evalúa un comercio con suscripción paga ACTIVE y envía aviso preventivo
   * 2 días antes (DAY_2) o 1 día antes / víspera (DAY_1).
   */
  async evaluateMerchantRenewal(
    merchant: Merchant,
  ): Promise<{ sent: boolean; step?: RenewalReminderStep }> {
    if (merchant.subscriptionStatus !== 'ACTIVE' || merchant.status !== 'ACTIVE') {
      return { sent: false };
    }
    if (!merchant.billingPhone || typeof this.deps.whatsappClient.sendRenewalReminder !== 'function') {
      return { sent: false };
    }

    const now = this.nowProvider();
    const endsAtMs = resolveSubscriptionEndsAt(merchant);
    if (!endsAtMs || endsAtMs <= now) {
      return { sent: false };
    }

    const remainingHours = (endsAtMs - now) / 3600_000;
    if (remainingHours > 60) {
      return { sent: false };
    }

    let ownerPhone: string;
    try {
      ownerPhone = normalizePhoneNumberE164(merchant.billingPhone);
    } catch {
      return { sent: false };
    }

    const plan = getPlanById(merchant.planId) || getPlanById('emprendedor')!;
    const planName = plan.name.startsWith('Plan ') ? plan.name : `Plan ${plan.name}`;
    const amountCop = plan.priceMonthlyCop;
    const dueDateLabel = this.formatColombiaShortDate(endsAtMs);

    // 1. Aviso 2 días antes (entre 24h y 60h del corte)
    if (
      remainingHours > 24 &&
      remainingHours <= 60 &&
      !this.isRenewalSentForCurrentCycle(merchant.renewalDay2SentAt, endsAtMs)
    ) {
      const referenceCode = await this.resolveOrCreatePendingRenewalReference(
        merchant.id,
        plan.name,
        amountCop,
        endsAtMs,
      );
      try {
        const res = await this.deps.whatsappClient.sendRenewalReminder(ownerPhone, {
          storeName: merchant.name,
          planName,
          amountCop,
          daysRemaining: Math.max(2, getRemainingSubscriptionDays(endsAtMs, now)),
          dueDateLabel,
          referenceCode,
        });
        if (res.success && res.deliveryMode !== 'text_fallback') {
          if (this.deps.repository.recordRenewalNoticeSent) {
            await this.deps.repository.recordRenewalNoticeSent(
              merchant.id,
              'DAY_2',
              new Date(now).toISOString(),
            );
          }
          return { sent: true, step: 'DAY_2' };
        }
      } catch (err) {
        console.error('Error enviando recordatorio de renovación -2 días:', err);
      }
    }

    // 2. Aviso 1 día antes / último día (<= 24h del corte)
    if (
      remainingHours > 0 &&
      remainingHours <= 24 &&
      !this.isRenewalSentForCurrentCycle(merchant.renewalDay1SentAt, endsAtMs)
    ) {
      const referenceCode = await this.resolveOrCreatePendingRenewalReference(
        merchant.id,
        plan.name,
        amountCop,
        endsAtMs,
      );
      try {
        const res = await this.deps.whatsappClient.sendRenewalReminder(ownerPhone, {
          storeName: merchant.name,
          planName,
          amountCop,
          daysRemaining: 1,
          dueDateLabel,
          referenceCode,
        });
        if (res.success && res.deliveryMode !== 'text_fallback') {
          if (this.deps.repository.recordRenewalNoticeSent) {
            await this.deps.repository.recordRenewalNoticeSent(
              merchant.id,
              'DAY_1',
              new Date(now).toISOString(),
            );
          }
          return { sent: true, step: 'DAY_1' };
        }
      } catch (err) {
        console.error('Error enviando recordatorio de renovación -1 día:', err);
      }
    }

    return { sent: false };
  }

  /**
   * Evalúa todos los comercios pagos ACTIVE para avisarles 2 días o 1 día antes del vencimiento.
   */
  async evaluateAllActiveRenewals(): Promise<{
    processed: number;
    sentDay2: number;
    sentDay1: number;
  }> {
    if (typeof this.deps.repository.getActiveMerchants !== 'function') {
      return { processed: 0, sentDay2: 0, sentDay1: 0 };
    }
    const merchants = await this.deps.repository.getActiveMerchants();
    let sentDay2 = 0;
    let sentDay1 = 0;

    for (const merchant of merchants) {
      const res = await this.evaluateMerchantRenewal(merchant);
      if (res.sent) {
        if (res.step === 'DAY_2') sentDay2++;
        if (res.step === 'DAY_1') sentDay1++;
      }
    }

    return {
      processed: merchants.length,
      sentDay2,
      sentDay1,
    };
  }

  /**
   * Permite a Super-Admin disparar/probar manualmente el recordatorio de renovación (-2d o -1d)
   * y obtener el diagnóstico exacto de Meta WhatsApp.
   */
  async dispatchManualRenewalNotice(
    merchantId: string,
    requestedStep: RenewalReminderStep | 'AUTO' = 'AUTO',
  ): Promise<{
    sent: boolean;
    step: RenewalReminderStep;
    phone: string;
    referenceCode?: string;
    messageId?: string;
    usedTextFallback?: boolean;
    templateError?: string;
    errorDetails?: string;
  }> {
    const merchant = await this.resolveMerchant(merchantId);
    if (!merchant) {
      throw new Error(`Comercio ${merchantId} no encontrado.`);
    }
    const rawPhone = (merchant as any).billingPhone || (merchant as any).billing_phone;
    if (!rawPhone) {
      throw new Error('Este comercio no tiene un número WhatsApp de cobro (billing_phone) configurado.');
    }
    if (typeof this.deps.whatsappClient.sendRenewalReminder !== 'function') {
      throw new Error('El cliente WhatsApp actual no soporta sendRenewalReminder.');
    }

    const ownerPhone = normalizePhoneNumberE164(rawPhone);
    const now = this.nowProvider();
    const endsAtMs =
      resolveSubscriptionEndsAt({
        subscriptionEndsAt:
          (merchant as any).subscriptionEndsAt ??
          ((merchant as any).subscription_ends_at
            ? new Date((merchant as any).subscription_ends_at).getTime()
            : null),
        subscriptionExpiresAt:
          (merchant as any).subscriptionExpiresAt ??
          ((merchant as any).subscription_expires_at
            ? new Date((merchant as any).subscription_expires_at).getTime()
            : null),
      }) || now + 2 * 86_400_000;

    let step: RenewalReminderStep = requestedStep === 'AUTO' ? 'DAY_2' : requestedStep;
    if (requestedStep === 'AUTO') {
      const d2 = (merchant as any).renewalDay2SentAt ?? (merchant as any).renewal_day2_sent_at;
      const d2Time = typeof d2 === 'string' ? new Date(d2).getTime() : d2;
      if (!this.isRenewalSentForCurrentCycle(d2Time, endsAtMs)) {
        step = 'DAY_2';
      } else {
        step = 'DAY_1';
      }
    }

    const planId = (merchant as any).planId ?? (merchant as any).plan_id;
    const plan = getPlanById(planId) || getPlanById('emprendedor')!;
    const planName = plan.name.startsWith('Plan ') ? plan.name : `Plan ${plan.name}`;
    const amountCop = plan.priceMonthlyCop;
    const dueDateLabel = this.formatColombiaShortDate(endsAtMs);
    const referenceCode = await this.resolveOrCreatePendingRenewalReference(
      merchantId,
      plan.name,
      amountCop,
      endsAtMs,
    );

    const res = await this.deps.whatsappClient.sendRenewalReminder(ownerPhone, {
      storeName: merchant.name,
      planName,
      amountCop,
      daysRemaining: step === 'DAY_2' ? 2 : 1,
      dueDateLabel,
      referenceCode,
    });

    if (res.success) {
      const usedTextFallback = res.deliveryMode === 'text_fallback';
      if (!usedTextFallback && this.deps.repository.recordRenewalNoticeSent) {
        await this.deps.repository.recordRenewalNoticeSent(
          merchantId,
          step,
          new Date(now).toISOString(),
        );
      }
      return {
        sent: true,
        step,
        phone: ownerPhone,
        referenceCode,
        messageId: res.messageId,
        usedTextFallback,
        templateError: res.templateError,
      };
    }

    return {
      sent: false,
      step,
      phone: ownerPhone,
      referenceCode,
      errorDetails: `${res.error || 'WHATSAPP_SEND_FAILED'}${res.details ? `: ${res.details}` : ''}`,
    };
  }
}
