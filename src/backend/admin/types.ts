import type { SubscriptionStatus } from '../../domain/routing/types.js';

export type AdminSubscriptionAction =
  | 'ACTIVATE_TRIAL'
  | 'EXTEND_30_DAYS'
  | 'ADJUST_SUBSCRIPTION_DAYS'
  | 'PAUSE'
  | 'RESUME'
  | 'UPDATE_BILLING_PHONE'
  | 'APPROVE_INVOICE'
  | 'CHANGE_PLAN'
  | 'ASSIGN_MERCHANT_ATTRIBUTION'
  | 'TRIGGER_TRIAL_NURTURE'
  | 'TRIGGER_RENEWAL_REMINDER'
  | 'DELETE_MERCHANT';

export interface AdminSubscriptionActionPayload {
  merchantId: string;
  action: AdminSubscriptionAction;
  days?: number;
  adjustMode?: 'SET_REMAINING_DAYS' | 'ADD_DELTA_DAYS';
  targetSubscriptionStatus?: 'ACTIVE' | 'TRIAL' | 'PAST_DUE';
  planId?: string;
  billingPhone?: string;
  referenceCode?: string;
  invoiceId?: string;
  trialStep?: 'AUTO' | 'WELCOME' | 'DAY_5' | 'DAY_6' | 'DAY_7';
  renewalStep?: 'AUTO' | 'DAY_2' | 'DAY_1';
  // Atribución comercial y registro contable opcional al aprobar o extender plan
  salesAgentId?: string | null;
  acquisitionChannel?: string;
  recordFinance?: boolean;
  billingCycle?: 'monthly' | 'annual' | 'addon';
  listPriceCop?: number;
  discountCop?: number;
  receivedAmountCop?: number;
  commissionBaseCop?: number;
  paymentMethod?: string;
  paymentDate?: string;
  financeNotes?: string;
}

export interface AdminMerchantSummary {
  id: string;
  name: string;
  ownerId: string;
  status: string;
  planId: string;
  subscriptionStatus: SubscriptionStatus;
  subscriptionEndsAt: number | null;
  subscriptionEndsAtIso: string | null;
  effectiveSubscriptionStatus: SubscriptionStatus;
  remainingDays: number;
  billingPhone: string | null;
  totalDevices: number;
  onlineDevices: number;
  lastHeartbeatAt: number | null;
  monthlyAlertsUsed: number;
  monthlyAlertsQuota: number;
  monthlyPaymentsNotified: number;
  acquisitionChannel: string;
  salesAgentId: string | null;
  trialWelcomeSentAt: number | null;
  trialDay5SentAt: number | null;
  trialDay6SentAt: number | null;
  trialDay7SentAt: number | null;
  renewalDay2SentAt: number | null;
  renewalDay1SentAt: number | null;
  createdAt: number;
}

export interface AdminMerchantRow {
  id: string;
  name: string;
  owner_id: string;
  status: string;
  plan_id?: string | null;
  subscription_status?: string | null;
  subscription_ends_at?: string | null;
  subscription_expires_at?: string | null;
  billing_phone?: string | null;
  monthly_alerts_used?: number | null;
  monthly_alerts_cap?: number | null;
  extra_alerts_quota?: number | null;
  acquisition_channel?: string | null;
  sales_agent_id?: string | null;
  trial_welcome_sent_at?: string | null;
  trial_day5_sent_at?: string | null;
  trial_day6_sent_at?: string | null;
  trial_day7_sent_at?: string | null;
  renewal_day2_sent_at?: string | null;
  renewal_day1_sent_at?: string | null;
  created_at: string;
  updated_at?: string;
}

export interface AdminDeviceRow {
  id: string;
  merchant_id: string;
  label?: string | null;
  status: string;
  last_heartbeat_at?: string | null;
}

export interface IAdminSubscriptionsRepository {
  getAllMerchants(): Promise<AdminMerchantRow[]>;
  getAllDevices(): Promise<AdminDeviceRow[]>;
  getMerchantById(merchantId: string): Promise<AdminMerchantRow | null>;
  updateMerchantSubscription(
    merchantId: string,
    updates: {
      subscription_status?: string;
      subscription_ends_at?: string;
      subscription_expires_at?: string;
      status?: string;
      billing_phone?: string;
      plan_id?: string;
      acquisition_channel?: string | null;
      sales_agent_id?: string | null;
      renewal_day2_sent_at?: string | null;
      renewal_day1_sent_at?: string | null;
      updated_at?: string;
    },
  ): Promise<AdminMerchantRow | null>;
  deleteMerchant?(merchantId: string): Promise<boolean>;
  updateInvoiceStatusByReference?(
    referenceCode: string,
    status?: string,
    paidAtMs?: number,
  ): Promise<any>;
  getMonthlyWhatsAppUsageByMerchant?(
    nowMs?: number,
    preloadedDevices?: AdminDeviceRow[],
  ): Promise<Map<string, { alertsUsed: number; paymentsNotified: number }>>;
}
