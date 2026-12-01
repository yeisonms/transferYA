import { describe, expect, it } from 'vitest';
import {
  computeFinanceDashboardSummary,
  evaluateSubscriptionCommission,
  getAdminFinanceSnapshot,
  handleAdminFinanceAction,
  recordSubscriptionPaymentFinance,
  resolveOfficialPlanPriceCop,
  settlePendingCommissions,
} from '../finance.js';
import { applySubscriptionAction } from '../subscriptions.js';
import type { AdminMerchantRow, IAdminSubscriptionsRepository } from '../types.js';
import type {
  CommissionRecord,
  CreateCommissionInput,
  CreateLedgerEntryInput,
  IAdminFinanceRepository,
  LedgerEntryRecord,
  SalesAgentRecord,
  UpsertSalesAgentInput,
} from '../finance-types.js';

class InMemoryFinanceRepository implements IAdminFinanceRepository {
  public agents: SalesAgentRecord[] = [];
  public ledger: LedgerEntryRecord[] = [];
  public commissions: CommissionRecord[] = [];
  public attributions = new Map<string, { salesAgentId?: string | null; acquisitionChannel?: string }>();
  private seq = 1;

  async getAllSalesAgents(): Promise<SalesAgentRecord[]> {
    return [...this.agents];
  }

  async upsertSalesAgent(input: UpsertSalesAgentInput): Promise<SalesAgentRecord> {
    const nowIso = new Date().toISOString();
    if (input.id) {
      const idx = this.agents.findIndex((a) => a.id === input.id);
      if (idx >= 0) {
        this.agents[idx] = {
          ...this.agents[idx],
          ...input,
          updatedAt: nowIso,
        };
        return this.agents[idx];
      }
    }
    const created: SalesAgentRecord = {
      id: input.id || `agent_${this.seq++}`,
      name: input.name,
      phone: input.phone ?? null,
      payoutAccount: input.payoutAccount ?? null,
      firstPaymentRate: input.firstPaymentRate ?? 70,
      secondPaymentRate: input.secondPaymentRate ?? 30,
      status: input.status ?? 'ACTIVE',
      notes: input.notes ?? null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.agents.push(created);
    return created;
  }

  async deleteSalesAgent(agentId: string): Promise<boolean> {
    this.agents = this.agents.filter((a) => a.id !== agentId);
    return true;
  }

  async updateMerchantAttribution(
    merchantId: string,
    attribution: { salesAgentId?: string | null; acquisitionChannel?: string },
  ): Promise<void> {
    this.attributions.set(merchantId, attribution);
  }

  async getLedgerEntries(filter?: { fromDate?: string; toDate?: string }): Promise<LedgerEntryRecord[]> {
    return this.ledger.filter((e) => {
      if (filter?.fromDate && e.entryDate < filter.fromDate) return false;
      if (filter?.toDate && e.entryDate > filter.toDate) return false;
      return true;
    });
  }

  async createLedgerEntry(input: CreateLedgerEntryInput): Promise<LedgerEntryRecord> {
    const rec: LedgerEntryRecord = {
      id: `led_${this.seq++}`,
      entryDate: input.entryDate || '2026-12-01',
      entryType: input.entryType,
      category: input.category,
      description: input.description,
      listPriceCop: input.listPriceCop ?? 0,
      discountCop: input.discountCop ?? 0,
      amountCop: input.amountCop,
      billingCycle: input.billingCycle ?? null,
      paymentMethod: input.paymentMethod || 'nequi',
      merchantId: input.merchantId ?? null,
      salesAgentId: input.salesAgentId ?? null,
      invoiceReference: input.invoiceReference ?? null,
      notes: input.notes ?? null,
      createdAt: new Date().toISOString(),
    };
    this.ledger.push(rec);
    return rec;
  }

  async deleteLedgerEntry(entryId: string): Promise<boolean> {
    this.ledger = this.ledger.filter((e) => e.id !== entryId);
    return true;
  }

  async getCommissionRecords(): Promise<CommissionRecord[]> {
    return [...this.commissions];
  }

  async createCommissionRecord(input: CreateCommissionInput): Promise<CommissionRecord> {
    const nowIso = new Date().toISOString();
    const rec: CommissionRecord = {
      id: `comm_${this.seq++}`,
      salesAgentId: input.salesAgentId,
      merchantId: input.merchantId,
      ledgerEntryId: input.ledgerEntryId ?? null,
      paymentNumber: input.paymentNumber ?? 1,
      commissionType: input.commissionType,
      planId: input.planId ?? null,
      baseAmountCop: input.baseAmountCop,
      ratePct: input.ratePct,
      commissionAmountCop: input.commissionAmountCop,
      status: input.status ?? 'PENDING',
      earnedDate: input.earnedDate || '2026-12-01',
      paidAt: null,
      payoutLedgerEntryId: null,
      notes: input.notes ?? null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.commissions.push(rec);
    return rec;
  }

  async countAutoMonthlyCommissionsForMerchant(merchantId: string): Promise<number> {
    return this.commissions.filter(
      (c) => c.merchantId === merchantId && c.commissionType === 'AUTO_MONTHLY' && c.status !== 'CANCELLED',
    ).length;
  }

  async markCommissionsPaid(params: {
    commissionIds: string[];
    paidAtIso: string;
    payoutLedgerEntryId: string;
  }): Promise<CommissionRecord[]> {
    const updated: CommissionRecord[] = [];
    for (const c of this.commissions) {
      if (params.commissionIds.includes(c.id)) {
        c.status = 'PAID';
        c.paidAt = params.paidAtIso;
        c.payoutLedgerEntryId = params.payoutLedgerEntryId;
        updated.push(c);
      }
    }
    return updated;
  }

  async cancelCommissionRecord(commissionId: string): Promise<boolean> {
    const c = this.commissions.find((x) => x.id === commissionId);
    if (c) c.status = 'CANCELLED';
    return true;
  }
}

describe('Módulo Contable Super-Admin & Regla de Comisiones 70% / 30%', () => {
  const activeAgent: SalesAgentRecord = {
    id: 'agent_carlos',
    name: 'Carlos Vendedor',
    phone: '+573001112233',
    payoutAccount: 'Nequi 3001112233',
    firstPaymentRate: 70,
    secondPaymentRate: 30,
    status: 'ACTIVE',
    notes: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  };

  it('resuelve correctamente precios oficiales mensuales y anuales por plan', () => {
    expect(resolveOfficialPlanPriceCop('emprendedor', 'monthly', 30)).toBe(29900);
    expect(resolveOfficialPlanPriceCop('negocio', 'monthly', 30)).toBe(49900);
    expect(resolveOfficialPlanPriceCop('pro', 'monthly', 30)).toBe(89900);
    expect(resolveOfficialPlanPriceCop('negocio', 'annual', 365)).toBe(499000);
  });

  it('aplica 70% en el 1er pago mensual, 30% en el 2do pago mensual y 0% en el 3ro', () => {
    const first = evaluateSubscriptionCommission({
      salesAgent: activeAgent,
      billingCycle: 'monthly',
      paidAmountCop: 49900,
      paidMonthlyCountBefore: 0,
    });
    expect(first.eligible).toBe(true);
    expect(first.paymentNumber).toBe(1);
    expect(first.ratePct).toBe(70);
    expect(first.commissionAmountCop).toBe(34930);

    const second = evaluateSubscriptionCommission({
      salesAgent: activeAgent,
      billingCycle: 'monthly',
      paidAmountCop: 49900,
      paidMonthlyCountBefore: 1,
    });
    expect(second.eligible).toBe(true);
    expect(second.paymentNumber).toBe(2);
    expect(second.ratePct).toBe(30);
    expect(second.commissionAmountCop).toBe(14970);

    const third = evaluateSubscriptionCommission({
      salesAgent: activeAgent,
      billingCycle: 'monthly',
      paidAmountCop: 49900,
      paidMonthlyCountBefore: 2,
    });
    expect(third.eligible).toBe(false);
    expect(third.reason).toBe('PAST_SECOND_PAYMENT');
  });

  it('excluye Add-ons y marca Planes Anuales como comisión manual', () => {
    const addonRes = evaluateSubscriptionCommission({
      salesAgent: activeAgent,
      billingCycle: 'addon',
      paidAmountCop: 7900,
      paidMonthlyCountBefore: 0,
    });
    expect(addonRes.eligible).toBe(false);
    expect(addonRes.reason).toBe('ADDON_EXCLUDED');

    const annualRes = evaluateSubscriptionCommission({
      salesAgent: activeAgent,
      billingCycle: 'annual',
      paidAmountCop: 499000,
      paidMonthlyCountBefore: 0,
    });
    expect(annualRes.eligible).toBe(false);
    expect(annualRes.requiresManualCommission).toBe(true);
    expect(annualRes.reason).toBe('ANNUAL_MANUAL');
  });

  it('registra ingreso + comisión automática 70% y 30%, liquida comisiones y calcula utilidad neta real', async () => {
    const repo = new InMemoryFinanceRepository();
    await repo.upsertSalesAgent(activeAgent);

    // 1. Primer pago mensual Plan Negocio con $10.000 de descuento (recibe $39.900, base comisión $39.900 -> 70% = $27.930)
    const firstPay = await recordSubscriptionPaymentFinance(repo, {
      merchantId: 'm_tienda_1',
      merchantName: 'Tienda La 14',
      planId: 'negocio',
      billingCycle: 'monthly',
      listPriceCop: 49900,
      discountCop: 10000,
      receivedAmountCop: 39900,
      salesAgentId: 'agent_carlos',
      entryDate: '2026-12-01',
    });
    expect(firstPay.ledgerEntry.amountCop).toBe(39900);
    expect(firstPay.ledgerEntry.discountCop).toBe(10000);
    expect(firstPay.commissionCreated?.paymentNumber).toBe(1);
    expect(firstPay.commissionCreated?.commissionAmountCop).toBe(27930);

    // 2. Segundo pago mensual Plan Negocio completo ($49.900 -> 30% = $14.970)
    const secondPay = await recordSubscriptionPaymentFinance(repo, {
      merchantId: 'm_tienda_1',
      merchantName: 'Tienda La 14',
      planId: 'negocio',
      billingCycle: 'monthly',
      listPriceCop: 49900,
      discountCop: 0,
      receivedAmountCop: 49900,
      salesAgentId: 'agent_carlos',
      entryDate: '2026-12-30',
    });
    expect(secondPay.commissionCreated?.paymentNumber).toBe(2);
    expect(secondPay.commissionCreated?.commissionAmountCop).toBe(14970);

    // 3. Registrar gasto manual de Meta Ads ($20.000) y costo manual Meta WhatsApp ($5.000)
    await repo.createLedgerEntry({
      entryDate: '2026-12-05',
      entryType: 'EXPENSE',
      category: 'marketing_meta_ads',
      description: 'Campaña Reels Nequi Diciembre',
      amountCop: 20000,
    });
    await repo.createLedgerEntry({
      entryDate: '2026-12-10',
      entryType: 'EXPENSE',
      category: 'meta_whatsapp_cost',
      description: 'Factura Meta WhatsApp Diciembre',
      amountCop: 5000,
    });

    // Balance antes de liquidar comisiones:
    // Ingresos = 39.900 + 49.900 = 89.800
    // Egresos caja = 20.000 + 5.000 = 25.000
    // Pendiente comisiones = 27.930 + 14.970 = 42.900
    const beforeSettle = computeFinanceDashboardSummary({
      ledgerEntries: await repo.getLedgerEntries(),
      commissionRecords: await repo.getCommissionRecords(),
      salesAgents: await repo.getAllSalesAgents(),
      merchants: [
        { id: 'm_tienda_1', name: 'Tienda La 14', owner_id: 'o1', status: 'ACTIVE', sales_agent_id: 'agent_carlos', created_at: '2026-12-01' },
      ],
    });
    expect(beforeSettle.totalIncomeCop).toBe(89800);
    expect(beforeSettle.totalDiscountsCop).toBe(10000);
    expect(beforeSettle.marketingExpensesCop).toBe(20000);
    expect(beforeSettle.metaWhatsappExpensesCop).toBe(5000);
    expect(beforeSettle.pendingCommissionsTotalCop).toBe(42900);
    expect(beforeSettle.netCashProfitCop).toBe(64800);
    expect(beforeSettle.netAfterPendingCommissionsCop).toBe(21900);

    // 4. Liquidar comisiones pendientes de Carlos
    const settlement = await settlePendingCommissions(repo, {
      salesAgentId: 'agent_carlos',
      settlementDate: '2026-12-31',
    });
    expect(settlement.settledCount).toBe(2);
    expect(settlement.totalPaidCop).toBe(42900);

    const afterSettle = computeFinanceDashboardSummary({
      ledgerEntries: await repo.getLedgerEntries(),
      commissionRecords: await repo.getCommissionRecords(),
      salesAgents: await repo.getAllSalesAgents(),
      merchants: [
        { id: 'm_tienda_1', name: 'Tienda La 14', owner_id: 'o1', status: 'ACTIVE', sales_agent_id: 'agent_carlos', created_at: '2026-12-01' },
      ],
    });
    expect(afterSettle.pendingCommissionsTotalCop).toBe(0);
    expect(afterSettle.commissionsPaidCop).toBe(42900);
    expect(afterSettle.totalExpensesCop).toBe(67900);
    expect(afterSettle.netCashProfitCop).toBe(21900);
  });

  it('integra applySubscriptionAction + atribución + registro contable y comisionista + acciones globales', async () => {
    const repo = new InMemoryFinanceRepository();
    const merchantRow: AdminMerchantRow = {
      id: 'm_cafe_1',
      name: 'Café Central',
      owner_id: 'owner_1',
      status: 'ACTIVE',
      plan_id: 'emprendedor',
      subscription_status: 'TRIAL',
      subscription_ends_at: null,
      subscription_expires_at: null,
      acquisition_channel: 'directo',
      sales_agent_id: null,
      created_at: '2026-12-01T10:00:00.000Z',
    };

    const fullRepo = Object.assign(repo, {
      async getAllMerchants() {
        return [merchantRow];
      },
      async getAllDevices() {
        return [];
      },
      async getMerchantById(id: string) {
        return id === merchantRow.id ? merchantRow : null;
      },
      async updateMerchantSubscription(_id: string, updates: any) {
        Object.assign(merchantRow, updates);
        return merchantRow;
      },
    } satisfies IAdminSubscriptionsRepository);

    // 1. Crear comisionista vía acción global
    const upsertRes = await handleAdminFinanceAction(repo, {
      action: 'UPSERT_SALES_AGENT',
      name: 'Laura Comercial',
      phone: '+573009998877',
      payoutAccount: 'Nequi 3009998877',
      firstPaymentRate: 70,
      secondPaymentRate: 30,
    });
    const lauraId = upsertRes.data.agent.id;

    // 2. Aprobar extensión +30d Plan Pro con descuento ($89.900 -> neto $79.900) asignando a Laura
    const actionRes = await applySubscriptionAction(
      fullRepo,
      {
        merchantId: 'm_cafe_1',
        action: 'EXTEND_30_DAYS',
        days: 30,
        planId: 'pro',
        salesAgentId: lauraId,
        acquisitionChannel: 'comisionista',
        recordFinance: true,
        listPriceCop: 89900,
        discountCop: 10000,
        receivedAmountCop: 79900,
        commissionBaseCop: 79900,
        paymentMethod: 'nequi',
        paymentDate: '2026-12-01',
      },
      Date.parse('2026-12-01T12:00:00.000Z'),
    );

    expect(actionRes.summary?.salesAgentId).toBe(lauraId);
    expect(actionRes.summary?.acquisitionChannel).toBe('comisionista');
    expect(actionRes.financeResult?.receivedAmountCop).toBe(79900);
    expect(actionRes.financeResult?.commissionRatePct).toBe(70);
    expect(actionRes.financeResult?.commissionCreatedAmountCop).toBe(55930);

    // 3. Registrar comisión anual manual vía acción global
    await handleAdminFinanceAction(repo, {
      action: 'CREATE_MANUAL_COMMISSION',
      salesAgentId: lauraId,
      merchantId: 'm_cafe_1',
      commissionType: 'MANUAL_ANNUAL',
      planId: 'negocio',
      baseAmountCop: 499000,
      commissionAmountCop: 100000,
      earnedDate: '2026-12-02',
    });

    const snapshot = await getAdminFinanceSnapshot(fullRepo);
    expect(snapshot.summary.totalIncomeCop).toBe(79900);
    expect(snapshot.summary.pendingCommissionsTotalCop).toBe(155930);
    expect(snapshot.commissions).toHaveLength(2);
  });
});
