const MONTHS_ES: Record<string, number> = {
  enero: 1,
  febrero: 2,
  marzo: 3,
  abril: 4,
  mayo: 5,
  junio: 6,
  julio: 7,
  agosto: 8,
  septiembre: 9,
  setiembre: 9,
  octubre: 10,
  noviembre: 11,
  diciembre: 12,
};

const COLOMBIA_UTC_OFFSET_HOURS = 5;
export const DEFAULT_EMBEDDED_MAX_PAST_SKEW_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_EMBEDDED_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

function normalizeTextForTimestamp(rawText: string): string {
  return rawText
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildColombiaTimestampMs(params: {
  day: number;
  month: number;
  rawYear: string;
  hour: number;
  minute: number;
  second: number;
  meridiem?: string;
}): number | null {
  let year = Number(params.rawYear);
  if (!Number.isInteger(year)) return null;
  if (params.rawYear.length === 2) {
    year += 2000;
  }
  if (year < 2020 || year > 2099) return null;

  if (
    !Number.isInteger(params.month) ||
    params.month < 1 ||
    params.month > 12 ||
    !Number.isInteger(params.day) ||
    params.day < 1 ||
    params.day > 31
  ) {
    return null;
  }

  // Validar fecha real en calendario gregoriano (rechaza ej. 31/02/2026)
  const checkDate = new Date(Date.UTC(year, params.month - 1, params.day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== params.month - 1 ||
    checkDate.getUTCDate() !== params.day
  ) {
    return null;
  }

  if (
    !Number.isInteger(params.minute) ||
    params.minute < 0 ||
    params.minute > 59 ||
    !Number.isInteger(params.second) ||
    params.second < 0 ||
    params.second > 59
  ) {
    return null;
  }

  let hour24 = params.hour;
  if (!Number.isInteger(hour24)) return null;

  const cleanMeridiem = params.meridiem
    ? params.meridiem.toLowerCase().replace(/[^a-z]/g, '')
    : '';

  if (cleanMeridiem === 'am' || cleanMeridiem === 'pm') {
    if (hour24 < 1 || hour24 > 12) return null;
    if (cleanMeridiem === 'am') {
      hour24 = hour24 === 12 ? 0 : hour24;
    } else {
      hour24 = hour24 === 12 ? 12 : hour24 + 12;
    }
  } else if (hour24 < 0 || hour24 > 23) {
    return null;
  }

  return Date.UTC(
    year,
    params.month - 1,
    params.day,
    hour24 + COLOMBIA_UTC_OFFSET_HOURS,
    params.minute,
    params.second,
  );
}

/**
 * Extrae la fecha y hora real de la transacción declarada dentro del texto del SMS
 * o correo bancario (en hora oficial de Colombia UTC-5), si está presente.
 */
export function extractEmbeddedPaymentTimestampMs(
  rawText?: string | null,
): number | null {
  if (!rawText || typeof rawText !== 'string') return null;
  const text = normalizeTextForTimestamp(rawText);
  if (!text) return null;

  // Formato A: SMS Nequi 890806 y Bancolombia 85540/85784
  // Ej: "el 15/12/2026 a las 10:42 p.m." | "el 15/12/26 a las 21:47" | "a la 1:05 p.m."
  const formatA = text.match(
    /\bel\s+(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\s+a\s+las?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(a\.?\s*m\.?|p\.?\s*m\.?))?(?=$|[\s,.;:)\-])/i,
  );
  if (formatA) {
    return buildColombiaTimestampMs({
      day: Number(formatA[1]),
      month: Number(formatA[2]),
      rawYear: formatA[3],
      hour: Number(formatA[4]),
      minute: Number(formatA[5]),
      second: formatA[6] ? Number(formatA[6]) : 0,
      meridiem: formatA[7],
    });
  }

  // Formato B: Fecha textual en español (correos Nequi/Daviplata/Bre-B)
  // Ej: "el 18 de noviembre de 2026 a las 12:05 p.m"
  const formatB = text.match(
    /\bel\s+(\d{1,2})\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\s+de\s+(\d{4})\s+a\s+las?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(a\.?\s*m\.?|p\.?\s*m\.?))?(?=$|[\s,.;:)\-])/i,
  );
  if (formatB) {
    const monthNum = MONTHS_ES[formatB[2].toLowerCase()];
    if (!monthNum) return null;
    return buildColombiaTimestampMs({
      day: Number(formatB[1]),
      month: monthNum,
      rawYear: formatB[3],
      hour: Number(formatB[4]),
      minute: Number(formatB[5]),
      second: formatB[6] ? Number(formatB[6]) : 0,
      meridiem: formatB[7],
    });
  }

  // Formato C: Etiqueta de correo Nequi Negocios Bre-B
  // Ej: "Fecha:15/12/2026 22:42:58"
  const formatC = text.match(
    /\bfecha\s*:\s*(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(a\.?\s*m\.?|p\.?\s*m\.?))?(?=$|[\s,.;:)\-])/i,
  );
  if (formatC) {
    return buildColombiaTimestampMs({
      day: Number(formatC[1]),
      month: Number(formatC[2]),
      rawYear: formatC[3],
      hour: Number(formatC[4]),
      minute: Number(formatC[5]),
      second: formatC[6] ? Number(formatC[6]) : 0,
      meridiem: formatC[7],
    });
  }

  // Formato D: Timestamp ISO en SMS Banco Davivienda 85104 (ej. "2026-12-04 14:03:37.")
  const formatD = text.match(
    /\b(20\d{2})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?=$|[\s,.;:)\-])/,
  );
  if (formatD) {
    return buildColombiaTimestampMs({
      day: Number(formatD[3]),
      month: Number(formatD[2]),
      rawYear: formatD[1],
      hour: Number(formatD[4]),
      minute: Number(formatD[5]),
      second: formatD[6] ? Number(formatD[6]) : 0,
    });
  }

  return null;
}

/**
 * Resuelve el timestamp embebido únicamente cuando es coherente frente al reloj de captura
 * (tolera retrasos de operador <= 24h y desfase futuro <= 5m, descartando fixtures históricos).
 */
export function resolveReliableEmbeddedPaymentTimestampMs(
  rawText: string | null | undefined,
  capturedAt: number,
  options?: { maxPastSkewMs?: number; maxFutureSkewMs?: number },
): number | null {
  if (!Number.isFinite(capturedAt) || capturedAt <= 0) return null;

  const maxPastSkewMs = options?.maxPastSkewMs ?? DEFAULT_EMBEDDED_MAX_PAST_SKEW_MS;
  const maxFutureSkewMs =
    options?.maxFutureSkewMs ?? DEFAULT_EMBEDDED_MAX_FUTURE_SKEW_MS;

  const embeddedMs = extractEmbeddedPaymentTimestampMs(rawText);
  if (embeddedMs === null) return null;

  if (embeddedMs - capturedAt > maxFutureSkewMs) return null;
  if (capturedAt - embeddedMs > maxPastSkewMs) return null;

  return embeddedMs;
}

/**
 * Compara el timestamp embebido del SMS retrasado contra el timestamp real del candidato
 * (su propio timestamp embebido si existe, o su `capturedAt` cuando el candidato llegó en tiempo real).
 */
export function isEmbeddedTimestampMatch(
  currentEmbeddedMs: number,
  candidateCapturedAt: number,
  candidateEmbeddedMs: number | null,
): boolean {
  if (candidateEmbeddedMs !== null) {
    return Math.abs(candidateEmbeddedMs - currentEmbeddedMs) <= 120_000;
  }

  return (
    candidateCapturedAt >= currentEmbeddedMs - 120_000 &&
    candidateCapturedAt <= currentEmbeddedMs + 240_000
  );
}
