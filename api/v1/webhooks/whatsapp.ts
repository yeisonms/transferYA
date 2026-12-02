import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  handleMetaWebhook,
  type MetaIncomingMessage,
} from '../../../src/whatsapp/webhook-handler.js';
import { createMetaIncomingReplyHandler } from '../../../src/whatsapp/incoming-reply.js';
import { WhatsAppCloudApiClient } from '../../../src/whatsapp/client.js';
import { getSupabaseRepository } from '../../../src/backend/supabase/client.js';

let cachedIncomingHandler:
  | ((message: MetaIncomingMessage) => Promise<unknown>)
  | undefined;

function getIncomingHandler() {
  if (cachedIncomingHandler) return cachedIncomingHandler;

  const whatsappClient = new WhatsAppCloudApiClient({
    accessToken:
      process.env.META_WHATSAPP_TOKEN ||
      'EAAalAQFm5uEBTF5PTndwu9EPvlVg4SAb6pFzXECWCCUKmSnafqr6UiA0KHZCfq9R5WjYIr0z3b7ZCUHu5EPeaja9xj87NZBjQsRdDm9tDBxqxkbx8t4nOauzAJdVsaMPIq9U4CKfxA9HGHQjCtOTMvCyoLNkX6FZCEVZAc6otELlUyGEczzZAqyoj0WYLspwZDZD',
    phoneNumberId: process.env.META_PHONE_NUMBER_ID || '1541112255749953',
  });

  let merchantLookup:
    | { findMerchantByBillingPhone: (phone: string) => Promise<any> }
    | undefined;
  try {
    merchantLookup = getSupabaseRepository();
  } catch (err) {
    console.warn('[WhatsApp Webhook] Supabase no disponible para identificar comercio:', err);
  }

  cachedIncomingHandler = createMetaIncomingReplyHandler({
    whatsappClient,
    merchantLookup,
    supportWhatsappPhone: process.env.SUPPORT_WHATSAPP_PHONE || '+573144886484',
    supportWhatsappDisplay: '+57 314 488 6484',
  });

  return cachedIncomingHandler;
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  return handleMetaWebhook(req, res, {
    onIncomingMessage: async (message) => {
      const replyHandler = getIncomingHandler();
      await replyHandler(message);
    },
  });
}
