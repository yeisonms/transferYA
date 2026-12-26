import { createHash } from 'node:crypto';
import type {
  EnrollmentTokenRecord,
  IEnrollmentRepository,
} from '../enrollment/types.js';
import type {
  IDeviceHealthRepository,
  DeviceHealthRecord,
} from '../heartbeat/types.js';
import type {
  IPaymentFingerprintRepository,
  PaymentFingerprintRecord,
  RegisterFingerprintResult,
} from '../../domain/idempotency/types.js';
import type {
  IMerchantRoutingRepository,
  Merchant,
  CashierRecipient,
} from '../../domain/routing/types.js';
import type {
  IDeviceRepository,
  INonceCache,
  INotificationRepository,
  StoredNotificationRecord,
} from '../webhook/types.js';
import type {
  IPipelineNotificationRepository,
  PipelineNotificationUpdate,
} from '../pipeline/types.js';
import type {
  AdminDeviceRow,
  AdminMerchantRow,
  IAdminSubscriptionsRepository,
} from '../admin/types.js';
import type {
  BillingInvoiceRecord,
  CreateBillingInvoiceInput,
  IBillingInvoicesRepository,
} from '../billing/types.js';
import { generateInvoiceReferenceCode } from '../billing/utils.js';
import { resolveSubscriptionEndsAt } from '../../domain/routing/billing.js';
import {
  normalizeSenderForFingerprint,
  isUniqueBankTransactionReference,
} from '../../domain/idempotency/fingerprint.js';
import { shouldYieldToCandidateNotification } from '../../domain/idempotency/dedup-tiebreak.js';
import {
  isEmbeddedTimestampMatch,
  resolveReliableEmbeddedPaymentTimestampMs,
} from '../../domain/idempotency/embedded-timestamp.js';
import { parseBankingNotification } from '../../domain/parser/engine.js';
import type {
  CommissionRecord,
  CreateCommissionInput,
  CreateLedgerEntryInput,
  IAdminFinanceRepository,
  LedgerEntryRecord,
  SalesAgentRecord,
  UpsertSalesAgentInput,
} from '../admin/finance-types.js';

export interface SupabaseConfig {
  supabaseUrl: string;
  serviceKey: string;
  bearerToken?: string;
}

/**
 * Calcula el inicio exacto del mes calendario actual en Hora Colombia (America/Bogota, UTC-5)
 * retornado en formato ISO UTC (ej. 2026-11-01T05:00:00.000Z).
 */
export function getColombiaMonthStartIso(nowMs: number = Date.now()): string {
  const bogotaOffsetMs = 5 * 3600_000;
  const bogotaDate = new Date(nowMs - bogotaOffsetMs);
  return new Date(
    Date.UTC(bogotaDate.getUTCFullYear(), bogotaDate.getUTCMonth(), 1, 5, 0, 0, 0),
  ).toISOString();
}

export interface OwnedMerchantRecord {
  id: string;
  owner_id: string;
  name: string;
  status: string;
  subscription_expires_at: string | null;
  subscription_status?: 'TRIAL' | 'ACTIVE' | 'PAST_DUE' | 'SUSPENDED';
  subscription_ends_at?: string | null;
  billing_phone?: string | null;
  created_at: string;
}

/**
 * Adaptador de producción que conecta el Core Backend con Supabase (PostgreSQL)
 * a través de su interfaz REST nativa (PostgREST) con cero dependencias externas.
 */
export class SupabaseRepository
  implements
    IEnrollmentRepository,
    IDeviceRepository,
    INotificationRepository,
    IPipelineNotificationRepository,
    IDeviceHealthRepository,
    IPaymentFingerprintRepository,
    IMerchantRoutingRepository,
    IAdminSubscriptionsRepository,
    IAdminFinanceRepository,
    IBillingInvoicesRepository,
    INonceCache
{
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly memoryNonceCache = new Map<string, number>();

  constructor(config: SupabaseConfig) {
    this.baseUrl = config.supabaseUrl.replace(/\/$/, '');
    this.headers = {
      apikey: config.serviceKey,
      Authorization: `Bearer ${config.bearerToken ?? config.serviceKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    };
  }

  // -------------------------------------------------------------
  // IEnrollmentRepository
  // -------------------------------------------------------------

  async ensureMerchantExists(merchantId: string): Promise<void> {
    try {
      const checkRes = await fetch(
        `${this.baseUrl}/rest/v1/merchants?id=eq.${encodeURIComponent(merchantId)}&select=id`,
        { headers: this.headers },
      );
      if (checkRes.ok) {
        const rows = (await checkRes.json()) as any[];
        if (Array.isArray(rows) && rows.length > 0) return;
      }

      await fetch(`${this.baseUrl}/rest/v1/merchants`, {
        method: 'POST',
        headers: {
          ...this.headers,
          Prefer: 'resolution=ignore-duplicates,return=minimal',
        },
        body: JSON.stringify({
          id: merchantId,
          owner_id: '00000000-0000-0000-0000-000000000000',
          name: 'Comercio Piloto Alpha',
          status: 'ACTIVE',
        }),
      });
    } catch {
      // Fallback transparente
    }
  }

  async createEnrollmentToken(record: EnrollmentTokenRecord): Promise<void> {
    const res = await fetch(`${this.baseUrl}/rest/v1/enrollment_tokens`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({
        token: record.token,
        merchant_id: record.merchantId,
        device_id: record.deviceId,
        label: record.label ?? null,
        expires_at: record.expiresAt,
        is_consumed: false,
        created_at: record.createdAt,
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Error creando enrollment token en Supabase: ${errText}`);
    }
  }

  async getEnrollmentToken(token: string): Promise<EnrollmentTokenRecord | null> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/enrollment_tokens?token=eq.${encodeURIComponent(token)}&select=*`,
      {
        headers: this.headers,
      },
    );

    if (!res.ok) return null;
    const rows = (await res.json()) as any[];
    if (!rows || rows.length === 0) return null;

    const row = rows[0];
    return {
      token: row.token,
      merchantId: row.merchant_id,
      deviceId: row.device_id,
      label: row.label ?? undefined,
      expiresAt: Number(row.expires_at),
      isConsumed: Boolean(row.is_consumed),
      createdAt: Number(row.created_at),
    };
  }

  async consumeEnrollmentToken(token: string): Promise<boolean> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/enrollment_tokens?token=eq.${encodeURIComponent(token)}&is_consumed=eq.false`,
      {
        method: 'PATCH',
        headers: this.headers,
        body: JSON.stringify({ is_consumed: true }),
      },
    );

    if (!res.ok) return false;
    const updated = (await res.json()) as any[];
    return Array.isArray(updated) && updated.length > 0;
  }

  async registerDeviceSecret(
    deviceId: string,
    merchantId: string,
    secretHash: string,
    label?: string,
  ): Promise<void> {
    const res = await fetch(`${this.baseUrl}/rest/v1/devices`, {
      method: 'POST',
      headers: {
        ...this.headers,
        Prefer: 'resolution=merge-duplicates,return=representation',
      },
      body: JSON.stringify({
        id: deviceId,
        merchant_id: merchantId,
        secret_hash: secretHash,
        label: label ?? 'Caja Principal',
        status: 'ACTIVE',
        updated_at: new Date().toISOString(),
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Error registrando dispositivo en Supabase: ${errText}`);
    }
  }

  async registerDevice(
    deviceId: string,
    merchantId: string,
    secretHash: string,
    label?: string,
  ): Promise<void> {
    return this.registerDeviceSecret(deviceId, merchantId, secretHash, label);
  }

  async revokeDevice(deviceId: string, merchantId: string): Promise<boolean> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/devices?id=eq.${encodeURIComponent(deviceId)}&merchant_id=eq.${encodeURIComponent(merchantId)}`,
      {
        method: 'PATCH',
        headers: this.headers,
        body: JSON.stringify({ status: 'REVOKED', updated_at: new Date().toISOString() }),
      },
    );

    if (!res.ok) return false;
    const updated = (await res.json()) as any[];
    return Array.isArray(updated) && updated.length > 0;
  }

  async deleteDevice(deviceId: string, merchantId: string): Promise<boolean> {
    // 1. Invalida tokens de enrolamiento asociados a esta caja
    await fetch(
      `${this.baseUrl}/rest/v1/enrollment_tokens?device_id=eq.${encodeURIComponent(deviceId)}`,
      { method: 'DELETE', headers: this.headers },
    ).catch(() => null);

    // 2. Desvincula cajeros asignados exclusivamente a esta caja para que pasen a nivel global
    await fetch(
      `${this.baseUrl}/rest/v1/cashier_recipients?device_id=eq.${encodeURIComponent(deviceId)}`,
      {
        method: 'PATCH',
        headers: this.headers,
        body: JSON.stringify({ device_id: null }),
      },
    ).catch(() => null);

    // 3. Limpia huellas de pago y notificaciones capturadas por esta caja
    await fetch(
      `${this.baseUrl}/rest/v1/payment_fingerprints?device_id=eq.${encodeURIComponent(deviceId)}`,
      { method: 'DELETE', headers: this.headers },
    ).catch(() => null);

    await fetch(
      `${this.baseUrl}/rest/v1/captured_notifications?device_id=eq.${encodeURIComponent(deviceId)}`,
      { method: 'DELETE', headers: this.headers },
    ).catch(() => null);

    // 4. Elimina el dispositivo de la tabla devices
    const res = await fetch(
      `${this.baseUrl}/rest/v1/devices?id=eq.${encodeURIComponent(deviceId)}&merchant_id=eq.${encodeURIComponent(merchantId)}`,
      {
        method: 'DELETE',
        headers: {
          ...this.headers,
          Prefer: 'return=representation',
        },
      },
    );

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Error eliminando dispositivo ${deviceId}: ${errText}`);
    }

    const deleted = (await res.json()) as any[];
    return Array.isArray(deleted) && deleted.length > 0;
  }

  async getDeviceStatus(
    deviceId: string,
  ): Promise<'ACTIVE' | 'REVOKED' | 'NOT_FOUND'> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/devices?id=eq.${encodeURIComponent(deviceId)}&select=status`,
      {
        headers: this.headers,
      },
    );

    if (!res.ok) return 'NOT_FOUND';
    const rows = (await res.json()) as any[];
    if (!rows || rows.length === 0) return 'NOT_FOUND';

    const status = rows[0].status;
    return status === 'ACTIVE' ? 'ACTIVE' : 'REVOKED';
  }

  async getMerchantDevices(
    merchantId: string,
  ): Promise<Array<{ id: string; status: string; label?: string }>> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/devices?merchant_id=eq.${encodeURIComponent(merchantId)}&select=id,status,label`,
      { headers: this.headers },
    );
    if (!res.ok) return [];
    const rows = (await res.json()) as any[];
    return Array.isArray(rows) ? rows : [];
  }

  // -------------------------------------------------------------
  // IDeviceRepository
  // -------------------------------------------------------------

  async getDeviceSecret(deviceId: string): Promise<string | null> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/devices?id=eq.${encodeURIComponent(deviceId)}&status=eq.ACTIVE&select=secret_hash`,
      {
        headers: this.headers,
      },
    );

    if (!res.ok) return null;
    const rows = (await res.json()) as any[];
    if (!rows || rows.length === 0) return null;

    return rows[0].secret_hash ?? null;
  }

  // -------------------------------------------------------------
  // INotificationRepository
  // -------------------------------------------------------------

  async saveReceivedNotification(
    record: StoredNotificationRecord,
  ): Promise<{ id: string }> {
    const res = await fetch(`${this.baseUrl}/rest/v1/captured_notifications`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({
        device_id: record.deviceId,
        wallet_package: record.walletPackage,
        raw_title: record.rawTitle,
        raw_text: record.rawText,
        captured_at: record.capturedAt,
        dispatched_at: record.dispatchedAt,
        received_at: record.receivedAt,
        latency_ms: record.latencyMs,
        is_stale: record.isStale,
        status: record.status,
        amount: record.amount ?? null,
        sender_name: record.senderName ?? null,
        payment_reference: record.paymentReference ?? null,
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Error guardando notificación en Supabase: ${errText}`);
    }

    const inserted = (await res.json()) as any[];
    return { id: inserted[0]?.id ?? 'saved' };
  }

  async getNotificationById(id: string): Promise<StoredNotificationRecord | null> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/captured_notifications?id=eq.${encodeURIComponent(id)}&select=*`,
      { headers: this.headers }
    );
    if (!res.ok) return null;
    const rows = (await res.json()) as any[];
    if (!rows || rows.length === 0) return null;
    const r = rows[0];
    return {
      id: r.id,
      deviceId: r.device_id,
      walletPackage: r.wallet_package,
      rawTitle: r.raw_title,
      rawText: r.raw_text,
      capturedAt: Number(r.captured_at),
      dispatchedAt: Number(r.dispatched_at),
      receivedAt: Number(r.received_at),
      latencyMs: Number(r.latency_ms),
      isStale: Boolean(r.is_stale),
      status: r.status,
      amount: r.amount ? Number(r.amount) : null,
      senderName: r.sender_name ?? null,
      paymentReference: r.payment_reference ?? null,
      createdAt: r.created_at ?? undefined,
    };
  }

  async updateNotification(
    id: string,
    update: PipelineNotificationUpdate,
  ): Promise<void> {
    const body: Record<string, any> = {};
    if (update.status !== undefined) body.status = update.status;
    if (update.amount !== undefined) body.amount = update.amount;
    if (update.senderName !== undefined) body.sender_name = update.senderName;
    if (update.paymentReference !== undefined) body.payment_reference = update.paymentReference;
    if (update.whatsappMessageIds !== undefined) body.whatsapp_message_ids = update.whatsappMessageIds;
    if (update.processedAt !== undefined) body.processed_at = update.processedAt;
    if (Object.keys(body).length === 0) return;
    // Nota: `captured_notifications` no tiene columna `failure_reason` en el esquema actual;
    // evitamos enviarla para que PostgREST no rechace el PATCH con 400 y deje el estado en PROCESSING.

    const res = await fetch(
      `${this.baseUrl}/rest/v1/captured_notifications?id=eq.${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        headers: this.headers,
        body: JSON.stringify(body),
      }
    );

    if (!res.ok) {
      const errText = await res.text();
      console.error(`Error actualizando notificación ${id} (${res.status}): ${errText}`);
    }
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
    try {
      // 1. Obtener los IDs de todos los dispositivos de este comercio
      const devRes = await fetch(
        `${this.baseUrl}/rest/v1/devices?merchant_id=eq.${encodeURIComponent(params.merchantId)}&select=id`,
        { headers: this.headers }
      );
      if (!devRes.ok) return null;
      const devRows = (await devRes.json()) as Array<{ id: string }>;
      const deviceIds = new Set(devRows.map((d) => d.id));
      deviceIds.add(params.currentDeviceId);

      const deviceIdInFilter = Array.from(deviceIds)
        .map((id) => `"${encodeURIComponent(id.replace(/"/g, ''))}"`)
        .join(',');

      const isOfficialBankRef = Boolean(
        params.reference && isUniqueBankTransactionReference(params.reference),
      );

      // 2a. Búsqueda exacta por referencia bancaria oficial única dentro del comercio (sin límite temporal)
      if (isOfficialBankRef && params.reference) {
        const cleanRef = params.reference.trim().toUpperCase();
        const refRes = await fetch(
          `${this.baseUrl}/rest/v1/captured_notifications?device_id=in.(${deviceIdInFilter})&status=in.(PROCESSED,PROCESSING,RECEIVED)&payment_reference=eq.${encodeURIComponent(cleanRef)}&select=id,device_id,amount,sender_name,payment_reference,captured_at,raw_title,raw_text,wallet_package,status,created_at,received_at&limit=5`,
          { headers: this.headers }
        );
        if (refRes.ok) {
          const refRows = (await refRes.json()) as any[];
          for (const row of refRows) {
            if (row.id === params.currentNotificationId) continue;
            if (!deviceIds.has(row.device_id)) continue;
            const rowAmount = row.amount != null ? Number(row.amount) : params.amount;
            if (rowAmount === params.amount) {
              if (
                !shouldYieldToCandidateNotification(
                  {
                    id: row.id,
                    status: row.status,
                    createdAt: row.created_at ?? null,
                    receivedAt: row.received_at != null ? Number(row.received_at) : null,
                  },
                  {
                    id: params.currentNotificationId,
                    createdAt: params.currentCreatedAt ?? null,
                    receivedAt: params.currentReceivedAt ?? null,
                  },
                )
              ) {
                continue;
              }
              return {
                id: row.id,
                deviceId: row.device_id,
                capturedAt: Number(row.captured_at),
                amount: Number(rowAmount),
                paymentReference: row.payment_reference,
                senderName: row.sender_name ?? null,
              };
            }
          }
        }
      }

      // 2b. Buscar notificaciones del MISMO COMERCIO en una ventana ±3 min alrededor de capturedAt
      //     (filtradas directamente en SQL por device_id para no perder candidatos por tráfico global)
      const windowStart = Math.max(0, params.capturedAt - 180_000);
      const windowEnd = params.capturedAt + 180_000;
      const notifRes = await fetch(
        `${this.baseUrl}/rest/v1/captured_notifications?device_id=in.(${deviceIdInFilter})&status=in.(PROCESSED,PROCESSING,RECEIVED)&or=(amount.eq.${params.amount},amount.is.null)&captured_at=gte.${windowStart}&captured_at=lte.${windowEnd}&select=id,device_id,amount,sender_name,payment_reference,captured_at,raw_title,raw_text,wallet_package,status,created_at,received_at&order=captured_at.desc&limit=25`,
        { headers: this.headers }
      );
      if (!notifRes.ok) return null;
      const candidates = (await notifRes.json()) as any[];

      const GENERIC_SENDERS = new Set([
        'transferencia bre b',
        'daviplata',
        'davivienda',
        'bancolombia',
        'nequi',
        'cliente',
        'cliente nequi',
        'cliente daviplata',
        'cliente davivienda',
        'cliente bancolombia',
      ]);

      let cleanSender = '';
      try {
        if (params.senderName) cleanSender = normalizeSenderForFingerprint(params.senderName);
      } catch {}

      const cleanRawText = (params.rawText || '').trim().toLowerCase();

      const evaluateCandidateBase = (row: any) => {
        if (row.id === params.currentNotificationId) return null;
        if (!deviceIds.has(row.device_id)) return null;

        let rowAmount = row.amount != null ? Number(row.amount) : null;
        let parsedRowSender: string | undefined;
        if (rowAmount == null && row.raw_text) {
          try {
            const parsed = parseBankingNotification(
              row.raw_text,
              row.raw_title || '',
              row.wallet_package || undefined,
            );
            if (parsed.success && parsed.payment.amount > 0) {
              rowAmount = parsed.payment.amount;
              parsedRowSender = parsed.payment.senderName;
            }
          } catch {}
        }
        if (rowAmount !== params.amount) return null;

        if (
          !shouldYieldToCandidateNotification(
            {
              id: row.id,
              status: row.status,
              createdAt: row.created_at ?? null,
              receivedAt: row.received_at != null ? Number(row.received_at) : null,
            },
            {
              id: params.currentNotificationId,
              createdAt: params.currentCreatedAt ?? null,
              receivedAt: params.currentReceivedAt ?? null,
            },
          )
        ) {
          return null;
        }

        const rowTime = Number(row.captured_at);
        let rowSender = '';
        const effectiveRowSender = row.sender_name || parsedRowSender || '';
        try {
          if (effectiveRowSender) rowSender = normalizeSenderForFingerprint(effectiveRowSender);
        } catch {}

        const isCompatibleSender =
          !cleanSender ||
          !rowSender ||
          cleanSender === rowSender ||
          GENERIC_SENDERS.has(cleanSender) ||
          GENERIC_SENDERS.has(rowSender);

        const rowRawText = (row.raw_text || '').trim().toLowerCase();
        const isIdenticalRawText = Boolean(cleanRawText && rowRawText && cleanRawText === rowRawText);

        return {
          rowAmount: Number(rowAmount),
          rowTime,
          isCompatibleSender,
          isIdenticalRawText,
        };
      };

      for (const row of candidates) {
        const base = evaluateCandidateBase(row);
        if (!base) continue;

        const { rowAmount, rowTime, isCompatibleSender, isIdenticalRawText } = base;

        // Criterio 1: Misma referencia bancaria explícita de la entidad financiera
        if (
          isOfficialBankRef &&
          params.reference &&
          row.payment_reference &&
          params.reference.trim().toUpperCase() === row.payment_reference.trim().toUpperCase()
        ) {
          return {
            id: row.id,
            deviceId: row.device_id,
            capturedAt: rowTime,
            amount: rowAmount,
            paymentReference: row.payment_reference,
            senderName: row.sender_name ?? null,
          };
        }

        const timeDiff = Math.abs(rowTime - params.capturedAt);

        // Criterio 2: Cruce multicanal (Centinela vs Gmail) para el mismo pago (ventana de 2 minutos)
        const isCrossChannel =
          (row.device_id.startsWith('cloud_email_') && !params.currentDeviceId.startsWith('cloud_email_')) ||
          (!row.device_id.startsWith('cloud_email_') && params.currentDeviceId.startsWith('cloud_email_'));

        if (isCrossChannel && timeDiff <= 120_000) {
          const isBreB =
            /bre-b/i.test(row.raw_title || '') ||
            /bre-b/i.test(params.rawTitle || '') ||
            row.wallet_package === 'com.nequi.inbound.email' ||
            row.wallet_package === 'com.bancolombia.inbound.email' ||
            row.sender_name === 'Transferencia Bre-B' ||
            params.senderName === 'Transferencia Bre-B';

          if (isBreB || isCompatibleSender) {
            return {
              id: row.id,
              deviceId: row.device_id,
              capturedAt: rowTime,
              amount: rowAmount,
              paymentReference: row.payment_reference ?? null,
              senderName: row.sender_name ?? null,
            };
          }
        }

        // Criterio 3: Re-envío duplicado del mismo dispositivo (ventana de 15s)
        // Tolera enriquecimiento previo de nombre genérico (ej. "Transferencia Bre-B" -> nombre real)
        if (row.device_id === params.currentDeviceId && timeDiff <= 15_000) {
          if (isIdenticalRawText || isCompatibleSender) {
            return {
              id: row.id,
              deviceId: row.device_id,
              capturedAt: rowTime,
              amount: rowAmount,
              paymentReference: row.payment_reference ?? null,
              senderName: row.sender_name ?? null,
            };
          }
        }

        // Criterio 4: Mismo pago re-enviado desde otra caja física del mismo comercio
        // (ej. reinstalación de Centinela vinculada a otro device_id leyendo notificaciones previas)
        if (
          row.device_id !== params.currentDeviceId &&
          !isCrossChannel &&
          timeDiff <= 5_000 &&
          (isIdenticalRawText || isCompatibleSender)
        ) {
          return {
            id: row.id,
            deviceId: row.device_id,
            capturedAt: rowTime,
            amount: rowAmount,
            paymentReference: row.payment_reference ?? null,
            senderName: row.sender_name ?? null,
          };
        }
      }

      // 2c. Retraso de operador SMS / correo: si el texto declara una fecha/hora real del pago
      // (>2 min anterior a capturedAt), buscar el pago original alrededor de esa hora real.
      const embeddedTimestampMs = resolveReliableEmbeddedPaymentTimestampMs(
        params.rawText,
        params.capturedAt,
      );
      if (embeddedTimestampMs !== null && params.capturedAt - embeddedTimestampMs > 120_000) {
        const embWindowStart = Math.max(0, embeddedTimestampMs - 180_000);
        const embWindowEnd = params.capturedAt + 180_000;
        const delayedRes = await fetch(
          `${this.baseUrl}/rest/v1/captured_notifications?device_id=in.(${deviceIdInFilter})&status=in.(PROCESSED,PROCESSING,RECEIVED)&or=(amount.eq.${params.amount},amount.is.null)&captured_at=gte.${embWindowStart}&captured_at=lte.${embWindowEnd}&select=id,device_id,amount,sender_name,payment_reference,captured_at,raw_title,raw_text,wallet_package,status,created_at,received_at&order=captured_at.asc&limit=50`,
          { headers: this.headers }
        );
        if (delayedRes.ok) {
          const delayedCandidates = (await delayedRes.json()) as any[];
          for (const row of delayedCandidates) {
            const base = evaluateCandidateBase(row);
            if (!base) continue;

            const { rowAmount, rowTime, isCompatibleSender, isIdenticalRawText } = base;
            if (!isIdenticalRawText && !isCompatibleSender) continue;

            const rowEmbeddedMs = resolveReliableEmbeddedPaymentTimestampMs(row.raw_text, rowTime);
            if (isEmbeddedTimestampMatch(embeddedTimestampMs, rowTime, rowEmbeddedMs)) {
              return {
                id: row.id,
                deviceId: row.device_id,
                capturedAt: rowTime,
                amount: rowAmount,
                paymentReference: row.payment_reference ?? null,
                senderName: row.sender_name ?? null,
              };
            }
          }
        }
      }

      return null;
    } catch (err) {
      console.error('[SupabaseRepository] Error en findRecentDuplicatePayment:', err);
      return null;
    }
  }

  async getLatestGoogleVerification(
    deviceId: string,
  ): Promise<{ code: string; url?: string; receivedAt: number } | null> {
    try {
      const res = await fetch(
        `${this.baseUrl}/rest/v1/captured_notifications?device_id=eq.${encodeURIComponent(deviceId)}&raw_title=eq.VERIFICACION_GMAIL&order=received_at.desc&limit=1&select=*`,
        { headers: this.headers },
      );
      if (!res.ok) return null;
      const rows = (await res.json()) as any[];
      if (!rows || rows.length === 0) return null;
      const rawText = rows[0].raw_text;
      if (!rawText) return null;
      const parsed = JSON.parse(rawText);
      return {
        code: parsed.code || '',
        url: parsed.url,
        receivedAt: Number(rows[0].received_at || Date.now()),
      };
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------
  // IDeviceHealthRepository
  // -------------------------------------------------------------

  async upsertDeviceHeartbeat(record: DeviceHealthRecord): Promise<void> {
    const isoTimestamp = new Date(record.lastSeenAt).toISOString();
    const res = await fetch(
      `${this.baseUrl}/rest/v1/devices?id=eq.${encodeURIComponent(record.deviceId)}`,
      {
        method: 'PATCH',
        headers: this.headers,
        body: JSON.stringify({
          last_heartbeat_at: isoTimestamp,
          updated_at: isoTimestamp,
          status: 'ACTIVE',
        }),
      },
    );
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(
        `Error actualizando heartbeat de dispositivo ${record.deviceId}: ${errText}`,
      );
    }
  }

  async getDeviceHealth(deviceId: string): Promise<DeviceHealthRecord | null> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/devices?id=eq.${encodeURIComponent(deviceId)}&select=*`,
      {
        headers: this.headers,
      },
    );

    if (!res.ok) return null;
    const rows = (await res.json()) as any[];
    if (!rows || rows.length === 0) return null;

    const r = rows[0];
    return {
      deviceId: r.id,
      lastSeenAt: r.last_heartbeat_at ? new Date(r.last_heartbeat_at).getTime() : 0,
      batteryLevel: 100,
      isCharging: false,
      networkType: 'WIFI',
      appVersion: '0.1.0',
      status: r.status === 'ACTIVE' ? 'ONLINE' : 'OFFLINE',
    };
  }

  async findOfflineDevices(
    inactivityThresholdMs: number,
    now: number,
  ): Promise<DeviceHealthRecord[]> {
    const cutoff = new Date(now - inactivityThresholdMs).toISOString();
    const res = await fetch(
      `${this.baseUrl}/rest/v1/devices?last_heartbeat_at=lt.${cutoff}&status=eq.ACTIVE&select=*`,
      {
        headers: this.headers,
      },
    );

    if (!res.ok) return [];
    const rows = (await res.json()) as any[];
    return rows
      .filter((r) => !r.id.startsWith('cloud_email_') && !r.id.startsWith('ios_shortcut_'))
      .map((r) => ({
        deviceId: r.id,
        merchantId: r.merchant_id,
        label: r.label,
        lastSeenAt: new Date(r.last_heartbeat_at).getTime(),
        batteryLevel: 0,
        isCharging: false,
        networkType: 'WIFI',
        appVersion: '0.1.0',
        status: 'OFFLINE',
      }));
  }

  // -------------------------------------------------------------
  // IPaymentFingerprintRepository
  // -------------------------------------------------------------

  async registerFingerprint(
    record: PaymentFingerprintRecord,
  ): Promise<RegisterFingerprintResult> {
    if (record.merchantId) {
      const existingByMerchant = await this.findByMerchantFingerprint(
        record.merchantId,
        record.fingerprint,
      );
      if (existingByMerchant) {
        return { isDuplicate: true, existingRecord: existingByMerchant };
      }
    }

    const existing = await this.findByFingerprint(
      record.deviceId,
      record.fingerprint,
    );
    if (existing) {
      return { isDuplicate: true, existingRecord: existing };
    }

    const payload: Record<string, any> = {
      device_id: record.deviceId,
      payment_fingerprint: record.fingerprint,
      wallet: record.wallet,
      amount: record.amount,
      sender_name: record.senderName,
      captured_at: record.capturedAt,
    };
    if (record.merchantId) {
      payload.merchant_id = record.merchantId;
    }

    let res = await fetch(`${this.baseUrl}/rest/v1/payment_fingerprints`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(payload),
    });

    // Si falló con 400 porque la columna merchant_id no existe en la base de datos de Supabase
    if (res.status === 400 && payload.merchant_id) {
      delete payload.merchant_id;
      res = await fetch(`${this.baseUrl}/rest/v1/payment_fingerprints`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(payload),
      });
    }

    // Únicamente el código HTTP 409 (Conflict) representa un duplicado real de llave única
    if (res.status === 409) {
      const conflictRecord = record.merchantId
        ? await this.findByMerchantFingerprint(record.merchantId, record.fingerprint)
        : await this.findByFingerprint(record.deviceId, record.fingerprint);
      return {
        isDuplicate: true,
        existingRecord: conflictRecord ?? record,
      };
    }

    if (!res.ok) {
      const errText = await res.text();
      console.error(`[SupabaseRepository] Error insertando payment_fingerprints (${res.status}): ${errText}`);
      return { isDuplicate: false };
    }

    return { isDuplicate: false };
  }

  /**
   * Formatea (limpia) las tablas operativas de pruebas (`payment_fingerprints` y
   * `captured_notifications`) para un Dispositivo Centinela específico.
   */
  async resetDeviceTestData(deviceId: string): Promise<{
    deletedFingerprints: number;
    deletedNotifications: number;
  }> {
    const encodedDeviceId = encodeURIComponent(deviceId);

    const fpRes = await fetch(
      `${this.baseUrl}/rest/v1/payment_fingerprints?device_id=eq.${encodedDeviceId}`,
      { method: 'DELETE', headers: this.headers },
    );
    if (!fpRes.ok) {
      const errText = await fpRes.text();
      throw new Error(`Error eliminando huellas de idempotencia: ${errText}`);
    }
    const deletedFp = (await fpRes.json()) as any[];

    const notifRes = await fetch(
      `${this.baseUrl}/rest/v1/captured_notifications?device_id=eq.${encodedDeviceId}`,
      { method: 'DELETE', headers: this.headers },
    );
    if (!notifRes.ok) {
      const errText = await notifRes.text();
      throw new Error(`Error eliminando notificaciones capturadas: ${errText}`);
    }
    const deletedNotifs = (await notifRes.json()) as any[];

    return {
      deletedFingerprints: Array.isArray(deletedFp) ? deletedFp.length : 0,
      deletedNotifications: Array.isArray(deletedNotifs) ? deletedNotifs.length : 0,
    };
  }

  async findByFingerprint(
    deviceId: string,
    fingerprint: string,
  ): Promise<PaymentFingerprintRecord | null> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/payment_fingerprints?device_id=eq.${encodeURIComponent(deviceId)}&payment_fingerprint=eq.${encodeURIComponent(fingerprint)}&select=*`,
      {
        headers: this.headers,
      },
    );

    if (!res.ok) return null;
    const rows = (await res.json()) as any[];
    if (!rows || rows.length === 0) return null;

    const r = rows[0];
    return {
      id: r.id,
      deviceId: r.device_id,
      merchantId: r.merchant_id,
      fingerprint: r.payment_fingerprint,
      wallet: r.wallet,
      amount: Number(r.amount),
      senderName: r.sender_name,
      capturedAt: Number(r.captured_at),
    };
  }

  async findByMerchantFingerprint(
    merchantId: string,
    fingerprint: string,
  ): Promise<PaymentFingerprintRecord | null> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/payment_fingerprints?merchant_id=eq.${encodeURIComponent(merchantId)}&payment_fingerprint=eq.${encodeURIComponent(fingerprint)}&select=*`,
      {
        headers: this.headers,
      },
    );

    if (res.ok) {
      const rows = (await res.json()) as any[];
      if (!rows || rows.length === 0) return null;

      const r = rows[0];
      return {
        id: r.id,
        deviceId: r.device_id,
        merchantId: r.merchant_id ?? merchantId,
        fingerprint: r.payment_fingerprint,
        wallet: r.wallet,
        amount: Number(r.amount),
        senderName: r.sender_name,
        capturedAt: Number(r.captured_at),
      };
    }

    // Fallback de alta resiliencia: si la columna merchant_id aún no ha sido migrada (HTTP 400),
    // consulta payment_fingerprints across TODOS los dispositivos del comercio.
    if (res.status === 400) {
      const merchantDevices = await this.getMerchantDevices(merchantId);
      if (merchantDevices.length === 0) return null;
      const inList = merchantDevices
        .map((d) => `"${encodeURIComponent(d.id.replace(/"/g, ''))}"`)
        .join(',');
      const fallbackRes = await fetch(
        `${this.baseUrl}/rest/v1/payment_fingerprints?device_id=in.(${inList})&payment_fingerprint=eq.${encodeURIComponent(fingerprint)}&select=*&limit=1`,
        { headers: this.headers },
      );
      if (!fallbackRes.ok) return null;
      const rows = (await fallbackRes.json()) as any[];
      if (!rows || rows.length === 0) return null;

      const r = rows[0];
      return {
        id: r.id,
        deviceId: r.device_id,
        merchantId,
        fingerprint: r.payment_fingerprint,
        wallet: r.wallet,
        amount: Number(r.amount),
        senderName: r.sender_name,
        capturedAt: Number(r.captured_at),
      };
    }

    return null;
  }

  // -------------------------------------------------------------
  // IMerchantRoutingRepository
  // -------------------------------------------------------------

  private mapMerchantRow(m: any): Merchant & { ownerId: string } {
    return {
      id: m.id,
      ownerId: m.owner_id,
      name: m.name,
      status: m.status,
      subscriptionStatus: m.subscription_status ?? undefined,
      subscriptionEndsAt: m.subscription_ends_at
        ? new Date(m.subscription_ends_at).getTime()
        : null,
      subscriptionExpiresAt: m.subscription_expires_at
        ? new Date(m.subscription_expires_at).getTime()
        : null,
      planId: m.plan_id ?? null,
      billingPhone: m.billing_phone ?? null,
      createdAt: new Date(m.created_at).getTime(),
      trialWelcomeSentAt: m.trial_welcome_sent_at
        ? new Date(m.trial_welcome_sent_at).getTime()
        : null,
      trialDay5SentAt: m.trial_day5_sent_at
        ? new Date(m.trial_day5_sent_at).getTime()
        : null,
      trialDay6SentAt: m.trial_day6_sent_at
        ? new Date(m.trial_day6_sent_at).getTime()
        : null,
      trialDay7SentAt: m.trial_day7_sent_at
        ? new Date(m.trial_day7_sent_at).getTime()
        : null,
      renewalDay2SentAt: m.renewal_day2_sent_at
        ? new Date(m.renewal_day2_sent_at).getTime()
        : null,
      renewalDay1SentAt: m.renewal_day1_sent_at
        ? new Date(m.renewal_day1_sent_at).getTime()
        : null,
    };
  }

  async getTrialMerchants(): Promise<Merchant[]> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/merchants?subscription_status=eq.TRIAL&select=*`,
      { headers: this.headers },
    );
    if (!res.ok) return [];
    const rows = (await res.json()) as any[];
    if (!Array.isArray(rows)) return [];
    return rows.map((r) => {
      const { ownerId: _ownerId, ...m } = this.mapMerchantRow(r);
      return m;
    });
  }

  async getActiveMerchants(): Promise<Merchant[]> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/merchants?subscription_status=eq.ACTIVE&status=eq.ACTIVE&select=*`,
      { headers: this.headers },
    );
    if (!res.ok) return [];
    const rows = (await res.json()) as any[];
    if (!Array.isArray(rows)) return [];
    return rows.map((r) => {
      const { ownerId: _ownerId, ...m } = this.mapMerchantRow(r);
      return m;
    });
  }

  async recordRenewalNoticeSent(
    merchantId: string,
    noticeType: 'DAY_2' | 'DAY_1',
    timestampIso: string = new Date().toISOString(),
  ): Promise<void> {
    const field = noticeType === 'DAY_2' ? 'renewal_day2_sent_at' : 'renewal_day1_sent_at';
    const res = await fetch(
      `${this.baseUrl}/rest/v1/merchants?id=eq.${encodeURIComponent(merchantId)}`,
      {
        method: 'PATCH',
        headers: this.headers,
        body: JSON.stringify({ [field]: timestampIso }),
      },
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`No se pudo registrar ${field} en merchants (${res.status}): ${errText}`);
    }
  }

  async recordTrialNoticeSent(
    merchantId: string,
    noticeType: 'WELCOME' | 'DAY_5' | 'DAY_6' | 'DAY_7',
    timestampIso: string = new Date().toISOString(),
  ): Promise<void> {
    const field =
      noticeType === 'WELCOME'
        ? 'trial_welcome_sent_at'
        : noticeType === 'DAY_5'
          ? 'trial_day5_sent_at'
          : noticeType === 'DAY_6'
            ? 'trial_day6_sent_at'
            : 'trial_day7_sent_at';

    const res = await fetch(
      `${this.baseUrl}/rest/v1/merchants?id=eq.${encodeURIComponent(merchantId)}`,
      {
        method: 'PATCH',
        headers: this.headers,
        body: JSON.stringify({ [field]: timestampIso }),
      },
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`No se pudo registrar ${field} en merchants (${res.status}): ${errText}`);
    }
  }

  async getMerchantByDeviceId(deviceId: string): Promise<Merchant | null> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/devices?id=eq.${encodeURIComponent(deviceId)}&select=merchants(*)`,
      {
        headers: this.headers,
      },
    );

    if (!res.ok) return null;
    const rows = (await res.json()) as any[];
    if (!rows || rows.length === 0) return null;

    const m = rows[0].merchants;
    if (!m) return null;

    const { ownerId: _ownerId, ...merchant } = this.mapMerchantRow(m);
    return merchant;
  }

  async getMerchantWithOwner(
    merchantId: string,
  ): Promise<(Merchant & { ownerId: string }) | null> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/merchants?id=eq.${encodeURIComponent(merchantId)}&select=*`,
      { headers: this.headers },
    );

    if (!res.ok) return null;
    const rows = (await res.json()) as any[];
    if (!rows || rows.length === 0) return null;

    return this.mapMerchantRow(rows[0]);
  }

  async getMerchantByDeviceWithOwner(
    deviceId: string,
  ): Promise<(Merchant & { ownerId: string }) | null> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/devices?id=eq.${encodeURIComponent(deviceId)}&select=merchants(*)`,
      { headers: this.headers },
    );

    if (!res.ok) return null;
    const rows = (await res.json()) as any[];
    if (!rows || rows.length === 0) return null;

    const m = rows[0].merchants;
    if (!m) return null;

    return this.mapMerchantRow(m);
  }

  async getMerchantsByOwner(ownerId: string): Promise<OwnedMerchantRecord[]> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/merchants?owner_id=eq.${encodeURIComponent(ownerId)}&select=*&order=created_at.asc&limit=1`,
      { headers: this.headers },
    );
    if (!res.ok) {
      return [];
    }
    const rows = (await res.json()) as OwnedMerchantRecord[];
    return Array.isArray(rows) ? rows : [];
  }

  async createMerchantForOwner(
    ownerId: string,
    name: string,
    billingPhone?: string | null,
  ): Promise<{
    data: OwnedMerchantRecord | null;
    status: number;
    errorMessage?: string;
  }> {
    const payload: Record<string, any> = {
      owner_id: ownerId,
      name,
      status: 'ACTIVE',
    };
    if (billingPhone) {
      payload.billing_phone = billingPhone;
    }

    const res = await fetch(`${this.baseUrl}/rest/v1/merchants?select=*`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errText = await res.text();
      return {
        data: null,
        status: res.status,
        errorMessage: errText || `HTTP ${res.status}`,
      };
    }

    const rows = (await res.json()) as OwnedMerchantRecord[];
    return {
      data: rows?.[0] ?? null,
      status: res.status,
    };
  }

  async updateMerchantBillingPhone(
    merchantId: string,
    billingPhone: string | null,
  ): Promise<OwnedMerchantRecord | null> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/merchants?id=eq.${encodeURIComponent(merchantId)}&select=*`,
      {
        method: 'PATCH',
        headers: this.headers,
        body: JSON.stringify({
          billing_phone: billingPhone,
          updated_at: new Date().toISOString(),
        }),
      },
    );
    if (!res.ok) return null;
    const rows = (await res.json()) as OwnedMerchantRecord[];
    return rows?.[0] ?? null;
  }

  async getCashierRecipients(
    merchantId: string,
    deviceId?: string,
  ): Promise<CashierRecipient[]> {
    let url = `${this.baseUrl}/rest/v1/cashier_recipients?merchant_id=eq.${encodeURIComponent(merchantId)}&is_active=eq.true&select=*`;
    if (deviceId) {
      url += `&or=(device_id.is.null,device_id.eq.${encodeURIComponent(deviceId)})`;
    }

    const res = await fetch(url, { headers: this.headers });
    if (!res.ok) return [];

    const rows = (await res.json()) as any[];
    return rows.map((r) => ({
      id: r.id,
      merchantId: r.merchant_id,
      deviceId: r.device_id ?? null,
      name: r.name,
      phoneNumber: r.phone_number,
      isActive: Boolean(r.is_active),
    }));
  }

  // -------------------------------------------------------------
  // INonceCache (Anti-Replay)
  // -------------------------------------------------------------

  async acquireNonce(
    deviceId: string,
    nonce: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    const key = `${deviceId}:${nonce}`;
    const now = Date.now();

    const existingExpiry = this.memoryNonceCache.get(key);
    if (existingExpiry && existingExpiry > now) {
      return false; // Ya consumido
    }

    this.memoryNonceCache.set(key, now + ttlSeconds * 1000);

    // Limpieza oportunista de nonces expirados
    if (this.memoryNonceCache.size > 500) {
      for (const [k, exp] of this.memoryNonceCache.entries()) {
        if (exp <= now) this.memoryNonceCache.delete(k);
      }
    }

    return true;
  }

  // -------------------------------------------------------------
  // IAdminSubscriptionsRepository
  // -------------------------------------------------------------

  async getAllMerchants(): Promise<AdminMerchantRow[]> {
    const res = await fetch(`${this.baseUrl}/rest/v1/merchants?select=*&order=created_at.desc`, {
      headers: this.headers,
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Error obteniendo comercios para Super-Admin (${res.status}): ${errText}`);
    }
    const rows = (await res.json()) as any[];
    return Array.isArray(rows) ? rows : [];
  }

  async getAllDevices(): Promise<AdminDeviceRow[]> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/devices?select=id,merchant_id,label,status,last_heartbeat_at`,
      { headers: this.headers },
    );
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Error obteniendo dispositivos para Super-Admin (${res.status}): ${errText}`);
    }
    const rows = (await res.json()) as any[];
    return Array.isArray(rows) ? rows : [];
  }

  async getMerchantById(merchantId: string): Promise<AdminMerchantRow | null> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/merchants?id=eq.${encodeURIComponent(merchantId)}&select=*`,
      { headers: this.headers },
    );
    if (!res.ok) return null;
    const rows = (await res.json()) as any[];
    if (!rows || rows.length === 0) return null;
    return rows[0] as AdminMerchantRow;
  }

  async updateMerchantSubscription(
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
  ): Promise<AdminMerchantRow | null> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/merchants?id=eq.${encodeURIComponent(merchantId)}`,
      {
        method: 'PATCH',
        headers: this.headers,
        body: JSON.stringify(updates),
      },
    );

    if (!res.ok) {
      const errText = await res.text();
      if (
        (updates.plan_id && errText.includes('plan_id')) ||
        errText.includes('renewal_day2_sent_at') ||
        errText.includes('renewal_day1_sent_at')
      ) {
        const fallbackUpdates = { ...updates };
        if (errText.includes('plan_id')) delete fallbackUpdates.plan_id;
        if (errText.includes('renewal_day2_sent_at')) delete fallbackUpdates.renewal_day2_sent_at;
        if (errText.includes('renewal_day1_sent_at')) delete fallbackUpdates.renewal_day1_sent_at;
        const retryRes = await fetch(
          `${this.baseUrl}/rest/v1/merchants?id=eq.${encodeURIComponent(merchantId)}`,
          {
            method: 'PATCH',
            headers: this.headers,
            body: JSON.stringify(fallbackUpdates),
          },
        );
        if (retryRes.ok) {
          const retryUpdated = (await retryRes.json()) as any[];
          if (Array.isArray(retryUpdated) && retryUpdated.length > 0) {
            return {
              ...retryUpdated[0],
              ...(updates.plan_id ? { plan_id: updates.plan_id } : {}),
            } as AdminMerchantRow;
          }
        }
      }

      throw new Error(
        `Error actualizando suscripción de comercio ${merchantId} (${res.status}): ${errText}`,
      );
    }

    const updated = (await res.json()) as any[];
    if (!Array.isArray(updated) || updated.length === 0) return null;
    return updated[0] as AdminMerchantRow;
  }

  async deleteMerchant(merchantId: string): Promise<boolean> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/merchants?id=eq.${encodeURIComponent(merchantId)}`,
      {
        method: 'DELETE',
        headers: this.headers,
      },
    );

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(
        `Error eliminando comercio ${merchantId} (${res.status}): ${errText}`,
      );
    }

    return true;
  }

  // -------------------------------------------------------------
  // IBillingInvoicesRepository (Ticket 22)
  // -------------------------------------------------------------

  async findMerchantByBillingPhone(normalizedPhone: string): Promise<Merchant | null> {
    const clean = normalizedPhone.trim();
    const noPlus = clean.replace(/^\+/, '');
    const last10 = clean.slice(-10);

    const res = await fetch(
      `${this.baseUrl}/rest/v1/merchants?or=(billing_phone.eq.${encodeURIComponent(clean)},billing_phone.eq.${encodeURIComponent(noPlus)},billing_phone.ilike.*${encodeURIComponent(last10)})&select=*&limit=1`,
      { headers: this.headers },
    );
    if (res.ok) {
      const rows = (await res.json()) as any[];
      if (rows && rows.length > 0) {
        const { ownerId: _ownerId, ...merchant } = this.mapMerchantRow(rows[0]);
        return merchant;
      }
    }

    // Fallback: Si el celular remitente no está configurado en `billing_phone` del comercio,
    // buscar si coincide con el teléfono de algún cajero o dueño registrado en `cashier_recipients`
    const cashierRes = await fetch(
      `${this.baseUrl}/rest/v1/cashier_recipients?or=(phone_number.eq.${encodeURIComponent(clean)},phone_number.eq.${encodeURIComponent(noPlus)},phone_number.ilike.*${encodeURIComponent(last10)})&select=merchant_id&limit=1`,
      { headers: this.headers },
    );
    if (cashierRes.ok) {
      const cRows = (await cashierRes.json()) as any[];
      if (cRows && cRows.length > 0 && cRows[0].merchant_id) {
        return this.findMerchantById(cRows[0].merchant_id);
      }
    }

    return null;
  }

  async findMerchantBySenderName(senderName: string): Promise<Merchant | null> {
    if (!senderName || senderName.trim().length < 3) return null;
    const clean = senderName.trim().toUpperCase();

    // 1. Buscar en cashier_recipients por coincidencia de nombre de cajero o dueño
    const cashierRes = await fetch(
      `${this.baseUrl}/rest/v1/cashier_recipients?select=merchant_id,name`,
      { headers: this.headers },
    );
    if (cashierRes.ok) {
      const cRows = (await cashierRes.json()) as any[];
      if (Array.isArray(cRows)) {
        for (const row of cRows) {
          const cName = (row.name || '').trim().toUpperCase();
          if (cName.length >= 3 && (clean.includes(cName) || cName.includes(clean))) {
            return this.findMerchantById(row.merchant_id);
          }
        }
      }
    }

    // 2. Buscar en merchants por coincidencia con el nombre del comercio
    const merchantRes = await fetch(
      `${this.baseUrl}/rest/v1/merchants?select=*`,
      { headers: this.headers },
    );
    if (merchantRes.ok) {
      const mRows = (await merchantRes.json()) as any[];
      if (Array.isArray(mRows)) {
        for (const row of mRows) {
          const mName = (row.name || '').trim().toUpperCase();
          if (mName.length >= 3 && (clean.includes(mName) || mName.includes(clean))) {
            const { ownerId: _ownerId, ...merchant } = this.mapMerchantRow(row);
            return merchant;
          }
        }
      }
    }

    return null;
  }

  async findMerchantById(merchantId: string): Promise<Merchant | null> {
    const row = await this.getMerchantById(merchantId);
    if (!row) return null;
    const { ownerId: _ownerId, ...merchant } = this.mapMerchantRow(row);
    return merchant;
  }

  async findInvoiceByReference(referenceCode: string): Promise<BillingInvoiceRecord | null> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/billing_invoices?reference_code=ilike.${encodeURIComponent(referenceCode.trim())}&select=*&limit=1`,
      { headers: this.headers },
    );
    if (!res.ok) return null;
    const rows = (await res.json()) as any[];
    if (!rows || rows.length === 0) return null;
    return rows[0] as BillingInvoiceRecord;
  }

  async getPendingInvoiceForMerchant(merchantId: string): Promise<BillingInvoiceRecord | null> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/billing_invoices?merchant_id=eq.${encodeURIComponent(merchantId)}&status=eq.PENDING&order=created_at.desc&select=*&limit=1`,
      { headers: this.headers },
    );
    if (!res.ok) return null;
    const rows = (await res.json()) as any[];
    if (!rows || rows.length === 0) return null;
    return rows[0] as BillingInvoiceRecord;
  }

  async createInvoice(input: CreateBillingInvoiceInput): Promise<BillingInvoiceRecord> {
    const referenceCode = input.referenceCode || generateInvoiceReferenceCode();
    const payload: Record<string, any> = {
      merchant_id: input.merchantId,
      amount_cop: input.amountCop ?? 50_000,
      reference_code: referenceCode,
      status: input.status ?? 'PENDING',
      notification_id: input.notificationId ?? null,
      paid_at: input.paidAt ?? null,
      expires_at: input.expiresAt ?? new Date(Date.now() + 30 * 86_400_000).toISOString(),
    };
    if (input.itemType) payload.item_type = input.itemType;
    if (input.itemDescription) payload.item_description = input.itemDescription;
    if (input.payerName) payload.payer_name = input.payerName;
    if (input.payerPhone) payload.payer_phone = input.payerPhone;

    let res = await fetch(`${this.baseUrl}/rest/v1/billing_invoices`, {
      method: 'POST',
      headers: {
        ...this.headers,
        Prefer: 'return=representation',
      },
      body: JSON.stringify(payload),
    });

    // Fallback si columnas opcionales adicionales no existen en el esquema cache
    if (res.status === 400 && (payload.payer_name || payload.payer_phone || payload.item_type)) {
      delete payload.payer_name;
      delete payload.payer_phone;
      delete payload.item_type;
      delete payload.item_description;
      res = await fetch(`${this.baseUrl}/rest/v1/billing_invoices`, {
        method: 'POST',
        headers: {
          ...this.headers,
          Prefer: 'return=representation',
        },
        body: JSON.stringify(payload),
      });
    }

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Error creando factura comercial (${res.status}): ${err}`);
    }

    const rows = (await res.json()) as any[];
    return rows[0] as BillingInvoiceRecord;
  }

  async markInvoicePaid(
    invoiceId: string,
    notificationId: string,
    paidAtMs: number = Date.now(),
  ): Promise<BillingInvoiceRecord> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/billing_invoices?id=eq.${encodeURIComponent(invoiceId)}`,
      {
        method: 'PATCH',
        headers: {
          ...this.headers,
          Prefer: 'return=representation',
        },
        body: JSON.stringify({
          status: 'PAID',
          notification_id: notificationId,
          paid_at: new Date(paidAtMs).toISOString(),
          updated_at: new Date(paidAtMs).toISOString(),
        }),
      },
    );

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Error marcando factura pagada (${res.status}): ${err}`);
    }

    const rows = (await res.json()) as any[];
    return rows[0] as BillingInvoiceRecord;
  }

  async updateInvoiceStatusByReference(
    referenceCode: string,
    status: string = 'PAID',
    paidAtMs: number = Date.now(),
  ): Promise<BillingInvoiceRecord | null> {
    try {
      const res = await fetch(
        `${this.baseUrl}/rest/v1/billing_invoices?reference_code=ilike.${encodeURIComponent(referenceCode.trim())}`,
        {
          method: 'PATCH',
          headers: {
            ...this.headers,
            Prefer: 'return=representation',
          },
          body: JSON.stringify({
            status,
            paid_at: new Date(paidAtMs).toISOString(),
            updated_at: new Date(paidAtMs).toISOString(),
          }),
        },
      );
      if (!res.ok) return null;
      const rows = (await res.json()) as any[];
      return rows && rows.length > 0 ? (rows[0] as BillingInvoiceRecord) : null;
    } catch {
      return null;
    }
  }

  async extendMerchantSubscription(
    merchantId: string,
    days: number = 30,
    nowMs: number = Date.now(),
    planId?: string,
  ): Promise<{ previousEndsAt: string | null; newEndsAt: string; daysRemaining: number }> {
    const merchant = await this.getMerchantById(merchantId);
    if (!merchant) {
      throw new Error(`Comercio con ID ${merchantId} no encontrado para renovación.`);
    }

    const currentEndsAtMs = resolveSubscriptionEndsAt({
      subscriptionEndsAt: merchant.subscription_ends_at
        ? new Date(merchant.subscription_ends_at).getTime()
        : null,
      subscriptionExpiresAt: merchant.subscription_expires_at
        ? new Date(merchant.subscription_expires_at).getTime()
        : null,
    });

    const baseMs = currentEndsAtMs && currentEndsAtMs > nowMs ? currentEndsAtMs : nowMs;
    const endsAtMs = baseMs + days * 86_400_000;
    const iso = new Date(endsAtMs).toISOString();

    const updatePayload: Record<string, any> = {
      subscription_status: 'ACTIVE',
      subscription_ends_at: iso,
      subscription_expires_at: iso,
      status: 'ACTIVE',
      renewal_day2_sent_at: null,
      renewal_day1_sent_at: null,
      updated_at: new Date(nowMs).toISOString(),
    };

    if (planId) {
      updatePayload.plan_id = planId;
    }

    await this.updateMerchantSubscription(merchantId, updatePayload);

    const daysRemaining = Math.max(1, Math.ceil((endsAtMs - nowMs) / 86_400_000));

    return {
      previousEndsAt: currentEndsAtMs ? new Date(currentEndsAtMs).toISOString() : null,
      newEndsAt: iso,
      daysRemaining,
    };
  }

  async applyAddonPurchase(
    merchantId: string,
    addonType: 'addon_alerts' | 'addon_cashier',
    amountCop: number,
    notificationId?: string,
    nowMs: number = Date.now(),
  ): Promise<{ extraAlerts: number; extraCashiers: number }> {
    const merchant = await this.getMerchantById(merchantId);
    if (!merchant) {
      throw new Error(`Comercio con ID ${merchantId} no encontrado para aplicar add-on.`);
    }

    let extraAlertsDelta = 0;
    let extraCashiersDelta = 0;

    if (addonType === 'addon_alerts') {
      extraAlertsDelta = 1000;
    } else if (addonType === 'addon_cashier') {
      extraCashiersDelta = 1;
      extraAlertsDelta = 1200;
    }

    const currentExtraAlerts = (merchant as any).extra_alerts_quota || 0;
    const currentExtraCashiers = (merchant as any).extra_cashiers_quota || 0;
    const newExtraAlerts = currentExtraAlerts + extraAlertsDelta;
    const newExtraCashiers = currentExtraCashiers + extraCashiersDelta;

    const updatePayload: Record<string, any> = {
      extra_alerts_quota: newExtraAlerts,
      extra_cashiers_quota: newExtraCashiers,
      updated_at: new Date(nowMs).toISOString(),
    };

    if ((merchant as any).whatsapp_quota_status === 'paused_100') {
      updatePayload.whatsapp_quota_status = 'normal';
      updatePayload.whatsapp_paused_at = null;
    }

    await this.updateMerchantSubscription(merchantId, updatePayload);

    // Registro de auditoría opcional en merchant_addons si existe la tabla
    try {
      await fetch(`${this.baseUrl}/rest/v1/merchant_addons`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify({
          merchant_id: merchantId,
          addon_type: addonType === 'addon_alerts' ? 'extra_alerts_1000' : 'extra_cashier_1',
          price_cop: amountCop,
          status: 'active',
          extra_alerts: extraAlertsDelta,
          extra_cashiers: extraCashiersDelta,
          notification_id: notificationId || null,
        }),
      });
    } catch {
      // Ignorar si el endpoint REST no está activo
    }

    return {
      extraAlerts: newExtraAlerts,
      extraCashiers: newExtraCashiers,
    };
  }

  // ==========================================
  // WHATSAPP USAGE & QUOTA TRACKING (Fase 4)
  // ==========================================

  async getMerchantUsage(
    merchantId: string,
    nowMs: number = Date.now(),
  ): Promise<import('../pipeline/types.js').MerchantUsageRecord> {
    const merchant = await this.getMerchantById(merchantId);
    const planId = merchant?.plan_id || 'emprendedor';
    let baseCap = 1500;
    if (planId === 'pro') baseCap = 7500;
    else if (planId === 'negocio') baseCap = 3500;
    if ((merchant as any)?.monthly_alerts_cap && Number((merchant as any).monthly_alerts_cap) > 0) {
      baseCap = Number((merchant as any).monthly_alerts_cap);
    }
    const extraAlerts = Number((merchant as any)?.extra_alerts_quota || 0);
    const quotaAlerts = baseCap + extraAlerts;

    let countedAlerts = 0;
    try {
      const devRes = await fetch(
        `${this.baseUrl}/rest/v1/devices?merchant_id=eq.${encodeURIComponent(merchantId)}&select=id`,
        { headers: this.headers },
      );
      if (devRes.ok) {
        const devRows = (await devRes.json()) as Array<{ id: string }>;
        if (Array.isArray(devRows) && devRows.length > 0) {
          const inList = devRows.map((d) => `"${String(d.id).replace(/"/g, '')}"`).join(',');
          const monthStartIso = getColombiaMonthStartIso(nowMs);
          const notifRes = await fetch(
            `${this.baseUrl}/rest/v1/captured_notifications?device_id=in.(${encodeURIComponent(
              inList,
            )})&whatsapp_message_ids=not.is.null&created_at=gte.${encodeURIComponent(
              monthStartIso,
            )}&select=whatsapp_message_ids&limit=10000`,
            { headers: this.headers },
          );
          if (notifRes.ok) {
            const notifRows = (await notifRes.json()) as Array<{ whatsapp_message_ids?: unknown }>;
            if (Array.isArray(notifRows)) {
              for (const row of notifRows) {
                if (Array.isArray(row.whatsapp_message_ids)) {
                  countedAlerts += row.whatsapp_message_ids.length;
                }
              }
            }
          }
        }
      }
    } catch (err) {
      console.warn('Advertencia calculando alertas mensuales desde captured_notifications:', err);
    }

    const storedUsed = Number((merchant as any)?.monthly_alerts_used || 0);
    return {
      usedAlerts: Math.max(countedAlerts, storedUsed),
      quotaAlerts,
      planId,
    };
  }

  async recordWhatsAppDispatch(params: {
    merchantId: string;
    cashierPhone: string;
    wamid?: string;
    category?: string;
    estimatedCostCop?: number;
    notificationId?: string;
  }): Promise<void> {
    // El conteo oficial se consolida de forma exacta en captured_notifications.whatsapp_message_ids.
    // Adicionalmente intentamos registrar en whatsapp_usage_logs si la tabla opcional está activa.
    try {
      await fetch(`${this.baseUrl}/rest/v1/whatsapp_usage_logs`, {
        method: 'POST',
        headers: {
          ...this.headers,
          Prefer: 'return=minimal',
        },
        body: JSON.stringify({
          merchant_id: params.merchantId,
          cashier_phone: params.cashierPhone,
          wamid: params.wamid || null,
          category: params.category || 'utility',
          estimated_cost_cop: params.estimatedCostCop ?? 2.95,
          status: 'sent',
          notification_id: params.notificationId || null,
        }),
      });
    } catch {
      // No bloquear despacho si whatsapp_usage_logs no existe en el entorno
    }
  }

  async getMonthlyWhatsAppUsageByMerchant(
    nowMs: number = Date.now(),
    preloadedDevices?: AdminDeviceRow[],
  ): Promise<Map<string, { alertsUsed: number; paymentsNotified: number }>> {
    const result = new Map<string, { alertsUsed: number; paymentsNotified: number }>();
    try {
      const devices = preloadedDevices ?? (await this.getAllDevices());
      if (!devices || devices.length === 0) return result;

      const devToMerchant = new Map<string, string>();
      for (const d of devices) {
        if (d.id && d.merchant_id) devToMerchant.set(d.id, d.merchant_id);
      }

      const monthStartIso = getColombiaMonthStartIso(nowMs);
      const res = await fetch(
        `${this.baseUrl}/rest/v1/captured_notifications?whatsapp_message_ids=not.is.null&created_at=gte.${encodeURIComponent(
          monthStartIso,
        )}&select=device_id,whatsapp_message_ids&limit=20000`,
        { headers: this.headers },
      );
      if (!res.ok) return result;

      const rows = (await res.json()) as Array<{
        device_id?: string;
        whatsapp_message_ids?: unknown;
      }>;
      if (!Array.isArray(rows)) return result;

      for (const row of rows) {
        if (!row.device_id || !Array.isArray(row.whatsapp_message_ids)) continue;
        const count = row.whatsapp_message_ids.length;
        if (count <= 0) continue;
        const merchantId = devToMerchant.get(row.device_id);
        if (!merchantId) continue;

        const current = result.get(merchantId) ?? { alertsUsed: 0, paymentsNotified: 0 };
        current.alertsUsed += count;
        current.paymentsNotified += 1;
        result.set(merchantId, current);
      }
    } catch (err) {
      console.warn('Advertencia agregando consumo mensual WhatsApp para Admin:', err);
    }
    return result;
  }

  // ==========================================
  // WEB PUSH SUBSCRIPTIONS (Fase 2)
  // ==========================================

  async saveSubscription(subscription: import('../push/types.js').WebPushSubscription): Promise<void> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/web_push_subscriptions?on_conflict=endpoint`,
      {
        method: 'POST',
        headers: {
          ...this.headers,
          Prefer: 'resolution=merge-duplicates,return=minimal',
        },
        body: JSON.stringify({
          merchant_id: subscription.merchantId,
          endpoint: subscription.endpoint,
          p256dh: subscription.keys.p256dh,
          auth: subscription.keys.auth,
          user_agent: subscription.userAgent || null,
          updated_at: new Date().toISOString(),
        }),
      },
    );
    if (!res.ok) {
      const err = await res.text();
      console.error('Error guardando web_push_subscription:', res.status, err);
      throw new Error(`Error guardando suscripción Web Push (${res.status}): ${err}`);
    }

    // Si es un token FCM nativo de Android, limpiar tokens FCM anteriores del mismo deviceId tras reinstalaciones
    if (
      subscription.keys.p256dh === 'fcm_native' &&
      subscription.endpoint.startsWith('fcm://') &&
      subscription.keys.auth
    ) {
      try {
        await fetch(
          `${this.baseUrl}/rest/v1/web_push_subscriptions?merchant_id=eq.${encodeURIComponent(
            subscription.merchantId,
          )}&p256dh=eq.fcm_native&auth=eq.${encodeURIComponent(
            subscription.keys.auth,
          )}&endpoint=neq.${encodeURIComponent(subscription.endpoint)}`,
          {
            method: 'DELETE',
            headers: this.headers,
          },
        );
      } catch {
        // Limpieza oportunista no bloqueante
      }
    }
  }

  async deleteSubscription(endpoint: string): Promise<void> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/web_push_subscriptions?endpoint=eq.${encodeURIComponent(endpoint)}`,
      {
        method: 'DELETE',
        headers: this.headers,
      },
    );
    if (!res.ok) {
      const err = await res.text();
      console.warn('Advertencia eliminando web_push_subscription:', res.status, err);
    }
  }

  async getSubscriptionsByMerchantId(
    merchantId: string,
  ): Promise<import('../push/types.js').WebPushSubscription[]> {
    try {
      const res = await fetch(
        `${this.baseUrl}/rest/v1/web_push_subscriptions?merchant_id=eq.${encodeURIComponent(
          merchantId,
        )}&select=id,merchant_id,endpoint,p256dh,auth,user_agent,created_at`,
        { headers: this.headers },
      );
      if (!res.ok) {
        const err = await res.text();
        console.error('Error consultando web_push_subscriptions:', res.status, err);
        return [];
      }
      const rows = (await res.json()) as any[];
      if (!Array.isArray(rows)) return [];
      return rows.map((r) => ({
        id: r.id,
        merchantId: r.merchant_id,
        endpoint: r.endpoint,
        keys: {
          p256dh: r.p256dh,
          auth: r.auth,
        },
        userAgent: r.user_agent,
        createdAt: r.created_at ? new Date(r.created_at).getTime() : undefined,
      }));
    } catch (err) {
      console.error('Error de red consultando web_push_subscriptions:', err);
      return [];
    }
  }

  // ==========================================
  // MÓDULO CONTABLE Y COMISIONISTAS SUPER-ADMIN (IAdminFinanceRepository)
  // ==========================================

  private isMissingFinanceSchemaError(status: number, errText: string): boolean {
    return (
      status === 404 ||
      errText.includes('PGRST205') ||
      errText.includes('PGRST204') ||
      errText.includes('does not exist')
    );
  }

  private mapSalesAgentRow(row: any): SalesAgentRecord {
    return {
      id: String(row.id),
      name: String(row.name ?? ''),
      phone: row.phone ?? null,
      payoutAccount: row.payout_account ?? null,
      firstPaymentRate: Number(row.first_payment_rate ?? 70),
      secondPaymentRate: Number(row.second_payment_rate ?? 30),
      status: row.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
      notes: row.notes ?? null,
      createdAt: String(row.created_at ?? new Date().toISOString()),
      updatedAt: String(row.updated_at ?? row.created_at ?? new Date().toISOString()),
    };
  }

  private mapLedgerEntryRow(row: any): LedgerEntryRecord {
    return {
      id: String(row.id),
      entryDate: String(row.entry_date ?? '').slice(0, 10),
      entryType: row.entry_type === 'EXPENSE' ? 'EXPENSE' : 'INCOME',
      category: String(row.category ?? 'other_expense'),
      description: String(row.description ?? ''),
      listPriceCop: Number(row.list_price_cop ?? 0),
      discountCop: Number(row.discount_cop ?? 0),
      amountCop: Number(row.amount_cop ?? 0),
      billingCycle: row.billing_cycle ?? null,
      paymentMethod: String(row.payment_method ?? 'nequi'),
      merchantId: row.merchant_id ?? null,
      salesAgentId: row.sales_agent_id ?? null,
      invoiceReference: row.invoice_reference ?? null,
      notes: row.notes ?? null,
      createdAt: String(row.created_at ?? new Date().toISOString()),
    };
  }

  private mapCommissionRow(row: any): CommissionRecord {
    return {
      id: String(row.id),
      salesAgentId: String(row.sales_agent_id),
      merchantId: String(row.merchant_id),
      ledgerEntryId: row.ledger_entry_id ?? null,
      paymentNumber: Number(row.payment_number ?? 1),
      commissionType:
        row.commission_type === 'MANUAL_ANNUAL' || row.commission_type === 'MANUAL_CUSTOM'
          ? row.commission_type
          : 'AUTO_MONTHLY',
      planId: row.plan_id ?? null,
      baseAmountCop: Number(row.base_amount_cop ?? 0),
      ratePct: Number(row.rate_pct ?? 0),
      commissionAmountCop: Number(row.commission_amount_cop ?? 0),
      status:
        row.status === 'PAID' || row.status === 'CANCELLED' ? row.status : 'PENDING',
      earnedDate: String(row.earned_date ?? '').slice(0, 10),
      paidAt: row.paid_at ?? null,
      payoutLedgerEntryId: row.payout_ledger_entry_id ?? null,
      notes: row.notes ?? null,
      createdAt: String(row.created_at ?? new Date().toISOString()),
      updatedAt: String(row.updated_at ?? row.created_at ?? new Date().toISOString()),
    };
  }

  async getAllSalesAgents(): Promise<SalesAgentRecord[]> {
    try {
      const res = await fetch(
        `${this.baseUrl}/rest/v1/admin_sales_agents?select=*&order=created_at.desc`,
        { headers: this.headers },
      );
      if (!res.ok) {
        const errText = await res.text();
        if (this.isMissingFinanceSchemaError(res.status, errText)) return [];
        throw new Error(`Error leyendo comisionistas (${res.status}): ${errText}`);
      }
      const rows = (await res.json()) as any[];
      return Array.isArray(rows) ? rows.map((r) => this.mapSalesAgentRow(r)) : [];
    } catch (err: any) {
      if (String(err?.message || '').includes('Falta ejecutar')) throw err;
      console.warn('Advertencia leyendo admin_sales_agents:', err);
      return [];
    }
  }

  async upsertSalesAgent(input: UpsertSalesAgentInput): Promise<SalesAgentRecord> {
    const nowIso = new Date().toISOString();
    const payload: Record<string, any> = {
      name: input.name.trim(),
      phone: input.phone ?? null,
      payout_account: input.payoutAccount ?? null,
      first_payment_rate: Number(input.firstPaymentRate ?? 70),
      second_payment_rate: Number(input.secondPaymentRate ?? 30),
      status: input.status ?? 'ACTIVE',
      notes: input.notes ?? null,
      updated_at: nowIso,
    };

    const url = input.id
      ? `${this.baseUrl}/rest/v1/admin_sales_agents?id=eq.${encodeURIComponent(input.id)}`
      : `${this.baseUrl}/rest/v1/admin_sales_agents`;
    const method = input.id ? 'PATCH' : 'POST';

    const res = await fetch(url, {
      method,
      headers: this.headers,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errText = await res.text();
      if (this.isMissingFinanceSchemaError(res.status, errText)) {
        throw new Error(
          'Falta ejecutar la migración SQL 20261201000001_superadmin_finance_accounting.sql en Supabase para guardar comisionistas.',
        );
      }
      throw new Error(`Error guardando comisionista (${res.status}): ${errText}`);
    }

    const rows = (await res.json()) as any[];
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error('No se recibió respuesta del comisionista guardado.');
    }
    return this.mapSalesAgentRow(rows[0]);
  }

  async deleteSalesAgent(agentId: string): Promise<boolean> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/admin_sales_agents?id=eq.${encodeURIComponent(agentId)}`,
      {
        method: 'DELETE',
        headers: this.headers,
      },
    );
    if (!res.ok) {
      const errText = await res.text();
      if (res.status === 409) {
        throw new Error(
          'No se puede eliminar este comisionista porque tiene comisiones registradas. Cámbialo a INACTIVO en su lugar.',
        );
      }
      throw new Error(`Error eliminando comisionista (${res.status}): ${errText}`);
    }
    return true;
  }

  async updateMerchantAttribution(
    merchantId: string,
    attribution: {
      salesAgentId?: string | null;
      acquisitionChannel?: string;
    },
  ): Promise<void> {
    const updates: Record<string, any> = {
      updated_at: new Date().toISOString(),
    };
    if (attribution.salesAgentId !== undefined) {
      updates.sales_agent_id = attribution.salesAgentId || null;
    }
    if (attribution.acquisitionChannel !== undefined) {
      updates.acquisition_channel = attribution.acquisitionChannel || 'directo';
    }

    const res = await fetch(
      `${this.baseUrl}/rest/v1/merchants?id=eq.${encodeURIComponent(merchantId)}`,
      {
        method: 'PATCH',
        headers: this.headers,
        body: JSON.stringify(updates),
      },
    );

    if (!res.ok) {
      const errText = await res.text();
      if (this.isMissingFinanceSchemaError(res.status, errText)) {
        throw new Error(
          'Falta ejecutar la migración SQL 20261201000001_superadmin_finance_accounting.sql en Supabase (columnas sales_agent_id / acquisition_channel).',
        );
      }
      throw new Error(`Error actualizando atribución del comercio (${res.status}): ${errText}`);
    }
  }

  async getLedgerEntries(filter?: {
    fromDate?: string;
    toDate?: string;
  }): Promise<LedgerEntryRecord[]> {
    try {
      const params = new URLSearchParams();
      params.set('select', '*');
      params.set('order', 'entry_date.desc,created_at.desc');
      if (filter?.fromDate) {
        params.append('entry_date', `gte.${filter.fromDate}`);
      }
      if (filter?.toDate) {
        params.append('entry_date', `lte.${filter.toDate}`);
      }

      const res = await fetch(`${this.baseUrl}/rest/v1/admin_ledger_entries?${params.toString()}`, {
        headers: this.headers,
      });
      if (!res.ok) {
        const errText = await res.text();
        if (this.isMissingFinanceSchemaError(res.status, errText)) return [];
        throw new Error(`Error consultando libro contable (${res.status}): ${errText}`);
      }
      const rows = (await res.json()) as any[];
      return Array.isArray(rows) ? rows.map((r) => this.mapLedgerEntryRow(r)) : [];
    } catch (err) {
      console.warn('Advertencia leyendo admin_ledger_entries:', err);
      return [];
    }
  }

  async createLedgerEntry(input: CreateLedgerEntryInput): Promise<LedgerEntryRecord> {
    const payload = {
      entry_date: input.entryDate || new Date(Date.now() - 5 * 3600_000).toISOString().slice(0, 10),
      entry_type: input.entryType,
      category: input.category,
      description: input.description.trim(),
      list_price_cop: Math.max(0, Math.round(input.listPriceCop ?? input.amountCop)),
      discount_cop: Math.max(0, Math.round(input.discountCop ?? 0)),
      amount_cop: Math.max(0, Math.round(input.amountCop)),
      billing_cycle: input.billingCycle ?? null,
      payment_method: input.paymentMethod ?? 'nequi',
      merchant_id: input.merchantId ?? null,
      sales_agent_id: input.salesAgentId ?? null,
      invoice_reference: input.invoiceReference ?? null,
      notes: input.notes ?? null,
    };

    const res = await fetch(`${this.baseUrl}/rest/v1/admin_ledger_entries`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errText = await res.text();
      if (this.isMissingFinanceSchemaError(res.status, errText)) {
        throw new Error(
          'Falta ejecutar la migración SQL 20261201000001_superadmin_finance_accounting.sql en Supabase para registrar movimientos contables.',
        );
      }
      throw new Error(`Error creando movimiento contable (${res.status}): ${errText}`);
    }

    const rows = (await res.json()) as any[];
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error('No se recibió el movimiento contable creado.');
    }
    return this.mapLedgerEntryRow(rows[0]);
  }

  async deleteLedgerEntry(entryId: string): Promise<boolean> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/admin_ledger_entries?id=eq.${encodeURIComponent(entryId)}`,
      {
        method: 'DELETE',
        headers: this.headers,
      },
    );
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Error eliminando movimiento contable (${res.status}): ${errText}`);
    }
    return true;
  }

  async getCommissionRecords(): Promise<CommissionRecord[]> {
    try {
      const res = await fetch(
        `${this.baseUrl}/rest/v1/admin_commission_records?select=*&order=earned_date.desc,created_at.desc`,
        { headers: this.headers },
      );
      if (!res.ok) {
        const errText = await res.text();
        if (this.isMissingFinanceSchemaError(res.status, errText)) return [];
        throw new Error(`Error consultando comisiones (${res.status}): ${errText}`);
      }
      const rows = (await res.json()) as any[];
      return Array.isArray(rows) ? rows.map((r) => this.mapCommissionRow(r)) : [];
    } catch (err) {
      console.warn('Advertencia leyendo admin_commission_records:', err);
      return [];
    }
  }

  async createCommissionRecord(input: CreateCommissionInput): Promise<CommissionRecord> {
    const payload = {
      sales_agent_id: input.salesAgentId,
      merchant_id: input.merchantId,
      ledger_entry_id: input.ledgerEntryId ?? null,
      payment_number: Math.max(1, Math.round(input.paymentNumber ?? 1)),
      commission_type: input.commissionType,
      plan_id: input.planId ?? null,
      base_amount_cop: Math.max(0, Math.round(input.baseAmountCop)),
      rate_pct: Number(input.ratePct ?? 0),
      commission_amount_cop: Math.max(0, Math.round(input.commissionAmountCop)),
      status: input.status ?? 'PENDING',
      earned_date: input.earnedDate || new Date(Date.now() - 5 * 3600_000).toISOString().slice(0, 10),
      notes: input.notes ?? null,
    };

    const res = await fetch(`${this.baseUrl}/rest/v1/admin_commission_records`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errText = await res.text();
      if (this.isMissingFinanceSchemaError(res.status, errText)) {
        throw new Error(
          'Falta ejecutar la migración SQL 20261201000001_superadmin_finance_accounting.sql en Supabase para registrar comisiones.',
        );
      }
      throw new Error(`Error creando registro de comisión (${res.status}): ${errText}`);
    }

    const rows = (await res.json()) as any[];
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error('No se recibió la comisión creada.');
    }
    return this.mapCommissionRow(rows[0]);
  }

  async countAutoMonthlyCommissionsForMerchant(merchantId: string): Promise<number> {
    try {
      const res = await fetch(
        `${this.baseUrl}/rest/v1/admin_commission_records?merchant_id=eq.${encodeURIComponent(
          merchantId,
        )}&commission_type=eq.AUTO_MONTHLY&status=neq.CANCELLED&select=id`,
        { headers: this.headers },
      );
      if (!res.ok) return 0;
      const rows = (await res.json()) as any[];
      return Array.isArray(rows) ? rows.length : 0;
    } catch {
      return 0;
    }
  }

  async markCommissionsPaid(params: {
    commissionIds: string[];
    paidAtIso: string;
    payoutLedgerEntryId: string;
  }): Promise<CommissionRecord[]> {
    if (!params.commissionIds || params.commissionIds.length === 0) return [];
    const inClause = params.commissionIds.map((id) => encodeURIComponent(id)).join(',');
    const res = await fetch(
      `${this.baseUrl}/rest/v1/admin_commission_records?id=in.(${inClause})`,
      {
        method: 'PATCH',
        headers: this.headers,
        body: JSON.stringify({
          status: 'PAID',
          paid_at: params.paidAtIso,
          payout_ledger_entry_id: params.payoutLedgerEntryId,
          updated_at: params.paidAtIso,
        }),
      },
    );
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Error liquidando comisiones (${res.status}): ${errText}`);
    }
    const rows = (await res.json()) as any[];
    return Array.isArray(rows) ? rows.map((r) => this.mapCommissionRow(r)) : [];
  }

  async cancelCommissionRecord(commissionId: string): Promise<boolean> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/admin_commission_records?id=eq.${encodeURIComponent(commissionId)}`,
      {
        method: 'PATCH',
        headers: this.headers,
        body: JSON.stringify({
          status: 'CANCELLED',
          updated_at: new Date().toISOString(),
        }),
      },
    );
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Error anulando comisión (${res.status}): ${errText}`);
    }
    return true;
  }
}
