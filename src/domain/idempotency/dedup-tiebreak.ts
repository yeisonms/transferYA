export const IN_FLIGHT_DEDUP_STALE_MS = 30_000;

export interface DedupCandidateInfo {
  id: string;
  status?: string | null;
  createdAt?: string | null;
  receivedAt?: number | null;
}

export interface DedupCurrentInfo {
  id: string;
  createdAt?: string | null;
  receivedAt?: number | null;
}

export function parseIsoToMicros(iso?: string | null): bigint | null {
  if (!iso || typeof iso !== 'string') return null;
  const epochMs = Date.parse(iso);
  if (!Number.isFinite(epochMs)) return null;

  const fracMatch = iso.match(/\.(\d+)/);
  const frac6 = (fracMatch?.[1] ?? '').padEnd(6, '0').slice(0, 6);
  const subMsMicros = Number(frac6.slice(3, 6));

  return BigInt(Math.trunc(epochMs)) * 1000n + BigInt(subMsMicros);
}

function resolveEpochMs(iso?: string | null, receivedAt?: number | null): number | null {
  if (iso && typeof iso === 'string') {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof receivedAt === 'number' && Number.isFinite(receivedAt) && receivedAt > 0) {
    return receivedAt;
  }
  return null;
}

/**
 * Orden total estricto entre notificaciones concurrentes de un mismo pago.
 * Garantiza que ante dos procesos en `PROCESSING`/`RECEIVED`, exactamente uno
 * ceda como duplicado y el otro avance (nunca cancelación mutua).
 */
export function shouldYieldToCandidateNotification(
  candidate: DedupCandidateInfo,
  current: DedupCurrentInfo,
  staleThresholdMs = IN_FLIGHT_DEDUP_STALE_MS,
): boolean {
  if (candidate.id === current.id) return false;

  const status = candidate.status?.trim().toUpperCase();

  // Ganador ya confirmado (o mock sin status explícito por compatibilidad)
  if (
    !status ||
    status === 'PROCESSED' ||
    status === 'DISPATCH_FAILED' ||
    status === 'ROUTING_FAILED'
  ) {
    return true;
  }

  if (status !== 'PROCESSING' && status !== 'RECEIVED') {
    return false;
  }

  // Guardia anti-zombis: un proceso atascado >30s no debe bloquear un pago vivo
  const candMs = resolveEpochMs(candidate.createdAt, candidate.receivedAt);
  const currMs = resolveEpochMs(current.createdAt, current.receivedAt);
  if (candMs !== null && currMs !== null && currMs - candMs > staleThresholdMs) {
    return false;
  }

  const candMicros = parseIsoToMicros(candidate.createdAt);
  const currMicros = parseIsoToMicros(current.createdAt);
  if (candMicros !== null && currMicros !== null && candMicros !== currMicros) {
    return candMicros < currMicros;
  }

  if (
    typeof candidate.receivedAt === 'number' &&
    Number.isFinite(candidate.receivedAt) &&
    candidate.receivedAt > 0 &&
    typeof current.receivedAt === 'number' &&
    Number.isFinite(current.receivedAt) &&
    current.receivedAt > 0 &&
    candidate.receivedAt !== current.receivedAt
  ) {
    return candidate.receivedAt < current.receivedAt;
  }

  return candidate.id < current.id;
}
