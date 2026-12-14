import { describe, expect, it } from 'vitest';
import {
  IN_FLIGHT_DEDUP_STALE_MS,
  parseIsoToMicros,
  shouldYieldToCandidateNotification,
} from '../dedup-tiebreak.js';

describe('Desempate determinístico multicanal (dedup-tiebreak)', () => {
  it('1. Anti-simetría estricta en carrera Divanas 12/12 (47 ms): exactamente 1 cede y 1 gana', () => {
    const centinela = {
      id: '23f83421-0c77-4585-9080-47969a94c4b6',
      status: 'PROCESSING',
      createdAt: '2026-12-13T00:22:59.622603+00:00',
      receivedAt: 1797121379433,
    };
    const gmail = {
      id: 'e53b41a5-3308-4a55-9b39-6383b5f48b4b',
      status: 'PROCESSING',
      createdAt: '2026-12-13T00:22:59.669899+00:00',
      receivedAt: 1797121379317,
    };

    // Centinela tiene createdAt estrictamente menor (.622603 < .669899), por tanto gana (no cede)
    expect(shouldYieldToCandidateNotification(gmail, centinela)).toBe(false);
    // Gmail ve a Centinela con createdAt menor, por tanto cede como duplicado
    expect(shouldYieldToCandidateNotification(centinela, gmail)).toBe(true);
  });

  it('2. Precisión de microsegundos y fracciones de 5 dígitos en ISO', () => {
    const t1 = parseIsoToMicros('2026-12-13T00:22:59.622603+00:00');
    const t2 = parseIsoToMicros('2026-12-13T00:22:59.622900+00:00');
    const t5digits = parseIsoToMicros('2026-12-12T16:59:42.65609+00:00');

    expect(t1).not.toBeNull();
    expect(t2).not.toBeNull();
    expect(t1! < t2!).toBe(true);
    expect(t5digits).toBe(BigInt(Date.parse('2026-12-12T16:59:42.656Z')) * 1000n + 90n);

    expect(
      shouldYieldToCandidateNotification(
        { id: 'b', status: 'PROCESSING', createdAt: '2026-12-13T00:22:59.622603+00:00' },
        { id: 'a', createdAt: '2026-12-13T00:22:59.622900+00:00' },
      ),
    ).toBe(true);
    expect(
      shouldYieldToCandidateNotification(
        { id: 'a', status: 'PROCESSING', createdAt: '2026-12-13T00:22:59.622900+00:00' },
        { id: 'b', createdAt: '2026-12-13T00:22:59.622603+00:00' },
      ),
    ).toBe(false);
  });

  it('3. Desempata por receivedAt y luego por id cuando timestamps son iguales o ausentes', () => {
    const byReceivedAtA = { id: 'z_id', status: 'RECEIVED', receivedAt: 1000 };
    const byReceivedAtB = { id: 'a_id', status: 'PROCESSING', receivedAt: 1005 };

    expect(shouldYieldToCandidateNotification(byReceivedAtA, byReceivedAtB)).toBe(true);
    expect(shouldYieldToCandidateNotification(byReceivedAtB, byReceivedAtA)).toBe(false);

    const sameTimeA = {
      id: '11111111-0000-0000-0000-000000000001',
      status: 'PROCESSING',
      createdAt: '2026-12-13T00:22:59.622000+00:00',
      receivedAt: 1000,
    };
    const sameTimeB = {
      id: '22222222-0000-0000-0000-000000000002',
      status: 'PROCESSING',
      createdAt: '2026-12-13T00:22:59.622000+00:00',
      receivedAt: 1000,
    };

    expect(shouldYieldToCandidateNotification(sameTimeA, sameTimeB)).toBe(true);
    expect(shouldYieldToCandidateNotification(sameTimeB, sameTimeA)).toBe(false);
  });

  it('4. PROCESSED (y status ausente en mocks) siempre gana aunque tenga createdAt posterior', () => {
    expect(
      shouldYieldToCandidateNotification(
        {
          id: 'newer_processed',
          status: 'PROCESSED',
          createdAt: '2026-12-13T00:23:05.000000+00:00',
        },
        {
          id: 'older_current',
          createdAt: '2026-12-13T00:22:59.000000+00:00',
        },
      ),
    ).toBe(true);

    expect(
      shouldYieldToCandidateNotification(
        { id: 'mock_without_status', createdAt: '2026-12-13T00:23:05.000000+00:00' },
        { id: 'older_current', createdAt: '2026-12-13T00:22:59.000000+00:00' },
      ),
    ).toBe(true);
  });

  it('5. Un PROCESSING atascado (> 30s más antiguo) NO bloquea un pago nuevo', () => {
    const staleCand = {
      id: 'stuck_proc',
      status: 'PROCESSING',
      createdAt: new Date(1_700_000_000_000).toISOString(),
    };
    const freshCurr = {
      id: 'fresh_proc',
      createdAt: new Date(1_700_000_000_000 + IN_FLIGHT_DEDUP_STALE_MS + 1000).toISOString(),
    };

    expect(shouldYieldToCandidateNotification(staleCand, freshCurr)).toBe(false);
  });

  it('6. DUPLICATE_PAYMENT e IGNORED_NON_PAYMENT nunca bloquean', () => {
    expect(
      shouldYieldToCandidateNotification(
        { id: 'dup', status: 'DUPLICATE_PAYMENT', createdAt: '2026-12-13T00:22:59.000000+00:00' },
        { id: 'curr', createdAt: '2026-12-13T00:22:59.500000+00:00' },
      ),
    ).toBe(false);

    expect(
      shouldYieldToCandidateNotification(
        { id: 'ignored', status: 'IGNORED_NON_PAYMENT', createdAt: '2026-12-13T00:22:59.000000+00:00' },
        { id: 'curr', createdAt: '2026-12-13T00:22:59.500000+00:00' },
      ),
    ).toBe(false);
  });
});
