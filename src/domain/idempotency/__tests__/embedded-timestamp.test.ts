import { describe, expect, it } from 'vitest';
import {
  extractEmbeddedPaymentTimestampMs,
  isEmbeddedTimestampMatch,
  resolveReliableEmbeddedPaymentTimestampMs,
} from '../embedded-timestamp.js';

describe('embedded-timestamp', () => {
  describe('extractEmbeddedPaymentTimestampMs', () => {
    it('extrae fecha y hora en formato 12h p.m./a.m. de SMS Nequi Negocios 890806 (UTC-5)', () => {
      const smsNight =
        'Notificacion Nequi: el negocio LA SINVERGUECERIA BURGUER recibio $21.000 de LINDA TALIA ORTIZ CATUCHE el 15/12/2026 a las 10:42 p.m. a través de Bre-B.';
      // 15/12/2026 22:42:00 COT (UTC-5) => 2026-12-16T03:42:00.000Z
      expect(extractEmbeddedPaymentTimestampMs(smsNight)).toBe(
        Date.UTC(2026, 11, 16, 3, 42, 0),
      );

      const smsTwoKrnales =
        'Nequi: Tu negocio LOS 2 KRNALESLD recibio $25 de YEISON MURCIA el 15/12/2026 a las 08:50 p.m. a través de Bre-B - Vende mas con Nequi Negocios.';
      expect(extractEmbeddedPaymentTimestampMs(smsTwoKrnales)).toBe(
        Date.UTC(2026, 11, 16, 1, 50, 0),
      );

      const smsSingularHour =
        'Nequi: Tu negocio TEST recibio $10.000 de ANA el 15/12/2026 a la 1:05 p.m.';
      expect(extractEmbeddedPaymentTimestampMs(smsSingularHour)).toBe(
        Date.UTC(2026, 11, 15, 18, 5, 0),
      );

      const smsMidnight =
        'Nequi: Tu negocio TEST recibio $10.000 de ANA el 15/12/2026 a las 12:00 a.m.';
      expect(extractEmbeddedPaymentTimestampMs(smsMidnight)).toBe(
        Date.UTC(2026, 11, 15, 5, 0, 0),
      );

      const smsNoon =
        'Nequi: Tu negocio TEST recibio $10.000 de ANA el 15/12/2026 a las 12:30 p.m.';
      expect(extractEmbeddedPaymentTimestampMs(smsNoon)).toBe(
        Date.UTC(2026, 11, 15, 17, 30, 0),
      );
    });

    it('extrae fecha y hora en formato 24h de SMS Bancolombia 85540 y 85784', () => {
      const sms85540 =
        'Bancolombia: NATHALLY, recibiste una transferencia de JADY ALEXA RODRIGUEZ JIMENEZ por $20,000.00 en tu cuenta *7398 conectada a la llave @nathally261 el 15/12/26 a las 21:47.';
      expect(extractEmbeddedPaymentTimestampMs(sms85540)).toBe(
        Date.UTC(2026, 11, 16, 2, 47, 0),
      );

      const sms85784 =
        'Bancolombia: Recibiste una transferencia por $800,000 de BRAYAN MIRANDA en tu cuenta **4016, el 15/12/2026 a las 18:43. Si tienes dudas, hablemos: 018000931987.';
      expect(extractEmbeddedPaymentTimestampMs(sms85784)).toBe(
        Date.UTC(2026, 11, 15, 23, 43, 0),
      );
    });

    it('extrae fecha y hora de correos HTML Nequi Negocios Bre-B (Fecha: DD/MM/YYYY HH:mm:ss)', () => {
      const htmlEmail =
        '<table><tr><th>Fecha:</th><td>15/12/2026 22:42:58</td></tr><tr><th>Pagador:</th><td>Linda talia Ortiz catuche</td></tr></table>';
      expect(extractEmbeddedPaymentTimestampMs(htmlEmail)).toBe(
        Date.UTC(2026, 11, 16, 3, 42, 58),
      );
    });

    it('extrae fecha textual en español (correos Nequi/DaviPlata)', () => {
      const emailEs =
        'Recibiste 200 de EDWIN MURCIA el 18 de noviembre de 2026 a las 12:05 p.m, desde el banco Nequi.';
      expect(extractEmbeddedPaymentTimestampMs(emailEs)).toBe(
        Date.UTC(2026, 10, 18, 17, 5, 0),
      );
    });

    it('extrae fecha y hora ISO en SMS Banco Davivienda 85104 (UTC-5)', () => {
      const smsDavivienda =
        'Banco Davivienda le informa pago de DANIEL FERNANDO LOPEZ SAR por 9500 con comision de 0, a PAN PAN Y PAN en T000. 2026-12-04 14:03:37.';
      // 2026-12-04 14:03:37 COT (UTC-5) => 2026-12-04T19:03:37.000Z
      expect(extractEmbeddedPaymentTimestampMs(smsDavivienda)).toBe(
        Date.UTC(2026, 11, 4, 19, 3, 37),
      );
    });

    it('rechaza fechas imposibles, horas fuera de rango y textos sin fecha', () => {
      expect(
        extractEmbeddedPaymentTimestampMs('Recibiste $10.000 el 31/02/2026 a las 10:00 a.m.'),
      ).toBeNull();
      expect(
        extractEmbeddedPaymentTimestampMs('Recibiste $10.000 el 15/12/2026 a las 25:00'),
      ).toBeNull();
      expect(
        extractEmbeddedPaymentTimestampMs('Recibiste $10.000 el 15/12/2026 a las 13:00 p.m.'),
      ).toBeNull();
      expect(
        extractEmbeddedPaymentTimestampMs('DIEGO BUITRAGO te envió 150000, ¡lo mejor!'),
      ).toBeNull();
      expect(extractEmbeddedPaymentTimestampMs('')).toBeNull();
      expect(extractEmbeddedPaymentTimestampMs(null)).toBeNull();
    });
  });

  describe('resolveReliableEmbeddedPaymentTimestampMs', () => {
    it('acepta retrasos de operador <= 24h y desfase futuro <= 5m', () => {
      const realMs = Date.UTC(2026, 11, 16, 1, 50, 0); // 08:50 p.m. COT
      const text =
        'Nequi: Tu negocio LOS 2 KRNALESLD recibio $25 de YEISON MURCIA el 15/12/2026 a las 08:50 p.m.';

      // Retraso de 1h50m
      expect(
        resolveReliableEmbeddedPaymentTimestampMs(text, realMs + 110 * 60_000),
      ).toBe(realMs);

      // Ligeramente adelantado (2m) por truncamiento de segundos
      expect(
        resolveReliableEmbeddedPaymentTimestampMs(text, realMs - 2 * 60_000),
      ).toBe(realMs);
    });

    it('descarta fechas > 24h en el pasado (fixtures viejos) o > 5m en el futuro', () => {
      const realMs = Date.UTC(2026, 11, 16, 1, 50, 0);
      const text =
        'Nequi: Tu negocio LOS 2 KRNALESLD recibio $25 de YEISON MURCIA el 15/12/2026 a las 08:50 p.m.';

      expect(
        resolveReliableEmbeddedPaymentTimestampMs(text, realMs + 25 * 60 * 60_000),
      ).toBeNull();
      expect(
        resolveReliableEmbeddedPaymentTimestampMs(text, realMs - 10 * 60_000),
      ).toBeNull();
    });
  });

  describe('isEmbeddedTimestampMatch', () => {
    it('compara contra candidateEmbeddedMs dentro de ±2 min o contra candidateCapturedAt (-2m a +4m)', () => {
      const smsEmbedded = Date.UTC(2026, 11, 16, 3, 42, 0); // 22:42:00
      const emailEmbedded = Date.UTC(2026, 11, 16, 3, 42, 58); // 22:42:58
      const otherPaymentEmbedded = Date.UTC(2026, 11, 16, 2, 30, 0); // 21:30:00

      expect(isEmbeddedTimestampMatch(smsEmbedded, emailEmbedded + 4000, emailEmbedded)).toBe(true);
      expect(isEmbeddedTimestampMatch(smsEmbedded, otherPaymentEmbedded, otherPaymentEmbedded)).toBe(false);

      // Candidato sin timestamp embebido (capturado en tiempo real a las 22:43:04)
      expect(isEmbeddedTimestampMatch(smsEmbedded, smsEmbedded + 64_000, null)).toBe(true);
      // Candidato sin timestamp embebido capturado 10 min después -> no coincide
      expect(isEmbeddedTimestampMatch(smsEmbedded, smsEmbedded + 600_000, null)).toBe(false);
    });
  });
});
