import { createSign } from 'node:crypto';
import type { PushNotificationPayload } from './types.js';

export interface FirebaseServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface FcmSendResult {
  success: boolean;
  statusCode?: number;
  unregistered?: boolean;
  error?: string;
}

export interface FcmSoundboxClientConfig {
  serviceAccountJson?: string;
  fetchImpl?: typeof fetch;
  nowProvider?: () => number;
}

export const FCM_ENDPOINT_PREFIX = 'fcm://';

function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf-8') : input;
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function parseFirebaseServiceAccount(
  raw?: string,
): FirebaseServiceAccount | null {
  let trimmed = (raw || '').trim();
  if (!trimmed) return null;

  // Quitar comillas envolventes accidentales al pegar en paneles de variables de entorno
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }

  const tryParseJson = (candidate: string): Partial<FirebaseServiceAccount> | null => {
    try {
      return JSON.parse(candidate) as Partial<FirebaseServiceAccount>;
    } catch {
      // Si Vercel expandió saltos de línea reales dentro de "private_key", repararlos
      try {
        const sanitized = candidate.replace(
          /"private_key"\s*:\s*"([\s\S]*?)"/,
          (_match, keyBody: string) =>
            `"private_key":"${keyBody.replace(/\r?\n/g, '\\n')}"`,
        );
        return JSON.parse(sanitized) as Partial<FirebaseServiceAccount>;
      } catch {
        return null;
      }
    }
  };

  try {
    const jsonText = trimmed.startsWith('{')
      ? trimmed
      : Buffer.from(trimmed.replace(/\s+/g, ''), 'base64').toString('utf-8');
    const parsed = tryParseJson(jsonText);
    if (
      !parsed ||
      !parsed.project_id ||
      !parsed.client_email ||
      !parsed.private_key
    ) {
      return null;
    }
    return {
      project_id: String(parsed.project_id).trim(),
      client_email: String(parsed.client_email).trim(),
      private_key: String(parsed.private_key).replace(/\\n/g, '\n'),
      token_uri:
        parsed.token_uri || 'https://oauth2.googleapis.com/token',
    };
  } catch {
    return null;
  }
}

/**
 * Cliente liviano para Firebase Cloud Messaging (HTTP v1 API) sin dependencias externas.
 * Despierta dispositivos Android Centinela en modo Doze / pantalla bloqueada (ej. Samsung S24 Ultra Android 15)
 * mediante mensajes `data` con `android.priority = "high"` y TTL corto (60s) para que `VoiceAlertManager`
 * anuncie en voz alta pagos capturados por Respaldo Gmail o Atajos iOS ("Soundbox en la nube").
 */
export class FcmSoundboxClient {
  private readonly serviceAccount: FirebaseServiceAccount | null;
  private readonly fetchFn: typeof fetch;
  private readonly nowProvider: () => number;
  private cachedAccessToken: string | null = null;
  private cachedTokenExpiresAtMs = 0;

  constructor(config?: FcmSoundboxClientConfig) {
    const rawCreds =
      config?.serviceAccountJson ?? process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    this.serviceAccount = parseFirebaseServiceAccount(rawCreds);
    this.fetchFn = config?.fetchImpl ?? fetch;
    this.nowProvider = config?.nowProvider ?? Date.now;
  }

  isConfigured(): boolean {
    return this.serviceAccount !== null;
  }

  private async getAccessToken(): Promise<string> {
    if (!this.serviceAccount) {
      throw new Error('FCM_NOT_CONFIGURED');
    }

    const nowMs = this.nowProvider();
    if (
      this.cachedAccessToken &&
      nowMs < this.cachedTokenExpiresAtMs - 5 * 60 * 1000
    ) {
      return this.cachedAccessToken;
    }

    const iatSec = Math.floor(nowMs / 1000);
    const expSec = iatSec + 3600;
    const tokenUri =
      this.serviceAccount.token_uri || 'https://oauth2.googleapis.com/token';

    const header = base64UrlEncode(
      JSON.stringify({ alg: 'RS256', typ: 'JWT' }),
    );
    const payload = base64UrlEncode(
      JSON.stringify({
        iss: this.serviceAccount.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: tokenUri,
        iat: iatSec,
        exp: expSec,
      }),
    );

    const unsignedToken = `${header}.${payload}`;
    const signer = createSign('RSA-SHA256');
    signer.update(unsignedToken);
    signer.end();
    const signature = base64UrlEncode(
      signer.sign(this.serviceAccount.private_key),
    );
    const assertion = `${unsignedToken}.${signature}`;

    const res = await this.fetchFn(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`FCM OAuth error (${res.status}): ${errBody}`);
    }

    const tokenData = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!tokenData.access_token) {
      throw new Error('FCM OAuth response missing access_token');
    }

    this.cachedAccessToken = tokenData.access_token;
    this.cachedTokenExpiresAtMs =
      nowMs + Number(tokenData.expires_in || 3600) * 1000;
    return this.cachedAccessToken;
  }

  async sendPaymentVoiceWakeup(
    fcmToken: string,
    payload: PushNotificationPayload,
  ): Promise<FcmSendResult> {
    if (!this.serviceAccount) {
      return {
        success: false,
        error: 'FCM_NOT_CONFIGURED',
      };
    }

    const cleanToken = fcmToken.trim();
    if (!cleanToken) {
      return {
        success: false,
        error: 'EMPTY_FCM_TOKEN',
      };
    }

    try {
      const accessToken = await this.getAccessToken();
      const meta = (payload.data || {}) as Record<string, unknown>;
      const timestamp = String(payload.timestamp || this.nowProvider());

      const messageType =
        typeof meta.type === 'string' && meta.type.trim()
          ? meta.type.trim()
          : 'PAYMENT_VERIFIED';

      const dataStrings: Record<string, string> = {
        type: messageType,
        title: String(payload.title || '⚡ ¡Pago Verificado!'),
        body: String(payload.body || ''),
        notificationId: String(meta.notificationId || ''),
        amount: String(meta.amount ?? ''),
        wallet: String(meta.wallet || ''),
        senderName: String(meta.senderName || ''),
        reference: String(meta.reference || ''),
        merchantName: String(meta.merchantName || ''),
        timestamp,
      };

      const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(
        this.serviceAccount.project_id,
      )}/messages:send`;

      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token: cleanToken,
            data: dataStrings,
            android: {
              priority: 'high',
              ttl: '60s',
            },
          },
        }),
      });

      if (res.ok) {
        return { success: true, statusCode: res.status };
      }

      const rawError = await res.text().catch(() => '');
      const isUnregistered =
        res.status === 404 ||
        rawError.includes('UNREGISTERED') ||
        rawError.includes('INVALID_ARGUMENT');

      return {
        success: false,
        statusCode: res.status,
        unregistered: isUnregistered,
        error: rawError || `FCM HTTP ${res.status}`,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Error enviando mensaje FCM Soundbox',
      };
    }
  }
}
