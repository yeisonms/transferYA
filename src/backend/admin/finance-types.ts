export type LedgerEntryType = 'INCOME' | 'EXPENSE';

export type LedgerCategory =
  | 'subscription_monthly'
  | 'subscription_annual'
  | 'addon'
  | 'other_income'
  | 'marketing_meta_ads'
  | 'marketing_tiktok_ads'
  | 'marketing_tools_ai'
  | 'commission_payout'
  | 'meta_whatsapp_cost'
  | 'infrastructure'
  | 'other_expense';

export type BillingCycleKind = 'monthly' | 'annual' | 'addon' | 'one_time' | 'manual';

export type AcquisitionChannel =
  | 'directo'
  | 'comisionista'
  | 'meta_ads'
  | 'tiktok_ads'
  | 'referido'
  | 'organico';

export type CommissionType = 'AUTO_MONTHLY' | 'MANUAL_ANNUAL' | 'MANUAL_CUSTOM';
export type CommissionStatus = 'PENDING' | 'PAID' | 'CANCELLED';

export interface SalesAgentRecord {
  id: string;
  name: string;
  phone: string | null;
  payoutAccount: string | null;
  firstPaymentRate: number;
  secondPaymentRate: number;
  status: 'ACTIVE' | 'INACTIVE';
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertSalesAgentInput {
  id?: string;
  name: string;
  phone?: string | null;
  payoutAccount?: string | null;
  firstPaymentRate?: number;
  secondPaymentRate?: number;
  status?: 'ACTIVE' | 'INACTIVE';
  notes?: string | null;
}

export interface LedgerEntryRecord {
  id: string;
  entryDate: string; // YYYY-MM-DD
  entryType: LedgerEntryType;
  category: LedgerCategory | string;
  description: string;
  listPriceCop: number;
  discountCop: number;
  amountCop: number;
  billingCycle: BillingCycleKind | string | null;
  paymentMethod: string;
  merchantId: string | null;
  salesAgentId: string | null;
  invoiceReference: string | null;
  notes: string | null;
  createdAt: string;
}

export interface CreateLedgerEntryInput {
  entryDate?: string;
  entryType: LedgerEntryType;
  category: LedgerCategory | string;
  description: string;
  listPriceCop?: number;
  discountCop?: number;
  amountCop: number;
  billingCycle?: BillingCycleKind | string | null;
  paymentMethod?: string;
  merchantId?: string | null;
  salesAgentId?: string | null;
  invoiceReference?: string | null;
  notes?: string | null;
}

export interface CommissionRecord {
  id: string;
  salesAgentId: string;
  merchantId: string;
  ledgerEntryId: string | null;
  paymentNumber: number;
  commissionType: CommissionType;
  planId: string | null;
  baseAmountCop: number;
  ratePct: number;
  commissionAmountCop: number;
  status: CommissionStatus;
  earnedDate: string;
  paidAt: string | null;
  payoutLedgerEntryId: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateCommissionInput {
  salesAgentId: string;
  merchantId: string;
  ledgerEntryId?: string | null;
  paymentNumber?: number;
  commissionType: CommissionType;
  planId?: string | null;
  baseAmountCop: number;
  ratePct: number;
  commissionAmountCop: number;
  status?: CommissionStatus;
  earnedDate?: string;
  notes?: string | null;
}

export interface AgentFinanceSummary {
  agentId: string;
  name: string;
  phone: string | null;
  payoutAccount: string | null;
  status: 'ACTIVE' | 'INACTIVE';
  firstPaymentRate: number;
  secondPaymentRate: number;
  assignedMerchantsCount: number;
  pendingCount: number;
  pendingCop: number;
  paidCount: number;
  paidCop: number;
  totalEarnedCop: number;
}

export interface FinanceDashboardSummary {
  totalIncomeCop: number;
  totalListPriceCop: number;
  totalDiscountsCop: number;
  totalExpensesCop: number;
  marketingExpensesCop: number;
  commissionsPaidCop: number;
  metaWhatsappExpensesCop: number;
  infrastructureExpensesCop: number;
  otherExpensesCop: number;
  pendingCommissionsTotalCop: number;
  netCashProfitCop: number;
  netAfterPendingCommissionsCop: number;
  incomeCount: number;
  expenseCount: number;
  expensesByCategory: Record<string, number>;
  agentsSummary: AgentFinanceSummary[];
}

export interface IAdminFinanceRepository {
  getAllSalesAgents(): Promise<SalesAgentRecord[]>;
  upsertSalesAgent(input: UpsertSalesAgentInput): Promise<SalesAgentRecord>;
  deleteSalesAgent(agentId: string): Promise<boolean>;

  updateMerchantAttribution(
    merchantId: string,
    attribution: {
      salesAgentId?: string | null;
      acquisitionChannel?: string;
    },
  ): Promise<void>;

  getLedgerEntries(filter?: { fromDate?: string; toDate?: string }): Promise<LedgerEntryRecord[]>;
  createLedgerEntry(input: CreateLedgerEntryInput): Promise<LedgerEntryRecord>;
  deleteLedgerEntry(entryId: string): Promise<boolean>;

  getCommissionRecords(): Promise<CommissionRecord[]>;
  createCommissionRecord(input: CreateCommissionInput): Promise<CommissionRecord>;
  countAutoMonthlyCommissionsForMerchant(merchantId: string): Promise<number>;
  markCommissionsPaid(params: {
    commissionIds: string[];
    paidAtIso: string;
    payoutLedgerEntryId: string;
  }): Promise<CommissionRecord[]>;
  cancelCommissionRecord(commissionId: string): Promise<boolean>;
}
