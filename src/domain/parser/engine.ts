import type { ParseResult, SupportedWallet } from './types.js';

/**
 * Normaliza y convierte un string de monto en pesos colombianos (COP) a un número entero estricto.
 */
export function cleanCopAmount(rawAmountStr: string): number {
  if (!rawAmountStr) return 0;

  let cleaned = rawAmountStr.trim().replace(/[.,]+$/, '');

  // Remover sufijos de decimales comunes en Colombia (,00 o .00)
  cleaned = cleaned.replace(/[,.]00$/, '');

  // Extraer únicamente los dígitos numéricos
  const digits = cleaned.replace(/[^\d]/g, '');
  const parsed = parseInt(digits, 10);

  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Normaliza nombres latinos a Title Case respetando tildes, la letra 'ñ' y colapsando espacios múltiples.
 */
export function normalizeSenderName(rawName: string): string {
  const cleaned = rawName
    .trim()
    .replace(/[.;,]+$/, '') // Remover puntuación al final
    .replace(/\s+/g, ' ');

  if (!cleaned) return '';

  return cleaned
    .split(' ')
    .map((word) => {
      if (!word) return '';
      const lower = word.toLowerCase();
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

// Patrones de descarte para evitar falsos positivos
const NEGATIVE_PATTERNS = [
  // Promociones y publicidad
  /\b(black\s+friday|activa\s+tu\s+tarjeta|pide\s+tu\s+tarjeta|tarjeta\s+d[eé]bito|tarjeta\s+de\s+cr[eé]dito|disfruta\s+de\s+descuentos|cashback|tus\s+favoritos|financia\s+tu\s+compra|cr[eé]dito\s+salvavidas|conoce\s+el\s+nuevo\s+cr[eé]dito|desbloqueaste|bolsillos\s+interesantes|haz\s+crecer\s+tu\s+plata|aplican\s+tyc)\b/i,
  // Retiros de efectivo
  /\b(retiro exitoso|sacaste\s+\$|retiro en cajero|en cajero bancolombia|retiro por\s+\$)\b/i,
  // Pagos salientes / débitos / compras / facturas
  /\b(pagaste|enviaste|compraste|transferiste|retiraste|sacaste)\b/i,
  /\b(le\s+informa\s+(?:compra|retiro|pago\s+de\s+factura|transferencia\s+realizada))\b/i,
  /\b(listo\s+tu\s+pago\s+en|tu\s+comprobante\s+de\s+pago|referente\s+de\s+pago|pago\s+de\s+factura|realizaste\s+un\s+pago|pago\s+pse|compra\s+por\s+\$|env[ií]o\s+de\s+plata(?:\s+exitoso|\s+por\s+[\$\d.,]+\s+fue\s+exitoso)|el\s+env[ií]o\s+de\s+plata\s+por|detalle\s+del\s+env[ií]o)\b/i,
  // Avisos de seguridad y claves dinámicas
  /\b(clave din[aá]mica|nuevo inicio de sesi[oó]n|detectamos un nuevo|informaci[oó]n de tus llaves)\b/i,
];

interface RegexRule {
  wallet: SupportedWallet;
  pattern: RegExp;
  amountGroup: number;
  senderGroup?: number;
  defaultSender?: string;
  referenceGroup?: number;
}

const PARSING_RULES: RegexRule[] = [
  // --- REGLAS NEQUI ---
  // Te acaban de enviar $1.000 en Nequi. Ref: M78998319
  {
    wallet: 'NEQUI',
    pattern: /(?:¡?Te acaban de enviar!?|Te acaban de enviar|Te enviaron)\s+([\$\d.,\s]+?)\s+en Nequi(?:\s+de\s+(.*?))?(?:\.|\s*Ref:|\s*\(|$)/i,
    amountGroup: 1,
    senderGroup: 2,
    defaultSender: 'Nequi',
  },
  // ¡Plata recibida! Juan Perez te envió $15.000 a tu Nequi.
  {
    wallet: 'NEQUI',
    pattern: /(?:¡?Plata recibida!?\s*)?(.*?)\s+te envi[oó]\s+([\$\d.,\s]+?)\s+a tu Nequi/i,
    amountGroup: 2,
    senderGroup: 1,
  },
  // Formato oficial Nequi: EDWIN MURCIA te envió 100000, ¡lo mejor!
  {
    wallet: 'NEQUI',
    pattern: /(?:¡?Plata recibida!?\s*)?(.*?)\s+te envi[oó]\s+([\$\d.,]+)(?:,\s*¡?lo mejor!?|\.|$)/i,
    amountGroup: 2,
    senderGroup: 1,
  },
  // Te transfirieron $50.000 de Pepito Pérez (Saldo: $150.000)
  {
    wallet: 'NEQUI',
    pattern: /Te transfirieron\s+([\$\d.,\s]+?)\s+de\s+(.*?)(?:\s*\(Saldo:.*?\)|$)/i,
    amountGroup: 1,
    senderGroup: 2,
  },
  // Te enviaron $30.000 por Transfiya de Carlos Mendoza.
  {
    wallet: 'NEQUI',
    pattern: /Te enviaron\s+([\$\d.,\s]+?)\s+por Transfiya de\s+(.*?)(?:\.|$|\s*\(.*?\))/i,
    amountGroup: 1,
    senderGroup: 2,
  },
  // Te pasaron $1.250.000 de ANDRES FELIPE RUIZ
  {
    wallet: 'NEQUI',
    pattern: /Te pasaron\s+([\$\d.,\s]+?)\s+de\s+(.*?)(?:\.|$|\s*\(.*?\))/i,
    amountGroup: 1,
    senderGroup: 2,
  },
  // ¡Te llegó plata! Te enviaron $10.000 a tu Nequi.
  {
    wallet: 'NEQUI',
    pattern: /(?:¡?Te lleg[oó] plata!?\s*)?Te enviaron\s+([\$\d.,\s]+?)\s+a tu Nequi(?:\s+de\s+(.*?))?(?:\.|$)/i,
    amountGroup: 1,
    senderGroup: 2,
    defaultSender: 'Nequi',
  },
  // Bre-B en Nequi: Título "Te enviaron plata por Bre-B" + Texto "Te enviaron $66.000. Entra a tu app y revisa tu saldo."
  {
    wallet: 'NEQUI',
    pattern: /Te enviaron plata por Bre-B[\s\S]*?Te enviaron\s+([\$\d.,]+)/i,
    amountGroup: 1,
    defaultSender: 'Transferencia Bre-B',
  },
  // Nequi Negocios / Bre-B SMS oficial (890806):
  // "Nequi: Tu negocio LA SINVERGUECERIA BURGUER recibio $110 de YEISON MURCIA el 15/11/2026 a las 10:25 p.m. a través de Bre-B - Vende mas con Nequi Negocios."
  // "Notificacion Nequi: el negocio LA SINVERGUECERIA BURGUER  recibio $55.000 de EDSON VANEGAS el 26/11/2026 a las 09:29 p.m. a través de Bre-B."
  {
    wallet: 'NEQUI',
    pattern: /Nequi:\s*(?:(?:Tu|el)\s+negocio\s+(.+?)\s+)?recibi(?:ste|[oó])\s+([\$\d.,\s]+?)\s+de\s+(.+?)(?:\s+el\s+[\d/]+|\s+a trav[eé]s de Bre-B|\.|$)/i,
    amountGroup: 2,
    senderGroup: 3,
  },
  // Genérico Nequi sin remitente: "Te enviaron $66.000. Entra a tu app y revisa tu saldo."
  {
    wallet: 'NEQUI',
    pattern: /^Te enviaron\s+([\$\d.,]+?)(?:\.\s*|\s+)(?:Entra a tu app|revisa tu saldo|por Bre-B|$)/i,
    amountGroup: 1,
    defaultSender: 'Transferencia Nequi',
  },

  // --- REGLAS DAVIPLATA ---
  // DaviPlata le informa que recibio $25.000 de Laura Gomez
  {
    wallet: 'DAVIPLATA',
    pattern: /DaviPlata le informa que recibi[oó]\s+([\$\d.,\s]+?)\s+de\s+(.*?)(?:\.|$|\s*\(.*?\))/i,
    amountGroup: 1,
    senderGroup: 2,
  },
  // DaviPlata le informa que recibio $25.000 (sin remitente explicito)
  {
    wallet: 'DAVIPLATA',
    pattern: /DaviPlata le informa que recibi[oó]\s+([\$\d.,]+)(?:\.|$|\s*\(.*?\))/i,
    amountGroup: 1,
    defaultSender: 'DaviPlata',
  },
  // Recibiste una transferencia de $50.000 de MARIA GOMEZ
  {
    wallet: 'DAVIPLATA',
    pattern: /Recibiste una transferencia de\s+([\$\d.,\s]+?)\s+de\s+(.*?)(?:\.|$|\s*\(.*?\))/i,
    amountGroup: 1,
    senderGroup: 2,
  },
  // DaviPlata: Recibiste $100,000.00 de Pedro Picapiedra
  {
    wallet: 'DAVIPLATA',
    pattern: /(?:DaviPlata:?\s*)?Recibiste\s+([\$\d.,\s]+?)\s+de\s+(.*?)(?:\.|$|\s*\(.*?\))/i,
    amountGroup: 1,
    senderGroup: 2,
  },
  // Le transfirieron $35.000 a su DaviPlata de Camilo Torres
  {
    wallet: 'DAVIPLATA',
    pattern: /Le transfirieron\s+([\$\d.,\s]+?)\s+a su DaviPlata de\s+(.*?)(?:\.|$|\s*\(.*?\))/i,
    amountGroup: 1,
    senderGroup: 2,
  },
  // Fallback DaviPlata (incluye Bre-B entrante): "Recibiste $50.000" / "Te enviaron $50.000"
  {
    wallet: 'DAVIPLATA',
    pattern: /(?:DaviPlata:?\s*)?(?:Te enviaron plata por Bre-B[\s\S]*?Te enviaron|Recibiste)\s+([\$\d.,]+)(?:\s+por\s+Bre-B)?(?:\.\s*|\s+|$)/i,
    amountGroup: 1,
    defaultSender: 'DaviPlata',
  },
  // --- REGLAS BANCO DAVIVIENDA (SMS 85104 — agrupado en DAVIPLATA por Opción B) ---
  // Banco Davivienda le informa pago de XIMENA DEL PILAR SANTANA por 7500 con comision de 0, a PAN PAN Y PAN en T000. 2026-12-04 11:18:44.
  // NOTA: NO capturar T000 como referenceGroup porque es un código de terminal compartido entre todos los pagos del comercio.
  {
    wallet: 'DAVIPLATA',
    pattern: /(?:Banco\s+)?Davivienda\s+le\s+informa\s+pago\s+de\s+(.+?)\s+por\s+([\$\d.,]+)(?:\s+con\s+comisi[oó]n\s+de\s+[\$\d.,]+)?(?:,\s*a\s+.+?)?(?:\s+en\s+[A-Z0-9*]+)?(?:\.|$)/i,
    amountGroup: 2,
    senderGroup: 1,
  },
  {
    wallet: 'DAVIPLATA',
    pattern: /(?:Banco\s+)?Davivienda\s+le\s+informa\s+(?:que\s+)?recibi[oó]\s+([\$\d.,\s]+?)\s+de\s+(.*?)(?:\.|$|\s*\(.*?\))/i,
    amountGroup: 1,
    senderGroup: 2,
  },

  // --- REGLAS BANCOLOMBIA ---
  // Bancolombia: JEFFERSON, recibiste una transferencia de YEISON STIVEN MURCIA CALVO por $15.00 en tu cuenta *5871 conectada a la llave @jefferson0769 el 20/11/26 a las 10:39.
  {
    wallet: 'BANCOLOMBIA',
    pattern: /(?:Bancolombia:?\s*(?:[^,\n]{1,60},\s*)?)?recibiste una transferencia de\s+(.+?)\s+por\s+([\$\d.,]+)(?:\s+en tu cuenta\s+(\*\d+))?(?:\s+conectad[ao] a la llave\s+(@?[a-zA-Z0-9._-]+))?/i,
    amountGroup: 2,
    senderGroup: 1,
    referenceGroup: 3,
  },
  // Bancolombia: recibiste una transferencia por $50.000 de PEDRO PEREZ en tu cuenta *5871.
  {
    wallet: 'BANCOLOMBIA',
    pattern: /(?:Bancolombia:?\s*(?:le informa que\s*)?)?recibi(?:ste|[oó])\s+(?:una\s+)?transferencia\s+por\s+([\$\d.,]+)\s+de\s+(.+?)(?:\s+en (?:su|tu) cuenta(?:\s+(\*\d+))?|\.|$|\s*\(.*?\))/i,
    amountGroup: 1,
    senderGroup: 2,
    referenceGroup: 3,
  },
  // Bancolombia: Te transfirieron $30.000 por Transfiya de CARLOS PEREZ en tu cuenta *5871.
  {
    wallet: 'BANCOLOMBIA',
    pattern: /(?:Bancolombia:?\s*)?Te transfirieron\s+([\$\d.,]+)\s+(?:por Transfiya|a trav[eé]s de Transfiya)?\s*de\s+(.+?)(?:\s+en tu cuenta(?:\s+(\*\d+))?|\.|$|\s*\(.*?\))/i,
    amountGroup: 1,
    senderGroup: 2,
    referenceGroup: 3,
  },
  // Bancolombia QR / Bre-B SMS (85540):
  // "Bancolombia: MUZO A MIL, recibiste un pago de LUIS QUIROGA por $5,800.00 en tu cuenta *4016 conectado a la llave 0091585782 el 02/12/2026 a las 18:13."
  {
    wallet: 'BANCOLOMBIA',
    pattern: /(?:Bancolombia:?\s*(?:[^,\n]{1,60},\s*)?)?recibiste un pago de\s+(.+?)\s+por\s+([\$\d.,]+)(?:\s+en tu cuenta(?:\s+(\*\d+))?)?(?:\s+conectad[ao] a la llave\s+(@?[a-zA-Z0-9._-]+))?/i,
    amountGroup: 2,
    senderGroup: 1,
    referenceGroup: 3,
  },
  // Bancolombia A la mano: recibiste $50.000 de PEDRO PEREZ.
  {
    wallet: 'BANCOLOMBIA',
    pattern: /(?:Bancolombia\s+)?A la mano:?\s*recibi(?:ste|[oó])\s+([\$\d.,]+)\s+de\s+(.+?)(?:\.|$|\s*\(.*?\))/i,
    amountGroup: 1,
    senderGroup: 2,
  },
  // Fallback Bancolombia sin remitente explícito: "Bancolombia: recibiste una transferencia por $50.000 en tu cuenta *5871"
  {
    wallet: 'BANCOLOMBIA',
    pattern: /(?:Bancolombia:?\s*)?recibiste una transferencia\s+(?:por\s+)?([\$\d.,]+)(?:\s+en tu cuenta(?:\s+(\*\d+))?|\.|$)/i,
    amountGroup: 1,
    defaultSender: 'Transferencia Bancolombia',
    referenceGroup: 2,
  },
];

/**
 * Motor determinista de parsing para notificaciones bancarias de Nequi, Daviplata y Bancolombia.
 */
export function parseBankingNotification(
  rawText: string,
  rawTitle: string = '',
  walletPackage?: string,
): ParseResult {
  const combinedText = `${rawTitle} ${rawText}`.trim();

  // 1. Filtrado preventivo contra falsos positivos
  for (const negativeRegex of NEGATIVE_PATTERNS) {
    if (negativeRegex.test(combinedText)) {
      return {
        success: false,
        error: 'NOT_A_PAYMENT',
        reason: 'La notificación corresponde a publicidad, retiro o débito saliente',
      };
    }
  }

  // 2. Determinar filtro de billetera si viene explícito (paquete Android tiene prioridad sobre texto)
  let expectedWallet: SupportedWallet | null = null;
  if (walletPackage === 'com.nequi.MobileApp' || (walletPackage && /nequi/i.test(walletPackage))) {
    expectedWallet = 'NEQUI';
  } else if (
    walletPackage === 'com.davivienda.daviplata' ||
    walletPackage === 'com.daviplata.appfintech' ||
    walletPackage === 'com.davivienda.bancamovil' ||
    (walletPackage && /daviplata|davivienda/i.test(walletPackage))
  ) {
    expectedWallet = 'DAVIPLATA';
  } else if (
    walletPackage === 'com.bancolombia.personas' ||
    walletPackage === 'com.bancolombia.mimovil' ||
    (walletPackage && /bancolombia/i.test(walletPackage))
  ) {
    expectedWallet = 'BANCOLOMBIA';
  } else if (/nequi/i.test(rawTitle) || /nequi/i.test(rawText)) {
    expectedWallet = 'NEQUI';
  } else if (
    /daviplata/i.test(rawTitle) ||
    /daviplata/i.test(rawText) ||
    /\b85888\b/.test(rawTitle) ||
    /davivienda/i.test(rawTitle) ||
    /davivienda/i.test(rawText) ||
    /\b85104\b/.test(rawTitle)
  ) {
    expectedWallet = 'DAVIPLATA';
  } else if (
    /bancolombia/i.test(rawTitle) ||
    /bancolombia/i.test(rawText) ||
    /\b(85540|890001)\b/.test(rawTitle)
  ) {
    expectedWallet = 'BANCOLOMBIA';
  }

  // 3. Evaluar reglas de extracción
  for (const rule of PARSING_RULES) {
    if (expectedWallet && rule.wallet !== expectedWallet) {
      continue;
    }

    const match = rawText.match(rule.pattern) ?? combinedText.match(rule.pattern);
    if (match) {
      const rawAmount = match[rule.amountGroup];
      const rawSender = rule.senderGroup !== undefined ? match[rule.senderGroup] : undefined;
      const rawRef = rule.referenceGroup !== undefined ? match[rule.referenceGroup] : undefined;

      const amount = cleanCopAmount(rawAmount);
      let senderName = rawSender ? normalizeSenderName(rawSender) : '';
      if (!senderName && rule.defaultSender) {
        senderName = rule.defaultSender;
      }

      // Buscar referencia explícita en el texto si no vino por grupo de captura
      let reference: string | null = rawRef ? rawRef.trim() : null;
      if (!reference) {
        const refMatch = combinedText.match(/(?:ref(?:erencia)?[:\s]+)([a-zA-Z0-9]+)/i);
        if (refMatch) {
          reference = refMatch[1].trim();
        }
      }

      if (amount > 0 && senderName.length > 0) {
        return {
          success: true,
          payment: {
            wallet: rule.wallet,
            amount,
            senderName,
            reference,
            rawText,
          },
        };
      }
    }
  }

  // 4. Detección especializada de transferencias interoperables por Llaves sin monto en DaviPlata
  if (
    /Recibiste Plata de otra entidad usando Llaves/i.test(combinedText) ||
    /usando Llaves.*consulta el detalle/i.test(combinedText)
  ) {
    return {
      success: false,
      error: 'DAVIPLATA_LLAVES_UNSPECIFIED_AMOUNT',
      reason:
        'DaviPlata recibió una transferencia interoperable mediante Llaves pero no incluye el monto ni el remitente en la notificación push. Requiere verificación manual en la app DaviPlata.',
    };
  }

  // 5. No coincidió con ningún patrón de abono monetario conocido
  return {
    success: false,
    error: 'NOT_A_PAYMENT',
    reason: 'El texto no coincide con ningún patrón de transferencia entrante',
  };
}
