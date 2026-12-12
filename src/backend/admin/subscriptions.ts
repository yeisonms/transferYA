import {
  evaluateEffectiveSubscriptionStatus,
  getRemainingSubscriptionDays,
  resolveSubscriptionEndsAt,
} from '../../domain/routing/billing.js';
import type { SubscriptionStatus } from '../../domain/routing/types.js';
import {
  getColombiaTodayDateString,
  recordSubscriptionPaymentFinance,
  resolveOfficialPlanPriceCop,
} from './finance.js';
import type { IAdminFinanceRepository } from './finance-types.js';
import type {
  AdminDeviceRow,
  AdminMerchantRow,
  AdminMerchantSummary,
  AdminSubscriptionActionPayload,
  IAdminSubscriptionsRepository,
} from './types.js';

function isFinanceRepository(repo: unknown): repo is IAdminFinanceRepository {
  return (
    Boolean(repo) &&
    typeof (repo as IAdminFinanceRepository).createLedgerEntry === 'function' &&
    typeof (repo as IAdminFinanceRepository).getAllSalesAgents === 'function'
  );
}

const ONLINE_HEARTBEAT_THRESHOLD_MS = 300_000; // 5 minutos

function resolveMerchantMonthlyQuota(row: AdminMerchantRow): number {
  const planId = row.plan_id || 'emprendedor';
  let baseCap = 1500;
  if (planId === 'pro') baseCap = 7500;
  else if (planId === 'negocio') baseCap = 3500;
  if (row.monthly_alerts_cap && Number(row.monthly_alerts_cap) > 0) {
    baseCap = Number(row.monthly_alerts_cap);
  }
  return baseCap + Number(row.extra_alerts_quota || 0);
}

function mapRowToSummary(
  row: AdminMerchantRow,
  devices: AdminDeviceRow[],
  nowMs: number,
  usageStats?: { alertsUsed: number; paymentsNotified: number },
): AdminMerchantSummary {
  const merchantDevices = devices.filter((d) => d.merchant_id === row.id);
  const totalDevices = merchantDevices.length;

  const onlineDevices = merchantDevices.filter((d) => {
    if (d.status !== 'ACTIVE' || !d.last_heartbeat_at) return false;
    const lastSeen = new Date(d.last_heartbeat_at).getTime();
    return nowMs - lastSeen <= ONLINE_HEARTBEAT_THRESHOLD_MS;
  }).length;

  let lastHeartbeatAt: number | null = null;
  for (const d of merchantDevices) {
    if (d.last_heartbeat_at) {
      const hb = new Date(d.last_heartbeat_at).getTime();
      if (lastHeartbeatAt === null || hb > lastHeartbeatAt) {
        lastHeartbeatAt = hb;
      }
    }
  }

  const endsAtParsed = row.subscription_ends_at
    ? new Date(row.subscription_ends_at).getTime()
    : null;
  const legacyExpiresAtParsed = row.subscription_expires_at
    ? new Date(row.subscription_expires_at).getTime()
    : null;

  const rawSubStatus = (row.subscription_status ?? 'TRIAL') as SubscriptionStatus;

  const effectiveStatus = evaluateEffectiveSubscriptionStatus(
    {
      status: (row.status ?? 'ACTIVE') as any,
      subscriptionStatus: rawSubStatus,
      subscriptionEndsAt: endsAtParsed,
      subscriptionExpiresAt: legacyExpiresAtParsed,
    },
    nowMs,
  );

  const resolvedEndsAt = resolveSubscriptionEndsAt({
    subscriptionEndsAt: endsAtParsed,
    subscriptionExpiresAt: legacyExpiresAtParsed,
  });

  const remainingDays = getRemainingSubscriptionDays(resolvedEndsAt, nowMs);

  return {
    id: row.id,
    name: row.name,
    ownerId: row.owner_id,
    status: row.status,
    planId: row.plan_id || 'emprendedor',
    subscriptionStatus: rawSubStatus,
    subscriptionEndsAt: resolvedEndsAt,
    subscriptionEndsAtIso: resolvedEndsAt ? new Date(resolvedEndsAt).toISOString() : null,
    effectiveSubscriptionStatus: effectiveStatus,
    remainingDays,
    billingPhone: row.billing_phone ?? null,
    totalDevices,
    onlineDevices,
    lastHeartbeatAt,
    monthlyAlertsUsed: Math.max(Number(row.monthly_alerts_used || 0), usageStats?.alertsUsed ?? 0),
    monthlyAlertsQuota: resolveMerchantMonthlyQuota(row),
    monthlyPaymentsNotified: usageStats?.paymentsNotified ?? 0,
    acquisitionChannel: row.acquisition_channel || 'directo',
    salesAgentId: row.sales_agent_id ?? null,
    trialWelcomeSentAt: row.trial_welcome_sent_at ? new Date(row.trial_welcome_sent_at).getTime() : null,
    trialDay5SentAt: row.trial_day5_sent_at ? new Date(row.trial_day5_sent_at).getTime() : null,
    trialDay6SentAt: row.trial_day6_sent_at ? new Date(row.trial_day6_sent_at).getTime() : null,
    trialDay7SentAt: row.trial_day7_sent_at ? new Date(row.trial_day7_sent_at).getTime() : null,
    renewalDay2SentAt: row.renewal_day2_sent_at ? new Date(row.renewal_day2_sent_at).getTime() : null,
    renewalDay1SentAt: row.renewal_day1_sent_at ? new Date(row.renewal_day1_sent_at).getTime() : null,
    createdAt: new Date(row.created_at).getTime(),
  };
}

/**
 * Lista todos los comercios registrados en TransferYA con sus estados comerciales,
 * vencimientos calculados y telemetría de cajas activas.
 */
export async function listAdminMerchants(
  repo: IAdminSubscriptionsRepository,
  nowMs: number = Date.now(),
): Promise<AdminMerchantSummary[]> {
  const [merchants, devices] = await Promise.all([
    repo.getAllMerchants(),
    repo.getAllDevices(),
  ]);

  let usageMap = new Map<string, { alertsUsed: number; paymentsNotified: number }>();
  if (typeof repo.getMonthlyWhatsAppUsageByMerchant === 'function') {
    try {
      usageMap = await repo.getMonthlyWhatsAppUsageByMerchant(nowMs, devices);
    } catch {}
  }

  return merchants
    .map((m) => mapRowToSummary(m, devices, nowMs, usageMap.get(m.id)))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Aplica una acción comercial sobre un comercio (Activar Trial, +30 Días Pro, Pausar o Reactivar)
 * y actualiza la base de datos de forma atómica.
 */
export async function applySubscriptionAction(
  repo: IAdminSubscriptionsRepository,
  payload: AdminSubscriptionActionPayload,
  nowMs: number = Date.now(),
): Promise<{
  summary: AdminMerchantSummary | null;
  message: string;
  deleted?: boolean;
  financeResult?: {
    ledgerEntryId: string;
    receivedAmountCop: number;
    discountCop: number;
    commissionCreatedAmountCop: number | null;
    commissionRatePct: number | null;
    commissionPaymentNumber: number | null;
    requiresManualAnnualCommission: boolean;
  };
}> {
  if (!payload.merchantId) {
    throw new Error('merchantId es obligatorio.');
  }

  const merchant = await repo.getMerchantById(payload.merchantId);
  if (!merchant) {
    throw new Error(`Comercio con ID ${payload.merchantId} no encontrado.`);
  }

  if (payload.action === 'DELETE_MERCHANT') {
    if (typeof repo.deleteMerchant === 'function') {
      await repo.deleteMerchant(payload.merchantId);
    }
    return {
      summary: null,
      deleted: true,
      message: `Comercio "${merchant.name}" eliminado definitivamente del sistema.`,
    };
  }

  const updates: Parameters<IAdminSubscriptionsRepository['updateMerchantSubscription']>[1] = {
    updated_at: new Date(nowMs).toISOString(),
  };

  let message = '';
  const currentEndsAtMs = resolveSubscriptionEndsAt({
    subscriptionEndsAt: merchant.subscription_ends_at
      ? new Date(merchant.subscription_ends_at).getTime()
      : null,
    subscriptionExpiresAt: merchant.subscription_expires_at
      ? new Date(merchant.subscription_expires_at).getTime()
      : null,
  });

  switch (payload.action) {
    case 'ACTIVATE_TRIAL': {
      const days = payload.days ?? 7;
      const endsAtMs = nowMs + days * 86_400_000;
      const iso = new Date(endsAtMs).toISOString();

      updates.subscription_status = 'TRIAL';
      updates.subscription_ends_at = iso;
      updates.subscription_expires_at = iso;
      updates.status = 'ACTIVE';
      message = `Período de prueba activado por ${days} días (vence el ${iso.split('T')[0]}).`;
      break;
    }

    case 'EXTEND_30_DAYS': {
      const days = payload.days ?? 30;
      const targetPlanId = payload.planId || merchant.plan_id || 'emprendedor';
      // Si la cuenta aún está vigente, extiende sumando a la fecha actual de corte.
      // Si ya venció o no tiene fecha, fija los días a partir de ahora.
      const baseMs = currentEndsAtMs && currentEndsAtMs > nowMs ? currentEndsAtMs : nowMs;
      const endsAtMs = baseMs + days * 86_400_000;
      const iso = new Date(endsAtMs).toISOString();

      updates.subscription_status = 'ACTIVE';
      updates.subscription_ends_at = iso;
      updates.subscription_expires_at = iso;
      updates.status = 'ACTIVE';
      updates.plan_id = targetPlanId;
      updates.renewal_day2_sent_at = null;
      updates.renewal_day1_sent_at = null;

      const planName =
        targetPlanId === 'pro'
          ? 'Pro Multi-Caja'
          : targetPlanId === 'negocio'
            ? 'Negocio'
            : 'Emprendedor';
      message = `Plan ${planName} extendido +${days} días con éxito (nuevo vencimiento: ${iso.split('T')[0]}).`;
      break;
    }

    case 'ADJUST_SUBSCRIPTION_DAYS': {
      const MS_PER_DAY = 86_400_000;
      if (payload.days === undefined || payload.days === null) {
        throw new Error('Debes indicar la cantidad de días para el ajuste manual.');
      }
      const parsedDays = Number(payload.days);
      if (!Number.isFinite(parsedDays)) {
        throw new Error('La cantidad de días debe ser un número válido.');
      }
      const days = Math.trunc(parsedDays);
      if (Math.abs(days) > 3650) {
        throw new Error('El ajuste manual máximo permitido es de 3650 días.');
      }

      const mode = payload.adjustMode ?? 'SET_REMAINING_DAYS';
      const resolveTargetStatus = (): SubscriptionStatus => {
        if (
          payload.targetSubscriptionStatus === 'TRIAL' ||
          payload.targetSubscriptionStatus === 'ACTIVE'
        ) {
          return payload.targetSubscriptionStatus;
        }
        return merchant.subscription_status === 'TRIAL' ? 'TRIAL' : 'ACTIVE';
      };

      let endsAtMs: number;
      if (mode === 'SET_REMAINING_DAYS') {
        if (days < 0) {
          throw new Error(
            'Para fijar días restantes exactos debes ingresar 0 o un número positivo. Usa modo delta (+/-) para restar días.',
          );
        }
        if (days === 0 || payload.targetSubscriptionStatus === 'PAST_DUE') {
          endsAtMs = nowMs - 1000;
          updates.subscription_status = 'PAST_DUE';
          updates.status = merchant.status === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE';
        } else {
          endsAtMs = nowMs + days * MS_PER_DAY;
          updates.subscription_status = resolveTargetStatus();
          updates.status = 'ACTIVE';
        }
      } else if (mode === 'ADD_DELTA_DAYS') {
        const baseMs =
          currentEndsAtMs && currentEndsAtMs > nowMs ? currentEndsAtMs : nowMs;
        const candidateEndsAtMs = baseMs + days * MS_PER_DAY;
        if (candidateEndsAtMs <= nowMs || payload.targetSubscriptionStatus === 'PAST_DUE') {
          endsAtMs = Math.min(candidateEndsAtMs, nowMs - 1000);
          updates.subscription_status = 'PAST_DUE';
          updates.status = merchant.status === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE';
        } else {
          endsAtMs = candidateEndsAtMs;
          updates.subscription_status = resolveTargetStatus();
          updates.status = 'ACTIVE';
        }
      } else {
        throw new Error(`Modo de ajuste manual no soportado: ${String(mode)}`);
      }

      const iso = new Date(endsAtMs).toISOString();
      updates.subscription_ends_at = iso;
      updates.subscription_expires_at = iso;
      if (payload.planId) {
        updates.plan_id = payload.planId;
      }
      if (endsAtMs > nowMs + 2 * MS_PER_DAY) {
        updates.renewal_day2_sent_at = null;
        updates.renewal_day1_sent_at = null;
      }

      const newRemaining = getRemainingSubscriptionDays(endsAtMs, nowMs);
      if (newRemaining <= 0) {
        message =
          'Vigencia ajustada manualmente: suscripción marcada como vencida (0 días restantes).';
      } else {
        const statusLabel = updates.subscription_status === 'TRIAL' ? 'TRIAL' : 'PRO ACTIVO';
        message = `Vigencia ajustada manualmente a ${newRemaining} días restantes (${statusLabel}, corte: ${iso.split('T')[0]}).`;
      }
      break;
    }

    case 'CHANGE_PLAN': {
      const targetPlanId = payload.planId || 'emprendedor';
      updates.plan_id = targetPlanId;
      const planName =
        targetPlanId === 'pro'
          ? 'Pro Multi-Caja'
          : targetPlanId === 'negocio'
            ? 'Negocio'
            : 'Emprendedor';
      message = `Plan actualizado a ${planName} con éxito.`;
      break;
    }

    case 'PAUSE': {
      updates.subscription_status = 'SUSPENDED';
      updates.status = 'SUSPENDED';
      message = 'Comercio pausado administrativamente (Kill Switch activo).';
      break;
    }

    case 'RESUME': {
      updates.status = 'ACTIVE';
      if (currentEndsAtMs && currentEndsAtMs > nowMs) {
        updates.subscription_status = 'ACTIVE';
        message = 'Comercio reactivado con plan vigente.';
      } else {
        updates.subscription_status = 'PAST_DUE';
        message = 'Comercio reanudado pero su período está vencido (requiere renovación).';
      }
      break;
    }

    case 'UPDATE_BILLING_PHONE': {
      message = 'Teléfono de cobro actualizado correctamente.';
      break;
    }

    case 'ASSIGN_MERCHANT_ATTRIBUTION': {
      const channel = (payload.acquisitionChannel || (payload.salesAgentId ? 'comisionista' : 'directo')).trim();
      updates.acquisition_channel = channel;
      updates.sales_agent_id = payload.salesAgentId || null;
      message = payload.salesAgentId
        ? `Atribución actualizada (canal: ${channel}, comisionista asignado).`
        : `Atribución actualizada (canal: ${channel}, sin comisionista).`;
      break;
    }

    case 'APPROVE_INVOICE': {
      const days = payload.days ?? 30;
      const targetPlanId = payload.planId || merchant.plan_id || 'emprendedor';
      const ref = payload.referenceCode?.trim() || '';

      if (ref && typeof repo.updateInvoiceStatusByReference === 'function') {
        try {
          await repo.updateInvoiceStatusByReference(ref, 'PAID', nowMs);
        } catch (e) {
          console.warn('[AdminSubscriptions] Error marcando factura como PAID:', e);
        }
      }

      // Extender suscripción al comercio (+30 días acumulativos)
      const baseMs = currentEndsAtMs && currentEndsAtMs > nowMs ? currentEndsAtMs : nowMs;
      const endsAtMs = baseMs + days * 86_400_000;
      const iso = new Date(endsAtMs).toISOString();

      updates.subscription_status = 'ACTIVE';
      updates.subscription_ends_at = iso;
      updates.subscription_expires_at = iso;
      updates.status = 'ACTIVE';
      updates.plan_id = targetPlanId;
      updates.renewal_day2_sent_at = null;
      updates.renewal_day1_sent_at = null;

      const planName =
        targetPlanId === 'pro'
          ? 'Pro Multi-Caja'
          : targetPlanId === 'negocio'
            ? 'Negocio'
            : 'Emprendedor';
      message = ref
        ? `Factura ${ref} aprobada con éxito. Plan ${planName} extendido +${days} días (nuevo corte: ${iso.split('T')[0]}).`
        : `Pago aprobado. Plan ${planName} extendido +${days} días con éxito.`;
      break;
    }

    default:
      throw new Error(`Acción administrativa no soportada: ${(payload as any).action}`);
  }

  if (payload.billingPhone !== undefined) {
    const raw = payload.billingPhone.trim();
    if (raw === '') {
      updates.billing_phone = undefined;
    } else {
      let formatted = raw.replace(/[^\d+]/g, '');
      if (!formatted.startsWith('+')) {
        formatted = `+${formatted}`;
      }
      updates.billing_phone = formatted;
    }
  }

  if (
    (payload.action === 'EXTEND_30_DAYS' || payload.action === 'APPROVE_INVOICE') &&
    (payload.salesAgentId !== undefined || payload.acquisitionChannel !== undefined)
  ) {
    if (payload.salesAgentId !== undefined) {
      updates.sales_agent_id = payload.salesAgentId || null;
    }
    if (payload.acquisitionChannel !== undefined) {
      updates.acquisition_channel =
        payload.acquisitionChannel || (payload.salesAgentId ? 'comisionista' : 'directo');
    }
  }

  const updatedRow = await repo.updateMerchantSubscription(payload.merchantId, updates);
  if (!updatedRow) {
    throw new Error('No se pudo actualizar el comercio en Supabase.');
  }

  let financeResult:
    | {
        ledgerEntryId: string;
        receivedAmountCop: number;
        discountCop: number;
        commissionCreatedAmountCop: number | null;
        commissionRatePct: number | null;
        commissionPaymentNumber: number | null;
        requiresManualAnnualCommission: boolean;
      }
    | undefined;

  if (
    (payload.action === 'EXTEND_30_DAYS' || payload.action === 'APPROVE_INVOICE') &&
    payload.recordFinance &&
    isFinanceRepository(repo)
  ) {
    const days = payload.days ?? 30;
    const targetPlanId = payload.planId || updatedRow.plan_id || merchant.plan_id || 'emprendedor';
    const billingCycle: 'monthly' | 'annual' | 'addon' =
      payload.billingCycle || (days >= 365 ? 'annual' : 'monthly');
    const officialPrice = resolveOfficialPlanPriceCop(targetPlanId, billingCycle === 'annual' ? 'annual' : 'monthly', days);
    const listPriceCop =
      payload.listPriceCop !== undefined && payload.listPriceCop >= 0
        ? Math.round(payload.listPriceCop)
        : officialPrice;
    const receivedAmountCop =
      payload.receivedAmountCop !== undefined && payload.receivedAmountCop >= 0
        ? Math.round(payload.receivedAmountCop)
        : Math.max(0, listPriceCop - Math.round(payload.discountCop ?? 0));
    const discountCop =
      payload.discountCop !== undefined && payload.discountCop >= 0
        ? Math.round(payload.discountCop)
        : Math.max(0, listPriceCop - receivedAmountCop);
    const effectiveAgentId =
      payload.salesAgentId !== undefined
        ? payload.salesAgentId
        : (updatedRow.sales_agent_id ?? merchant.sales_agent_id ?? null);

    const recorded = await recordSubscriptionPaymentFinance(repo, {
      merchantId: updatedRow.id,
      merchantName: updatedRow.name,
      planId: targetPlanId,
      billingCycle,
      listPriceCop,
      discountCop,
      receivedAmountCop,
      commissionBaseCop: payload.commissionBaseCop,
      paymentMethod: payload.paymentMethod || 'nequi',
      entryDate: payload.paymentDate || getColombiaTodayDateString(nowMs),
      invoiceReference: payload.referenceCode || null,
      salesAgentId: effectiveAgentId,
      notes: payload.financeNotes || null,
      nowMs,
    });

    financeResult = {
      ledgerEntryId: recorded.ledgerEntry.id,
      receivedAmountCop: recorded.ledgerEntry.amountCop,
      discountCop: recorded.ledgerEntry.discountCop,
      commissionCreatedAmountCop: recorded.commissionCreated?.commissionAmountCop ?? null,
      commissionRatePct: recorded.commissionCreated?.ratePct ?? null,
      commissionPaymentNumber: recorded.commissionCreated?.paymentNumber ?? null,
      requiresManualAnnualCommission: recorded.requiresManualAnnualCommission,
    };

    if (recorded.commissionCreated) {
      message += ` Contabilidad: +$${receivedAmountCop.toLocaleString('es-CO')} (Comisión #${recorded.commissionCreated.paymentNumber} ${recorded.commissionCreated.ratePct}%: $${recorded.commissionCreated.commissionAmountCop.toLocaleString('es-CO')}).`;
    } else if (recorded.requiresManualAnnualCommission) {
      message += ` Contabilidad: +$${receivedAmountCop.toLocaleString('es-CO')} (Plan Anual: registra la comisión manual en la pestaña Comisionistas).`;
    } else {
      message += ` Contabilidad: +$${receivedAmountCop.toLocaleString('es-CO')} registrado.`;
    }
  }

  const allDevices = await repo.getAllDevices();
  let usageStats: { alertsUsed: number; paymentsNotified: number } | undefined;
  if (typeof repo.getMonthlyWhatsAppUsageByMerchant === 'function') {
    try {
      const usageMap = await repo.getMonthlyWhatsAppUsageByMerchant(nowMs, allDevices);
      usageStats = usageMap.get(updatedRow.id);
    } catch {}
  }
  const summary = mapRowToSummary(updatedRow, allDevices, nowMs, usageStats);

  return { summary, message, ...(financeResult ? { financeResult } : {}) };
}
