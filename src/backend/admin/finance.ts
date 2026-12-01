import { getPlanById } from '../../config/plans.js';
import type {
  AgentFinanceSummary,
  CommissionRecord,
  FinanceDashboardSummary,
  IAdminFinanceRepository,
  LedgerEntryRecord,
  SalesAgentRecord,
} from './finance-types.js';
import type { AdminMerchantRow } from './types.js';

export function getColombiaTodayDateString(nowMs: number = Date.now()): string {
  const bogotaDate = new Date(nowMs - 5 * 3600_000);
  return bogotaDate.toISOString().slice(0, 10);
}

/**
 * Retorna el precio oficial de lista en COP según plan y ciclo de facturación.
 */
export function resolveOfficialPlanPriceCop(
  planId: string | null | undefined,
  billingCycle: 'monthly' | 'annual' = 'monthly',
  days: number = 30,
): number {
  const plan = getPlanById(planId) || getPlanById('emprendedor')!;
  if (billingCycle === 'annual' || days >= 365) {
    return plan.priceAnnualCop;
  }
  if (days <= 0) return 0;
  const months = Math.max(1, Math.round(days / 30));
  return plan.priceMonthlyCop * months;
}

export interface CommissionEvaluationResult {
  eligible: boolean;
  reason?: 'NO_AGENT' | 'ADDON_EXCLUDED' | 'ANNUAL_MANUAL' | 'ZERO_AMOUNT' | 'PAST_SECOND_PAYMENT';
  requiresManualCommission?: boolean;
  paymentNumber?: number;
  ratePct?: number;
  baseAmountCop?: number;
  commissionAmountCop?: number;
}

/**
 * Regla de negocio de comisiones TransferYA:
 * - Solo aplica a suscripciones mensuales pagas cuando hay comisionista asignado.
 * - 1.er pago mensual acreditado: 70% del valor del plan.
 * - 2.do pago mensual acreditado: 30% del valor del plan.
 * - 3.er pago en adelante: 0%.
 * - Planes anuales: la comisión es diferente y manual.
 * - Add-ons (alertas extra / cajero adicional): no generan comisión.
 */
export function evaluateSubscriptionCommission(params: {
  salesAgent: SalesAgentRecord | null | undefined;
  billingCycle: 'monthly' | 'annual' | 'addon' | 'one_time' | 'manual';
  paidAmountCop: number;
  commissionBaseCop?: number;
  paidMonthlyCountBefore: number;
}): CommissionEvaluationResult {
  if (!params.salesAgent || params.salesAgent.status !== 'ACTIVE') {
    return { eligible: false, reason: 'NO_AGENT' };
  }

  if (params.billingCycle === 'addon' || params.billingCycle === 'one_time') {
    return { eligible: false, reason: 'ADDON_EXCLUDED' };
  }

  if (params.billingCycle === 'annual') {
    return {
      eligible: false,
      requiresManualCommission: true,
      reason: 'ANNUAL_MANUAL',
    };
  }

  const baseAmount = Math.round(
    params.commissionBaseCop !== undefined && params.commissionBaseCop > 0
      ? params.commissionBaseCop
      : params.paidAmountCop,
  );

  if (baseAmount <= 0 || params.paidAmountCop <= 0) {
    return { eligible: false, reason: 'ZERO_AMOUNT' };
  }

  const nextPaymentNumber = Math.max(1, params.paidMonthlyCountBefore + 1);
  if (nextPaymentNumber === 1) {
    const ratePct = Number(params.salesAgent.firstPaymentRate ?? 70);
    return {
      eligible: true,
      paymentNumber: 1,
      ratePct,
      baseAmountCop: baseAmount,
      commissionAmountCop: Math.round((baseAmount * ratePct) / 100),
    };
  }

  if (nextPaymentNumber === 2) {
    const ratePct = Number(params.salesAgent.secondPaymentRate ?? 30);
    return {
      eligible: true,
      paymentNumber: 2,
      ratePct,
      baseAmountCop: baseAmount,
      commissionAmountCop: Math.round((baseAmount * ratePct) / 100),
    };
  }

  return { eligible: false, reason: 'PAST_SECOND_PAYMENT' };
}

/**
 * Calcula todos los KPIs financieros, utilidad neta y estado de comisionistas
 * sobre el conjunto de movimientos y comisiones del período.
 */
export function computeFinanceDashboardSummary(params: {
  ledgerEntries: LedgerEntryRecord[];
  commissionRecords: CommissionRecord[];
  salesAgents: SalesAgentRecord[];
  merchants: AdminMerchantRow[];
  fromDate?: string;
  toDate?: string;
}): FinanceDashboardSummary {
  const { ledgerEntries, commissionRecords, salesAgents, merchants, fromDate, toDate } = params;

  const inRange = (d: string) => {
    if (fromDate && d < fromDate) return false;
    if (toDate && d > toDate) return false;
    return true;
  };

  let totalIncomeCop = 0;
  let totalListPriceCop = 0;
  let totalDiscountsCop = 0;
  let totalExpensesCop = 0;
  let marketingExpensesCop = 0;
  let commissionsPaidCop = 0;
  let metaWhatsappExpensesCop = 0;
  let infrastructureExpensesCop = 0;
  let otherExpensesCop = 0;
  let incomeCount = 0;
  let expenseCount = 0;
  const expensesByCategory: Record<string, number> = {};

  for (const entry of ledgerEntries) {
    if (!inRange(entry.entryDate)) continue;
    const amt = Number(entry.amountCop || 0);
    if (entry.entryType === 'INCOME') {
      incomeCount++;
      totalIncomeCop += amt;
      const listP = Number(entry.listPriceCop || amt);
      const disc = Number(entry.discountCop || 0);
      totalListPriceCop += listP;
      totalDiscountsCop += disc;
    } else {
      expenseCount++;
      totalExpensesCop += amt;
      const cat = entry.category || 'other_expense';
      expensesByCategory[cat] = (expensesByCategory[cat] || 0) + amt;

      if (cat.startsWith('marketing_')) {
        marketingExpensesCop += amt;
      } else if (cat === 'commission_payout') {
        commissionsPaidCop += amt;
      } else if (cat === 'meta_whatsapp_cost') {
        metaWhatsappExpensesCop += amt;
      } else if (cat === 'infrastructure') {
        infrastructureExpensesCop += amt;
      } else {
        otherExpensesCop += amt;
      }
    }
  }

  let pendingCommissionsTotalCop = 0;
  const agentStatsMap = new Map<string, AgentFinanceSummary>();

  for (const agent of salesAgents) {
    agentStatsMap.set(agent.id, {
      agentId: agent.id,
      name: agent.name,
      phone: agent.phone,
      payoutAccount: agent.payoutAccount,
      status: agent.status,
      firstPaymentRate: agent.firstPaymentRate,
      secondPaymentRate: agent.secondPaymentRate,
      assignedMerchantsCount: 0,
      pendingCount: 0,
      pendingCop: 0,
      paidCount: 0,
      paidCop: 0,
      totalEarnedCop: 0,
    });
  }

  for (const m of merchants) {
    if (m.sales_agent_id && agentStatsMap.has(m.sales_agent_id)) {
      agentStatsMap.get(m.sales_agent_id)!.assignedMerchantsCount += 1;
    }
  }

  for (const comm of commissionRecords) {
    if (comm.status === 'CANCELLED') continue;
    const amt = Number(comm.commissionAmountCop || 0);
    const agentStat = agentStatsMap.get(comm.salesAgentId);

    if (comm.status === 'PENDING') {
      pendingCommissionsTotalCop += amt;
      if (agentStat) {
        agentStat.pendingCount += 1;
        agentStat.pendingCop += amt;
        agentStat.totalEarnedCop += amt;
      }
    } else if (comm.status === 'PAID') {
      if (agentStat) {
        agentStat.paidCount += 1;
        agentStat.paidCop += amt;
        agentStat.totalEarnedCop += amt;
      }
    }
  }

  const netCashProfitCop = totalIncomeCop - totalExpensesCop;
  const netAfterPendingCommissionsCop = netCashProfitCop - pendingCommissionsTotalCop;

  return {
    totalIncomeCop,
    totalListPriceCop,
    totalDiscountsCop,
    totalExpensesCop,
    marketingExpensesCop,
    commissionsPaidCop,
    metaWhatsappExpensesCop,
    infrastructureExpensesCop,
    otherExpensesCop,
    pendingCommissionsTotalCop,
    netCashProfitCop,
    netAfterPendingCommissionsCop,
    incomeCount,
    expenseCount,
    expensesByCategory,
    agentsSummary: Array.from(agentStatsMap.values()).sort(
      (a, b) => b.pendingCop - a.pendingCop || b.totalEarnedCop - a.totalEarnedCop,
    ),
  };
}

/**
 * Registra el ingreso contable de una suscripción paga y genera automáticamente
 * la comisión del 70% (1er pago) o 30% (2do pago) si el comercio tiene comisionista mensual.
 */
export async function recordSubscriptionPaymentFinance(
  financeRepo: IAdminFinanceRepository,
  params: {
    merchantId: string;
    merchantName: string;
    planId: string;
    billingCycle: 'monthly' | 'annual' | 'addon';
    listPriceCop: number;
    discountCop: number;
    receivedAmountCop: number;
    commissionBaseCop?: number;
    paymentMethod?: string;
    entryDate?: string;
    invoiceReference?: string | null;
    salesAgentId?: string | null;
    notes?: string | null;
    nowMs?: number;
  },
): Promise<{
  ledgerEntry: LedgerEntryRecord;
  commissionCreated: CommissionRecord | null;
  requiresManualAnnualCommission: boolean;
}> {
  const nowMs = params.nowMs ?? Date.now();
  const entryDate = params.entryDate || getColombiaTodayDateString(nowMs);
  const category =
    params.billingCycle === 'annual'
      ? 'subscription_annual'
      : params.billingCycle === 'addon'
        ? 'addon'
        : 'subscription_monthly';

  const planLabel = getPlanById(params.planId)?.name || params.planId;
  const desc =
    params.billingCycle === 'annual'
      ? `Suscripción Anual Plan ${planLabel} — ${params.merchantName}`
      : params.billingCycle === 'addon'
        ? `Add-on — ${params.merchantName}`
        : `Suscripción Mensual Plan ${planLabel} — ${params.merchantName}`;

  const ledgerEntry = await financeRepo.createLedgerEntry({
    entryDate,
    entryType: 'INCOME',
    category,
    description: desc,
    listPriceCop: Math.max(0, Math.round(params.listPriceCop)),
    discountCop: Math.max(0, Math.round(params.discountCop)),
    amountCop: Math.max(0, Math.round(params.receivedAmountCop)),
    billingCycle: params.billingCycle,
    paymentMethod: params.paymentMethod || 'nequi',
    merchantId: params.merchantId,
    salesAgentId: params.salesAgentId || null,
    invoiceReference: params.invoiceReference || null,
    notes: params.notes || null,
  });

  if (!params.salesAgentId) {
    return {
      ledgerEntry,
      commissionCreated: null,
      requiresManualAnnualCommission: false,
    };
  }

  const agents = await financeRepo.getAllSalesAgents();
  const salesAgent = agents.find((a) => a.id === params.salesAgentId) || null;
  const paidMonthlyCountBefore =
    params.billingCycle === 'monthly'
      ? await financeRepo.countAutoMonthlyCommissionsForMerchant(params.merchantId)
      : 0;

  const evalResult = evaluateSubscriptionCommission({
    salesAgent,
    billingCycle: params.billingCycle,
    paidAmountCop: params.receivedAmountCop,
    commissionBaseCop: params.commissionBaseCop,
    paidMonthlyCountBefore,
  });

  if (!evalResult.eligible) {
    return {
      ledgerEntry,
      commissionCreated: null,
      requiresManualAnnualCommission: Boolean(evalResult.requiresManualCommission),
    };
  }

  const commissionCreated = await financeRepo.createCommissionRecord({
    salesAgentId: params.salesAgentId,
    merchantId: params.merchantId,
    ledgerEntryId: ledgerEntry.id,
    paymentNumber: evalResult.paymentNumber!,
    commissionType: 'AUTO_MONTHLY',
    planId: params.planId,
    baseAmountCop: evalResult.baseAmountCop!,
    ratePct: evalResult.ratePct!,
    commissionAmountCop: evalResult.commissionAmountCop!,
    status: 'PENDING',
    earnedDate: entryDate,
    notes: `Pago #${evalResult.paymentNumber} (${evalResult.ratePct}%) sobre Plan ${planLabel}`,
  });

  return {
    ledgerEntry,
    commissionCreated,
    requiresManualAnnualCommission: false,
  };
}

/**
 * Liquida (marca como pagadas) comisiones pendientes y genera automáticamente
 * el egreso correspondiente en el libro contable.
 */
export async function settlePendingCommissions(
  financeRepo: IAdminFinanceRepository,
  params: {
    commissionIds?: string[];
    salesAgentId?: string;
    paymentMethod?: string;
    settlementDate?: string;
    notes?: string | null;
    nowMs?: number;
  },
): Promise<{
  settledCount: number;
  totalPaidCop: number;
  payoutLedgerEntry: LedgerEntryRecord;
  settledCommissions: CommissionRecord[];
}> {
  const nowMs = params.nowMs ?? Date.now();
  const allCommissions = await financeRepo.getCommissionRecords();
  const pendingTarget = allCommissions.filter((c) => {
    if (c.status !== 'PENDING') return false;
    if (params.commissionIds && params.commissionIds.length > 0) {
      return params.commissionIds.includes(c.id);
    }
    if (params.salesAgentId) {
      return c.salesAgentId === params.salesAgentId;
    }
    return false;
  });

  if (pendingTarget.length === 0) {
    throw new Error('No hay comisiones pendientes seleccionadas para liquidar.');
  }

  const totalPaidCop = pendingTarget.reduce((s, c) => s + Number(c.commissionAmountCop || 0), 0);
  const firstAgentId = pendingTarget[0].salesAgentId;
  const agents = await financeRepo.getAllSalesAgents();
  const agentName = agents.find((a) => a.id === firstAgentId)?.name || 'Comisionista';
  const entryDate = params.settlementDate || getColombiaTodayDateString(nowMs);

  const payoutLedgerEntry = await financeRepo.createLedgerEntry({
    entryDate,
    entryType: 'EXPENSE',
    category: 'commission_payout',
    description: `Liquidación de comisiones (${pendingTarget.length}) — ${agentName}`,
    listPriceCop: 0,
    discountCop: 0,
    amountCop: totalPaidCop,
    billingCycle: 'manual',
    paymentMethod: params.paymentMethod || 'nequi',
    salesAgentId: firstAgentId,
    notes: params.notes || `Comisiones liquidadas: ${pendingTarget.map((c) => c.id.slice(0, 8)).join(', ')}`,
  });

  const settledCommissions = await financeRepo.markCommissionsPaid({
    commissionIds: pendingTarget.map((c) => c.id),
    paidAtIso: new Date(nowMs).toISOString(),
    payoutLedgerEntryId: payoutLedgerEntry.id,
  });

  return {
    settledCount: pendingTarget.length,
    totalPaidCop,
    payoutLedgerEntry,
    settledCommissions,
  };
}

/**
 * Construye la fotografía financiera completa para la pestaña Contabilidad y Comisionistas.
 */
export async function getAdminFinanceSnapshot(
  repo: IAdminFinanceRepository & {
    getAllMerchants(): Promise<AdminMerchantRow[]>;
    getAllDevices(): Promise<import('./types.js').AdminDeviceRow[]>;
    getMonthlyWhatsAppUsageByMerchant?(
      nowMs?: number,
      preloadedDevices?: import('./types.js').AdminDeviceRow[],
    ): Promise<Map<string, { alertsUsed: number; paymentsNotified: number }>>;
  },
  params?: {
    fromDate?: string;
    toDate?: string;
    nowMs?: number;
  },
) {
  const nowMs = params?.nowMs ?? Date.now();
  const [merchants, devices, agents, ledger, commissions] = await Promise.all([
    repo.getAllMerchants(),
    repo.getAllDevices(),
    repo.getAllSalesAgents(),
    repo.getLedgerEntries({ fromDate: params?.fromDate, toDate: params?.toDate }),
    repo.getCommissionRecords(),
  ]);

  let totalMonthlyAlerts = 0;
  if (typeof repo.getMonthlyWhatsAppUsageByMerchant === 'function') {
    try {
      const usageMap = await repo.getMonthlyWhatsAppUsageByMerchant(nowMs, devices);
      for (const m of merchants) {
        const used = Math.max(
          Number(m.monthly_alerts_used || 0),
          usageMap.get(m.id)?.alertsUsed ?? 0,
        );
        totalMonthlyAlerts += used;
      }
    } catch {
      totalMonthlyAlerts = merchants.reduce((s, m) => s + Number(m.monthly_alerts_used || 0), 0);
    }
  } else {
    totalMonthlyAlerts = merchants.reduce((s, m) => s + Number(m.monthly_alerts_used || 0), 0);
  }

  // Referencia estimada: ~USD $0.0085 por plantilla de utilidad Meta en Colombia (~$37 COP)
  const estimatedUnitCostCop = 37;
  const metaEstimate = {
    monthAlertsCount: totalMonthlyAlerts,
    estimatedUnitCostCop,
    estimatedCostCop: Math.round(totalMonthlyAlerts * estimatedUnitCostCop),
  };

  const summary = computeFinanceDashboardSummary({
    ledgerEntries: ledger,
    commissionRecords: commissions,
    salesAgents: agents,
    merchants,
    fromDate: params?.fromDate,
    toDate: params?.toDate,
  });

  return {
    agents,
    ledger,
    commissions,
    summary,
    metaEstimate,
  };
}

export type AdminFinanceGlobalAction =
  | 'UPSERT_SALES_AGENT'
  | 'DELETE_SALES_AGENT'
  | 'CREATE_LEDGER_ENTRY'
  | 'DELETE_LEDGER_ENTRY'
  | 'CREATE_MANUAL_COMMISSION'
  | 'SETTLE_COMMISSION'
  | 'CANCEL_COMMISSION';

export function isAdminFinanceGlobalAction(action: unknown): action is AdminFinanceGlobalAction {
  return (
    action === 'UPSERT_SALES_AGENT' ||
    action === 'DELETE_SALES_AGENT' ||
    action === 'CREATE_LEDGER_ENTRY' ||
    action === 'DELETE_LEDGER_ENTRY' ||
    action === 'CREATE_MANUAL_COMMISSION' ||
    action === 'SETTLE_COMMISSION' ||
    action === 'CANCEL_COMMISSION'
  );
}

/**
 * Ejecuta acciones administrativas de contabilidad y comisionistas (CRUD agentes,
 * movimientos manuales de ingresos/egresos, comisiones manuales anuales y liquidaciones).
 */
export async function handleAdminFinanceAction(
  repo: IAdminFinanceRepository & {
    getMerchantById?(id: string): Promise<AdminMerchantRow | null>;
  },
  payload: Record<string, any>,
  nowMs: number = Date.now(),
): Promise<{ message: string; data?: any }> {
  const action = String(payload.action || '');

  switch (action) {
    case 'UPSERT_SALES_AGENT': {
      const name = String(payload.name || '').trim();
      if (!name) throw new Error('El nombre del comisionista es obligatorio.');
      const agent = await repo.upsertSalesAgent({
        id: payload.id ? String(payload.id) : undefined,
        name,
        phone: payload.phone ? String(payload.phone).trim() : null,
        payoutAccount: payload.payoutAccount ? String(payload.payoutAccount).trim() : null,
        firstPaymentRate:
          payload.firstPaymentRate !== undefined ? Number(payload.firstPaymentRate) : 70,
        secondPaymentRate:
          payload.secondPaymentRate !== undefined ? Number(payload.secondPaymentRate) : 30,
        status: payload.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
        notes: payload.notes ? String(payload.notes).trim() : null,
      });
      return {
        message: payload.id
          ? `Comisionista "${agent.name}" actualizado correctamente.`
          : `Comisionista "${agent.name}" creado (${agent.firstPaymentRate}% / ${agent.secondPaymentRate}%).`,
        data: { agent },
      };
    }

    case 'DELETE_SALES_AGENT': {
      const agentId = String(payload.agentId || payload.id || '').trim();
      if (!agentId) throw new Error('agentId es obligatorio.');
      await repo.deleteSalesAgent(agentId);
      return { message: 'Comisionista eliminado correctamente.' };
    }

    case 'CREATE_LEDGER_ENTRY': {
      const entryType = payload.entryType === 'INCOME' ? 'INCOME' : 'EXPENSE';
      const category = String(payload.category || (entryType === 'INCOME' ? 'other_income' : 'other_expense')).trim();
      const description = String(payload.description || '').trim();
      if (!description) throw new Error('La descripción del movimiento es obligatoria.');

      const amountCop = Math.round(Number(payload.amountCop ?? 0));
      if (!Number.isFinite(amountCop) || amountCop < 0) {
        throw new Error('El monto neto debe ser un valor válido mayor o igual a 0.');
      }

      const listPriceCop =
        payload.listPriceCop !== undefined && Number(payload.listPriceCop) >= 0
          ? Math.round(Number(payload.listPriceCop))
          : amountCop;
      const discountCop =
        payload.discountCop !== undefined && Number(payload.discountCop) >= 0
          ? Math.round(Number(payload.discountCop))
          : Math.max(0, listPriceCop - amountCop);

      const entry = await repo.createLedgerEntry({
        entryDate: payload.entryDate ? String(payload.entryDate).slice(0, 10) : getColombiaTodayDateString(nowMs),
        entryType,
        category,
        description,
        listPriceCop,
        discountCop,
        amountCop,
        billingCycle: payload.billingCycle ? String(payload.billingCycle) : 'manual',
        paymentMethod: payload.paymentMethod ? String(payload.paymentMethod) : 'nequi',
        merchantId: payload.merchantId ? String(payload.merchantId) : null,
        salesAgentId: payload.salesAgentId ? String(payload.salesAgentId) : null,
        invoiceReference: payload.invoiceReference ? String(payload.invoiceReference) : null,
        notes: payload.notes ? String(payload.notes).trim() : null,
      });

      return {
        message: `${entryType === 'INCOME' ? 'Ingreso' : 'Egreso'} registrado: $${amountCop.toLocaleString('es-CO')} COP.`,
        data: { entry },
      };
    }

    case 'DELETE_LEDGER_ENTRY': {
      const entryId = String(payload.entryId || payload.id || '').trim();
      if (!entryId) throw new Error('entryId es obligatorio.');
      await repo.deleteLedgerEntry(entryId);
      return { message: 'Movimiento eliminado del libro contable.' };
    }

    case 'CREATE_MANUAL_COMMISSION': {
      const salesAgentId = String(payload.salesAgentId || '').trim();
      const merchantId = String(payload.merchantId || '').trim();
      if (!salesAgentId) throw new Error('Debes seleccionar un comisionista.');
      if (!merchantId) throw new Error('Debes seleccionar un comercio.');

      const commissionAmountCop = Math.round(Number(payload.commissionAmountCop ?? 0));
      if (!Number.isFinite(commissionAmountCop) || commissionAmountCop <= 0) {
        throw new Error('El valor de la comisión manual debe ser mayor a $0.');
      }

      const baseAmountCop = Math.max(0, Math.round(Number(payload.baseAmountCop ?? 0)));
      const ratePct =
        payload.ratePct !== undefined && payload.ratePct !== ''
          ? Number(payload.ratePct)
          : baseAmountCop > 0
            ? Number(((commissionAmountCop / baseAmountCop) * 100).toFixed(2))
            : 0;

      const commission = await repo.createCommissionRecord({
        salesAgentId,
        merchantId,
        commissionType: payload.commissionType === 'MANUAL_CUSTOM' ? 'MANUAL_CUSTOM' : 'MANUAL_ANNUAL',
        planId: payload.planId ? String(payload.planId) : null,
        baseAmountCop,
        ratePct,
        commissionAmountCop,
        status: 'PENDING',
        earnedDate: payload.earnedDate ? String(payload.earnedDate).slice(0, 10) : getColombiaTodayDateString(nowMs),
        notes: payload.notes ? String(payload.notes).trim() : 'Comisión manual registrada por Super-Admin',
      });

      return {
        message: `Comisión manual por $${commissionAmountCop.toLocaleString('es-CO')} COP registrada como PENDIENTE.`,
        data: { commission },
      };
    }

    case 'SETTLE_COMMISSION': {
      const result = await settlePendingCommissions(repo, {
        commissionIds: Array.isArray(payload.commissionIds) ? payload.commissionIds : undefined,
        salesAgentId: payload.salesAgentId ? String(payload.salesAgentId) : undefined,
        paymentMethod: payload.paymentMethod ? String(payload.paymentMethod) : 'nequi',
        settlementDate: payload.settlementDate
          ? String(payload.settlementDate).slice(0, 10)
          : getColombiaTodayDateString(nowMs),
        notes: payload.notes ? String(payload.notes) : null,
        nowMs,
      });

      return {
        message: `Liquidación completada (${result.settledCount} comisión/es por $${result.totalPaidCop.toLocaleString('es-CO')} COP) y registrada en Egresos.`,
        data: result,
      };
    }

    case 'CANCEL_COMMISSION': {
      const commissionId = String(payload.commissionId || payload.id || '').trim();
      if (!commissionId) throw new Error('commissionId es obligatorio.');
      await repo.cancelCommissionRecord(commissionId);
      return { message: 'Comisión anulada correctamente.' };
    }

    default:
      throw new Error(`Acción financiera no soportada: ${action}`);
  }
}
