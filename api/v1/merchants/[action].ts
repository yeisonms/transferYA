import type { IncomingMessage, ServerResponse } from 'node:http';
import { requireMerchantOwner } from '../../../src/backend/auth/supabase-auth.js';
import { TrialNurtureService } from '../../../src/backend/billing/trial-nurture.js';
import { provisionMerchantForAuthenticatedUser } from '../../../src/backend/merchants/provision.js';
import { handleMerchantCloudStatusRequest } from '../../../src/backend/merchants/cloud-status.js';
import {
  createUserScopedRepository,
  getSupabaseEnvConfig,
  getSupabaseRepository,
} from '../../../src/backend/supabase/client.js';
import { normalizePhoneNumberE164 } from '../../../src/domain/routing/phone-utils.js';
import { WhatsAppCloudApiClient } from '../../../src/whatsapp/client.js';

function createWhatsAppClientFromEnv(): WhatsAppCloudApiClient {
  return new WhatsAppCloudApiClient({
    accessToken:
      process.env.META_WHATSAPP_TOKEN ||
      'EAAalAQFm5uEBTF5PTndwu9EPvlVg4SAb6pFzXECWCCUKmSnafqr6UiA0KHZCfq9R5WjYIr0z3b7ZCUHu5EPeaja9xj87NZBjQsRdDm9tDBxqxkbx8t4nOauzAJdVsaMPIq9U4CKfxA9HGHQjCtOTMvCyoLNkX6FZCEVZAc6otELlUyGEczzZAqyoj0WYLspwZDZD',
    phoneNumberId: process.env.META_PHONE_NUMBER_ID || '1541112255749953',
  });
}

async function parseJsonBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const rawBody = Buffer.concat(chunks).toString('utf-8');
  return rawBody ? JSON.parse(rawBody) : {};
}

/**
 * Serverless Function Consolidada para Comercios:
 * Maneja /api/v1/merchants/provision y /api/v1/merchants/cloud-status.
 * Reduce el número de funciones serverless en Vercel Hobby (< 12 funciones).
 */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.setHeader('Content-Type', 'application/json');

  const url = new URL(req.url || '/', 'http://localhost');
  const pathSegments = url.pathname.replace(/\/+$/, '').split('/');
  const pathAction = pathSegments[pathSegments.length - 1];
  const queryAction = (req as any).query?.action as string | undefined;
  const action = queryAction || pathAction;

  if (action === 'provision') {
    return handleProvision(req, res);
  } else if (action === 'cloud-status') {
    return handleCloudStatus(req, res);
  } else if (action === 'billing-phone') {
    return handleBillingPhoneUpdate(req, res);
  } else {
    res.statusCode = 404;
    res.end(JSON.stringify({ success: false, error: 'NOT_FOUND', message: `Acción desconocida en merchants: ${action}` }));
  }
}

async function handleProvision(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.end(JSON.stringify({ success: false, error: 'METHOD_NOT_ALLOWED' }));
    return;
  }

  try {
    const body = await parseJsonBody(req);
    const { supabaseUrl, anonKey } = getSupabaseEnvConfig();
    const serviceRepo = getSupabaseRepository();
    const result = await provisionMerchantForAuthenticatedUser(
      {
        authConfig: { supabaseUrl, supabaseKey: anonKey },
        createUserRepo: createUserScopedRepository,
        serviceRepo,
      },
      {
        headers: req.headers as Record<string, string | string[] | undefined>,
        storeName: body?.storeName,
        billingPhone: body?.billingPhone,
      },
    );

    if ((result.statusCode === 200 || result.statusCode === 201) && (result.body as any)?.data?.id) {
      const merchant = (result.body as any).data;
      if (merchant.billing_phone && !merchant.trial_welcome_sent_at) {
        try {
          const nurture = new TrialNurtureService({
            repository: serviceRepo,
            whatsappClient: createWhatsAppClientFromEnv(),
          });
          await nurture.sendWelcomeIfEligible(merchant.id);
        } catch (nurtureErr) {
          console.warn('Advertencia enviando bienvenida al provisionar comercio:', nurtureErr);
        }
      }
    }

    res.statusCode = result.statusCode;
    res.end(JSON.stringify(result.body));
  } catch (error: any) {
    res.statusCode = 500;
    res.end(
      JSON.stringify({
        success: false,
        error: 'INTERNAL_SERVER_ERROR',
        message: error.message,
      }),
    );
  }
}

async function handleBillingPhoneUpdate(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.end(JSON.stringify({ success: false, error: 'METHOD_NOT_ALLOWED' }));
    return;
  }

  try {
    const body = await parseJsonBody(req);
    const merchantId = typeof body?.merchantId === 'string' ? body.merchantId.trim() : '';
    const rawPhone = typeof body?.billingPhone === 'string' ? body.billingPhone.trim() : '';

    if (!merchantId) {
      res.statusCode = 400;
      res.end(JSON.stringify({ success: false, error: 'MISSING_MERCHANT_ID', message: 'merchantId es obligatorio.' }));
      return;
    }

    const normalizedHeaders: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      normalizedHeaders[k] = Array.isArray(v) ? v[0] : v;
    }

    const { supabaseUrl, anonKey } = getSupabaseEnvConfig();
    const ownership = await requireMerchantOwner(
      { headers: normalizedHeaders },
      { supabaseUrl, supabaseKey: anonKey },
      async (accessToken) => {
        const userRepo = createUserScopedRepository(accessToken);
        return userRepo.getMerchantWithOwner(merchantId);
      },
      merchantId,
    );

    if (!ownership.authorized) {
      res.statusCode = ownership.statusCode;
      res.end(JSON.stringify({ success: false, error: ownership.error, message: ownership.message }));
      return;
    }

    let normalizedPhone: string | null = null;
    if (rawPhone) {
      normalizedPhone = normalizePhoneNumberE164(rawPhone);
    }

    const serviceRepo = getSupabaseRepository();
    const updatedMerchant = await serviceRepo.updateMerchantBillingPhone(merchantId, normalizedPhone);

    let welcomeSent = false;
    if (normalizedPhone) {
      try {
        const nurture = new TrialNurtureService({
          repository: serviceRepo,
          whatsappClient: createWhatsAppClientFromEnv(),
        });
        welcomeSent = await nurture.sendWelcomeIfEligible(merchantId);
      } catch (nurtureErr) {
        console.warn('Advertencia enviando bienvenida al guardar billing_phone:', nurtureErr);
      }
    }

    res.statusCode = 200;
    res.end(
      JSON.stringify({
        success: true,
        billingPhone: normalizedPhone,
        welcomeSent,
        merchant: updatedMerchant,
      }),
    );
  } catch (error: any) {
    res.statusCode = 400;
    res.end(
      JSON.stringify({
        success: false,
        error: 'INVALID_BILLING_PHONE',
        message: error?.message || 'No se pudo actualizar el WhatsApp del dueño.',
      }),
    );
  }
}

async function handleCloudStatus(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.statusCode = 405;
    res.end(JSON.stringify({ success: false, error: 'METHOD_NOT_ALLOWED' }));
    return;
  }

  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const query: Record<string, string> = {};
    for (const [k, v] of url.searchParams.entries()) {
      query[k] = v;
    }

    let body: Record<string, any> = {};
    if (req.method === 'POST') {
      try {
        body = await parseJsonBody(req);
      } catch {
        body = {};
      }
    }

    const { supabaseUrl, anonKey } = getSupabaseEnvConfig();
    const result = await handleMerchantCloudStatusRequest(
      {
        authConfig: { supabaseUrl, supabaseKey: anonKey },
        createUserRepo: createUserScopedRepository,
        serviceRepo: getSupabaseRepository(),
      },
      {
        method: req.method,
        headers: req.headers as Record<string, string | string[] | undefined>,
        query,
        body,
      },
    );

    res.statusCode = result.statusCode;
    res.end(JSON.stringify(result.body));
  } catch (error: any) {
    res.statusCode = 500;
    res.end(
      JSON.stringify({
        success: false,
        error: 'INTERNAL_SERVER_ERROR',
        message: error.message,
      }),
    );
  }
}
