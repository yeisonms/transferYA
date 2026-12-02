import type { IncomingMessage, ServerResponse } from 'node:http';
import { requireSuperAdminSession } from '../../../src/backend/admin/auth.js';
import {
  getAdminFinanceSnapshot,
  handleAdminFinanceAction,
  isAdminFinanceGlobalAction,
} from '../../../src/backend/admin/finance.js';
import {
  applySubscriptionAction,
  listAdminMerchants,
} from '../../../src/backend/admin/subscriptions.js';
import type { AdminSubscriptionActionPayload } from '../../../src/backend/admin/types.js';
import { TrialNurtureService } from '../../../src/backend/billing/trial-nurture.js';
import {
  getSupabaseEnvConfig,
  getSupabaseRepository,
} from '../../../src/backend/supabase/client.js';
import { WhatsAppCloudApiClient } from '../../../src/whatsapp/client.js';

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse,
) {
  res.setHeader('Content-Type', 'application/json');

  if (req.method !== 'GET' && req.method !== 'POST') {
    res.statusCode = 405;
    res.end(
      JSON.stringify({
        success: false,
        error: 'METHOD_NOT_ALLOWED',
        message: 'Método HTTP no permitido. Use GET o POST.',
      }),
    );
    return;
  }

  const { supabaseUrl, anonKey } = getSupabaseEnvConfig();
  const authConfig = { supabaseUrl, supabaseKey: anonKey };

  // 1. Verificación de permisos de Super Admin (Mursat)
  const authResult = await requireSuperAdminSession(
    { headers: req.headers as Record<string, string | undefined> },
    authConfig,
  );

  if (!authResult.authorized) {
    res.statusCode = authResult.statusCode;
    res.end(
      JSON.stringify({
        success: false,
        error: authResult.error,
        message: authResult.message,
      }),
    );
    return;
  }

  const repo = getSupabaseRepository();

  try {
    if (req.method === 'GET') {
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const resource = reqUrl.searchParams.get('resource');

      if (resource === 'finance') {
        const fromDate = reqUrl.searchParams.get('fromDate') || undefined;
        const toDate = reqUrl.searchParams.get('toDate') || undefined;
        const [merchants, snapshot] = await Promise.all([
          listAdminMerchants(repo),
          getAdminFinanceSnapshot(repo, { fromDate, toDate }),
        ]);

        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            adminUser: {
              id: authResult.user.id,
              email: authResult.user.email,
            },
            merchants,
            ...snapshot,
          }),
        );
        return;
      }

      const merchants = await listAdminMerchants(repo);
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          success: true,
          adminUser: {
            id: authResult.user.id,
            email: authResult.user.email,
          },
          merchants,
        }),
      );
      return;
    }

    // POST /api/v1/admin/subscriptions
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    const rawBody = Buffer.concat(chunks).toString('utf-8');
    const payload = (rawBody ? JSON.parse(rawBody) : {}) as AdminSubscriptionActionPayload &
      Record<string, any>;

    if (isAdminFinanceGlobalAction(payload?.action)) {
      const finResult = await handleAdminFinanceAction(repo, payload);
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          success: true,
          message: finResult.message,
          data: finResult.data,
        }),
      );
      return;
    }

    if (!payload.merchantId || !payload.action) {
      res.statusCode = 400;
      res.end(
        JSON.stringify({
          success: false,
          error: 'BAD_REQUEST',
          message: 'Se requieren merchantId y action en el cuerpo de la petición.',
        }),
      );
      return;
    }

    if (payload.action === 'TRIGGER_TRIAL_NURTURE') {
      const whatsappClient = new WhatsAppCloudApiClient({
        accessToken:
          process.env.META_WHATSAPP_TOKEN ||
          'EAAalAQFm5uEBTF5PTndwu9EPvlVg4SAb6pFzXECWCCUKmSnafqr6UiA0KHZCfq9R5WjYIr0z3b7ZCUHu5EPeaja9xj87NZBjQsRdDm9tDBxqxkbx8t4nOauzAJdVsaMPIq9U4CKfxA9HGHQjCtOTMvCyoLNkX6FZCEVZAc6otELlUyGEczzZAqyoj0WYLspwZDZD',
        phoneNumberId: process.env.META_PHONE_NUMBER_ID || '1541112255749953',
      });
      const nurture = new TrialNurtureService({ repository: repo, whatsappClient });
      const trialRes = await nurture.dispatchManualTrialNotice(
        payload.merchantId,
        payload.trialStep || 'AUTO',
      );
      const updatedMerchants = await listAdminMerchants(repo);
      const merchantSummary = updatedMerchants.find((m) => m.id === payload.merchantId) ?? null;

      if (!trialRes.sent) {
        res.statusCode = 400;
        res.end(
          JSON.stringify({
            success: false,
            error: 'WHATSAPP_DELIVERY_FAILED',
            message: `No se pudo enviar seguimiento ${trialRes.step} a ${trialRes.phone}. ${trialRes.errorDetails || 'Verifica plantilla/token en Meta WhatsApp.'}`,
            merchant: merchantSummary,
            trialResult: trialRes,
          }),
        );
        return;
      }

      res.statusCode = 200;
      res.end(
        JSON.stringify({
          success: true,
          merchant: merchantSummary,
          merchantId: payload.merchantId,
          trialResult: trialRes,
          message: trialRes.usedTextFallback
            ? `⚠️ Falta plantilla aprobada en Meta (${trialRes.templateError || '132001'}). Enviado solo como texto libre a ${trialRes.phone}: solo llega si ese número escribió al bot en las últimas 24h.`
            : `WhatsApp Trial (${trialRes.step}) enviado vía plantilla a ${trialRes.phone} (ID: ${trialRes.messageId || 'OK'}).`,
        }),
      );
      return;
    }

    if (payload.action === 'TRIGGER_RENEWAL_REMINDER') {
      const whatsappClient = new WhatsAppCloudApiClient({
        accessToken:
          process.env.META_WHATSAPP_TOKEN ||
          'EAAalAQFm5uEBTF5PTndwu9EPvlVg4SAb6pFzXECWCCUKmSnafqr6UiA0KHZCfq9R5WjYIr0z3b7ZCUHu5EPeaja9xj87NZBjQsRdDm9tDBxqxkbx8t4nOauzAJdVsaMPIq9U4CKfxA9HGHQjCtOTMvCyoLNkX6FZCEVZAc6otELlUyGEczzZAqyoj0WYLspwZDZD',
        phoneNumberId: process.env.META_PHONE_NUMBER_ID || '1541112255749953',
      });
      const nurture = new TrialNurtureService({ repository: repo, whatsappClient });
      const renRes = await nurture.dispatchManualRenewalNotice(
        payload.merchantId,
        payload.renewalStep || 'AUTO',
      );
      const updatedMerchants = await listAdminMerchants(repo);
      const merchantSummary = updatedMerchants.find((m) => m.id === payload.merchantId) ?? null;

      if (!renRes.sent) {
        res.statusCode = 400;
        res.end(
          JSON.stringify({
            success: false,
            error: 'WHATSAPP_DELIVERY_FAILED',
            message: `No se pudo enviar aviso de renovación (${renRes.step}) a ${renRes.phone}. ${renRes.errorDetails || 'Verifica plantilla/token en Meta WhatsApp.'}`,
            merchant: merchantSummary,
            renewalResult: renRes,
          }),
        );
        return;
      }

      res.statusCode = 200;
      res.end(
        JSON.stringify({
          success: true,
          merchant: merchantSummary,
          merchantId: payload.merchantId,
          renewalResult: renRes,
          message: renRes.usedTextFallback
            ? `⚠️ Plantilla Meta de renovación en revisión (${renRes.templateError || '132001'}). Enviado como texto libre a ${renRes.phone}${renRes.referenceCode ? ` (Ref ${renRes.referenceCode})` : ''}.`
            : `Recordatorio de renovación (${renRes.step}) enviado a ${renRes.phone}${renRes.referenceCode ? ` · Ref ${renRes.referenceCode}` : ''}.`,
        }),
      );
      return;
    }

    const { summary, message, deleted, financeResult } = await applySubscriptionAction(repo, payload);

    res.statusCode = 200;
    res.end(
      JSON.stringify({
        success: true,
        merchant: summary,
        deleted: Boolean(deleted),
        merchantId: payload.merchantId,
        message,
        financeResult: financeResult ?? null,
      }),
    );
  } catch (error: any) {
    res.statusCode = 500;
    res.end(
      JSON.stringify({
        success: false,
        error: 'INTERNAL_SERVER_ERROR',
        message: error?.message ?? 'Error interno procesando acción administrativa.',
      }),
    );
  }
}
