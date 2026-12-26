import { describe, it, expect } from 'vitest';
import {
  parseBankingNotification,
  cleanCopAmount,
  normalizeSenderName,
} from '../engine.js';

describe('Motor de Parsing de Notificaciones Bancarias (Ticket 08)', () => {
  describe('1. Utilidades Puras de Limpieza de Montos y Nombres', () => {
    it('debe limpiar montos en formato colombiano a numero entero estricto', () => {
      expect(cleanCopAmount('$15.000')).toBe(15000);
      expect(cleanCopAmount('15,000.00')).toBe(15000);
      expect(cleanCopAmount('$ 1.500.000')).toBe(1500000);
      expect(cleanCopAmount('50000')).toBe(50000);
      expect(cleanCopAmount('$25,000')).toBe(25000);
      expect(cleanCopAmount('$ 2.350.500,00')).toBe(2350500);
    });

    it('debe normalizar nombres latinos con tildes, enie y espacios multiples', () => {
      expect(normalizeSenderName('  JUAN   CARLOS   MUÑOZ  ')).toBe('Juan Carlos Muñoz');
      expect(normalizeSenderName('ÁNGEL MARÍA PEÑA')).toBe('Ángel María Peña');
      expect(normalizeSenderName('pepito perez')).toBe('Pepito Perez');
      expect(normalizeSenderName('ÍÑIGO BUSTAMANTE')).toBe('Íñigo Bustamante');
    });
  });

  describe('2. Extracción Exitosa en Nequi', () => {
    it('debe parsear abono estandar: ¡Plata recibida! Juan Perez te envió $15.000 a tu Nequi', () => {
      const rawText = '¡Plata recibida! Juan Perez te envió $15.000 a tu Nequi.';
      const res = parseBankingNotification(rawText, 'Nequi', 'com.nequi.MobileApp');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('NEQUI');
        expect(res.payment.amount).toBe(15000);
        expect(res.payment.senderName).toBe('Juan Perez');
        expect(res.payment.rawText).toBe(rawText);
      }
    });

    it('debe parsear formato con saldo: Te transfirieron $50.000 de Pepito Pérez (Saldo: $150.000)', () => {
      const rawText = 'Te transfirieron $50.000 de Pepito Pérez (Saldo: $150.000)';
      const res = parseBankingNotification(rawText, 'Nequi', 'com.nequi.MobileApp');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('NEQUI');
        expect(res.payment.amount).toBe(50000);
        expect(res.payment.senderName).toBe('Pepito Pérez');
      }
    });

    it('debe parsear transferencias por Transfiya entrantes a Nequi', () => {
      const rawText = 'Te enviaron $30.000 por Transfiya de Carlos Mendoza.';
      const res = parseBankingNotification(rawText, 'Nequi', 'com.nequi.MobileApp');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('NEQUI');
        expect(res.payment.amount).toBe(30000);
        expect(res.payment.senderName).toBe('Carlos Mendoza');
      }
    });

    it('debe parsear montos millonarios y nombres en mayusculas sostenidas', () => {
      const rawText = 'Te pasaron $1.250.000 de ANDRES FELIPE RUIZ';
      const res = parseBankingNotification(rawText, 'Nequi');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('NEQUI');
        expect(res.payment.amount).toBe(1250000);
        expect(res.payment.senderName).toBe('Andres Felipe Ruiz');
      }
    });

    it('debe parsear notificacion estandar y referencia: Te acaban de enviar $1.000 en Nequi. Ref: M78998319', () => {
      const rawText = 'Te acaban de enviar $1.000 en Nequi. Ref: M78998319';
      const res = parseBankingNotification(rawText, 'Nequi', 'com.nequi.MobileApp');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('NEQUI');
        expect(res.payment.amount).toBe(1000);
        expect(res.payment.senderName).toBe('Nequi');
        expect(res.payment.reference).toBe('M78998319');
      }
    });

    it('debe parsear notificacion generica de Nequi sin remitente explicito', () => {
      const rawText = '¡Te llegó plata! Te enviaron $10.000 a tu Nequi.';
      const res = parseBankingNotification(rawText, 'Nequi', 'com.nequi.MobileApp');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('NEQUI');
        expect(res.payment.amount).toBe(10000);
        expect(res.payment.senderName).toBe('Nequi');
      }
    });

    it('debe parsear SMS oficial de Nequi Negocios / Bre-B (890806)', () => {
      const rawText =
        'Nequi: Tu negocio LA SINVERGUECERIA BURGUER recibio $110 de YEISON MURCIA el 15/11/2026 a las 10:25 p.m. a través de Bre-B - Vende mas con Nequi Negocios.';
      const res = parseBankingNotification(rawText, '890806', 'com.google.android.apps.messaging');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('NEQUI');
        expect(res.payment.amount).toBe(110);
        expect(res.payment.senderName).toBe('Yeison Murcia');
      }
    });

    it('debe parsear nuevo formato SMS Nequi Negocios (890806): "Notificacion Nequi: el negocio ... recibio ..."', () => {
      const rawText =
        'Notificacion Nequi: el negocio LA SINVERGUECERIA BURGUER  recibio $55.000 de EDSON VANEGAS el 26/11/2026 a las 09:29 p.m. a través de Bre-B.';
      const res = parseBankingNotification(rawText, '890806');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('NEQUI');
        expect(res.payment.amount).toBe(55000);
        expect(res.payment.senderName).toBe('Edson Vanegas');
      }
    });

    it('debe parsear SMS oficial de Nequi Bre-B directo sin prefijo de negocio', () => {
      const rawText =
        'Nequi: Recibiste $50.000 de PEDRO PEREZ el 15/11/2026 a través de Bre-B';
      const res = parseBankingNotification(rawText, '890806', 'com.android.mms');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('NEQUI');
        expect(res.payment.amount).toBe(50000);
        expect(res.payment.senderName).toBe('Pedro Perez');
      }
    });

    it('debe parsear formato real de produccion Nequi: EDWIN MURCIA te envió 100000, ¡lo mejor!', () => {
      const rawText = 'EDWIN MURCIA te envió 100000, ¡lo mejor!';
      const res = parseBankingNotification(rawText, 'Envío', 'com.nequi.MobileApp');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('NEQUI');
        expect(res.payment.amount).toBe(100000);
        expect(res.payment.senderName).toBe('Edwin Murcia');
      }
    });

    it('debe parsear transferencia entrante por Bre-B en Nequi', () => {
      const rawText = 'Te enviaron $66.000. Entra a tu app y revisa tu saldo.';
      const res = parseBankingNotification(
        rawText,
        'Te enviaron plata por Bre-B',
        'com.nequi.MobileApp',
      );

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('NEQUI');
        expect(res.payment.amount).toBe(66000);
        expect(res.payment.senderName).toBe('Transferencia Bre-B');
      }
    });
  });

  describe('3. Extracción Exitosa en Daviplata', () => {
    it('debe parsear abono oficial: DaviPlata le informa que recibio $25.000 de Laura Gomez', () => {
      const rawText = 'DaviPlata le informa que recibio $25.000 de Laura Gomez';
      const res = parseBankingNotification(rawText, 'DaviPlata', 'com.davivienda.daviplata');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('DAVIPLATA');
        expect(res.payment.amount).toBe(25000);
        expect(res.payment.senderName).toBe('Laura Gomez');
      }
    });

    it('debe parsear formato con mayusculas: Recibiste una transferencia de $50.000 de MARIA GOMEZ', () => {
      const rawText = 'Recibiste una transferencia de $50.000 de MARIA GOMEZ';
      const res = parseBankingNotification(rawText, 'DaviPlata', 'com.davivienda.daviplata');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('DAVIPLATA');
        expect(res.payment.amount).toBe(50000);
        expect(res.payment.senderName).toBe('Maria Gomez');
      }
    });

    it('debe parsear formato con decimales: DaviPlata: Recibiste $100,000.00 de Pedro Picapiedra', () => {
      const rawText = 'DaviPlata: Recibiste $100,000.00 de Pedro Picapiedra';
      const res = parseBankingNotification(rawText, 'DaviPlata');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('DAVIPLATA');
        expect(res.payment.amount).toBe(100000);
        expect(res.payment.senderName).toBe('Pedro Picapiedra');
      }
    });

    it('debe parsear formato real DaviPlata sin remitente: Recibiste $100. Para saber mas, consulta tus movimientos.', () => {
      const rawText = 'Recibiste $100. Para saber mas, consulta tus movimientos.';
      const res = parseBankingNotification(rawText, 'DaviPlata', 'com.daviplata.appfintech');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('DAVIPLATA');
        expect(res.payment.amount).toBe(100);
        expect(res.payment.senderName).toBe('DaviPlata');
      }
    });

    it('debe identificar aviso de Llaves sin monto en DaviPlata: Transaccion exitosa: Recibiste Plata de otra entidad usando Llaves', () => {
      const rawText = 'Transaccion exitosa: Recibiste Plata de otra entidad usando Llaves, consulta el detalle';
      const res = parseBankingNotification(rawText, 'DaviPlata', 'com.daviplata.appfintech');

      // Al no incluir monto, debe indicar la razón precisa de requerir verificación manual
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error).toBe('DAVIPLATA_LLAVES_UNSPECIFIED_AMOUNT');
      }
    });
  });

  describe('4. Extracción Exitosa en Bancolombia', () => {
    it('debe parsear SMS oficial de Bancolombia con Llaves/Bre-B (caso real del usuario)', () => {
      const rawText =
        'Bancolombia: JEFFERSON, recibiste una transferencia de YEISON STIVEN MURCIA CALVO por $15.00 en tu cuenta *5871 conectada a la llave @jefferson0769 el 20/11/26 a las 10:39. Con llaves es de una y gratis. Dudas al 018000912345.';
      const res = parseBankingNotification(rawText, 'Bancolombia', 'com.bancolombia.personas');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('BANCOLOMBIA');
        expect(res.payment.amount).toBe(15);
        expect(res.payment.senderName).toBe('Yeison Stiven Murcia Calvo');
        expect(res.payment.reference).toBe('*5871');
        expect(res.payment.rawText).toBe(rawText);
      }
    });

    it('debe parsear SMS de Bancolombia con monto estándar en miles ($50.000)', () => {
      const rawText =
        'Bancolombia: JEFFERSON, recibiste una transferencia de MARIA CAMILA LOPEZ por $50.000 en tu cuenta *5871 el 20/11/26 a las 10:45.';
      const res = parseBankingNotification(rawText, 'Bancolombia');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('BANCOLOMBIA');
        expect(res.payment.amount).toBe(50000);
        expect(res.payment.senderName).toBe('Maria Camila Lopez');
        expect(res.payment.reference).toBe('*5871');
      }
    });

    it('debe parsear transferencia tradicional: Bancolombia le informa que recibio una transferencia por $120.000 de PEDRO PEREZ', () => {
      const rawText =
        'Bancolombia le informa que recibio una transferencia por $120.000 de PEDRO PEREZ en su cuenta *3456.';
      const res = parseBankingNotification(rawText, 'Bancolombia');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('BANCOLOMBIA');
        expect(res.payment.amount).toBe(120000);
        expect(res.payment.senderName).toBe('Pedro Perez');
      }
    });

    it('debe parsear abono por Transfiya a cuenta Bancolombia', () => {
      const rawText =
        'Bancolombia: Te transfirieron $35.000 por Transfiya de ANDRES FELIPE GOMEZ en tu cuenta *5871.';
      const res = parseBankingNotification(rawText, 'Bancolombia');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('BANCOLOMBIA');
        expect(res.payment.amount).toBe(35000);
        expect(res.payment.senderName).toBe('Andres Felipe Gomez');
      }
    });

    it('debe parsear abonos en Bancolombia A la mano', () => {
      const rawText = 'Bancolombia A la mano: recibiste $80.000 de LAURA RESTREPO.';
      const res = parseBankingNotification(rawText, 'A la mano', 'com.bancolombia.mimovil');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('BANCOLOMBIA');
        expect(res.payment.amount).toBe(80000);
        expect(res.payment.senderName).toBe('Laura Restrepo');
      }
    });

    it('debe parsear pagos QR de Bancolombia', () => {
      const rawText = 'Bancolombia: recibiste un pago de CARLOS MENDOZA por $42.500 en tu cuenta *5871.';
      const res = parseBankingNotification(rawText, 'Bancolombia');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('BANCOLOMBIA');
        expect(res.payment.amount).toBe(42500);
        expect(res.payment.senderName).toBe('Carlos Mendoza');
      }
    });

    it('debe parsear pagos QR reales de Bancolombia con nombre de comercio MERCACREDITO y remitente 85540', () => {
      const text = 'Bancolombia: MERCACREDITO, recibiste un pago de JEFFERSON TORO ALEGRIA por $10.00 en tu cuenta *5871 conectado a la llave 0079127304 el 21/11/2026 a las 13:02. Con codigo QR es facil y de una. Dudas al 018000912345.';
      const res = parseBankingNotification(text, '85540', 'com.google.android.apps.messaging');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('BANCOLOMBIA');
        expect(res.payment.amount).toBe(10);
        expect(res.payment.senderName).toBe('Jefferson Toro Alegria');
      }
    });

    it('debe parsear transferencias de llaves de Bancolombia con nombre de usuario JEFFERSON', () => {
      const text = 'Bancolombia: JEFFERSON, recibiste una transferencia de YEISON STIVEN MURCIA CALVO por $15.00 en tu cuenta *5871 conectada a la llave @jefferson0769 el 21/11/26 a las 12:57. Con llaves es de una y gratis. Dudas al 018000912345.';
      const res = parseBankingNotification(text, 'Bancolombia', 'com.google.android.apps.messaging');

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.payment.wallet).toBe('BANCOLOMBIA');
        expect(res.payment.amount).toBe(15);
        expect(res.payment.senderName).toBe('Yeison Stiven Murcia Calvo');
      }
    });
  });

  describe('5. Rechazo Estricto de Falsos Positivos (Anti-Fraude y Publicidad)', () => {
    it('debe rechazar notificaciones promocionales de Nequi y Daviplata', () => {
      const promo1 = '¡Pide tu tarjeta Nequi hoy y disfruta de descuentos!';
      const promo2 = 'Conoce el nuevo crédito salvavidas que DaviPlata tiene para ti.';

      const res1 = parseBankingNotification(promo1, 'Nequi');
      const res2 = parseBankingNotification(promo2, 'DaviPlata');

      expect(res1.success).toBe(false);
      if (!res1.success) {
        expect(res1.error).toBe('NOT_A_PAYMENT');
      }
      expect(res2.success).toBe(false);
      if (!res2.success) {
        expect(res2.error).toBe('NOT_A_PAYMENT');
      }
    });

    it('debe rechazar retiros de cajero o corresponsal bancario', () => {
      const retiro1 = 'Retiro exitoso de cajero por $50.000. Tu nuevo saldo es $20.000.';
      const retiro2 = 'Sacaste $100.000 de tu Nequi en cajero Bancolombia.';

      const res1 = parseBankingNotification(retiro1, 'DaviPlata');
      const res2 = parseBankingNotification(retiro2, 'Nequi');

      expect(res1.success).toBe(false);
      if (!res1.success) {
        expect(res1.error).toBe('NOT_A_PAYMENT');
      }
      expect(res2.success).toBe(false);
      if (!res2.success) {
        expect(res2.error).toBe('NOT_A_PAYMENT');
      }
    });

    it('debe rechazar pagos salientes y débitos (evitar falsos abonos)', () => {
      const salida1 = 'Enviaste plata a 3001234567 por $20.000.';
      const salida2 = 'Pagaste $45.000 en Supermercado La 14 con tu tarjeta.';
      const salida3 = 'Enviaste $15.000 de tu Nequi a Juan Perez.';

      const res1 = parseBankingNotification(salida1, 'Nequi');
      const res2 = parseBankingNotification(salida2, 'DaviPlata');
      const res3 = parseBankingNotification(salida3, 'Nequi');

      expect(res1.success).toBe(false);
      if (!res1.success) {
        expect(res1.error).toBe('NOT_A_PAYMENT');
      }
      expect(res2.success).toBe(false);
      if (!res2.success) {
        expect(res2.error).toBe('NOT_A_PAYMENT');
      }
      expect(res3.success).toBe(false);
      if (!res3.success) {
        expect(res3.error).toBe('NOT_A_PAYMENT');
      }
    });

    it('debe rechazar avisos de seguridad y claves dinamicas', () => {
      const seguridad1 = 'Tu clave dinámica es 948123. No la compartas con nadie.';
      const seguridad2 = 'Detectamos un nuevo inicio de sesión en tu cuenta Nequi.';

      const res1 = parseBankingNotification(seguridad1, 'DaviPlata');
      const res2 = parseBankingNotification(seguridad2, 'Nequi');

      expect(res1.success).toBe(false);
      if (!res1.success) {
        expect(res1.error).toBe('NOT_A_PAYMENT');
      }
      expect(res2.success).toBe(false);
      if (!res2.success) {
        expect(res2.error).toBe('NOT_A_PAYMENT');
      }
    });

    it('debe rechazar envíos de plata salientes exitosos y promos de Bolsillos Nequi', () => {
      const envioSaliente =
        'Te contamos que el envío de plata por $71.100 fue exitoso. Puedes revisar en tus movimientos el detalle del envío.';
      const promoBolsillos =
        'Por eso, desbloqueaste los nuevos Bolsillos Interesantes de Nequi. 💜 Crea uno y haz crecer tu plata hasta un 10 % E.A. 💸 Hazlo aquí. Aplican TyC.';

      const resSaliente = parseBankingNotification(
        envioSaliente,
        'Envío de plata exitoso',
        'com.nequi.MobileApp',
      );
      const resPromo = parseBankingNotification(
        promoBolsillos,
        'Tu nos interesas 😏',
        'com.nequi.MobileApp',
      );

      expect(resSaliente.success).toBe(false);
      expect(resPromo.success).toBe(false);
    });

    it('debe rechazar transacciones no monetarias y salidas de dinero en Bancolombia', () => {
      const compra =
        'Bancolombia: Compra por $45.000 con tu tarjeta *1234 en EXITO CALLE 80 el 20/11/26.';
      const retiro =
        'Bancolombia: Retiro por $100.000 en cajero 1234 el 20/11/26.';
      const clave =
        'Bancolombia: Tu clave dinamica es 849201. Valida por 5 minutos.';
      const avisoLlaves =
        '¡Esto te interesa! Información de tus llaves Bancolombia: JEFFERSON Genial. Ya puedes recibir dinero con tu llave.';

      const resCompra = parseBankingNotification(compra, 'Bancolombia');
      const resRetiro = parseBankingNotification(retiro, 'Bancolombia');
      const resClave = parseBankingNotification(clave, 'Bancolombia');
      const resAviso = parseBankingNotification(avisoLlaves, 'Bancolombia');

      expect(resCompra.success).toBe(false);
      expect(resRetiro.success).toBe(false);
      expect(resClave.success).toBe(false);
      expect(resAviso.success).toBe(false);
    });

    it('debe parsear SMS reales de QR/Llave Bancolombia desde 85540 (caso Muzo a mil con centavos .00 y miles con coma)', () => {
      const sms1 =
        'Bancolombia: MUZO A MIL, recibiste un pago de LUIS QUIROGA por $5,800.00 en tu cuenta *4016 conectado a la llave 0091585782 el 02/12/2026 a las 18:13. Con codigo QR es facil y de una. Dudas al 018000912345.';
      const sms2 =
        'Bancolombia: MUZO A MIL, recibiste un pago de YEISON STIVEN MURCIA CALVO por $11.00 en tu cuenta *4016 conectado a la llave 0091585782 el 02/12/2026 a las 18:46. Con codigo QR es facil y de una. Dudas al 018000912345.';

      const r1 = parseBankingNotification(
        sms1,
        '85540',
        'com.google.android.apps.messaging',
      );
      const r2 = parseBankingNotification(
        sms2,
        '85540',
        'com.bancolombia.personas',
      );

      expect(r1).toEqual({
        success: true,
        payment: {
          wallet: 'BANCOLOMBIA',
          amount: 5800,
          senderName: 'Luis Quiroga',
          reference: '*4016',
          rawText: sms1,
        },
      });
      expect(r2).toEqual({
        success: true,
        payment: {
          wallet: 'BANCOLOMBIA',
          amount: 11,
          senderName: 'Yeison Stiven Murcia Calvo',
          reference: '*4016',
          rawText: sms2,
        },
      });
    });

    it('debe parsear SMS reales de Banco Davivienda desde 85104 (caso Pan, Pan y Pan) sin capturar T000 como referencia', () => {
      const sms1 =
        'Banco Davivienda le informa pago de XIMENA DEL PILAR SANTANA por 7500 con comision de 0, a PAN PAN Y PAN en T000. 2026-12-04 11:18:44.';
      const sms2 =
        'Banco Davivienda le informa pago de DANIEL FERNANDO LOPEZ SAR por 9500 con comision de 0, a PAN PAN Y PAN en T000. 2026-12-04 14:03:37.';
      const sms3 =
        'Banco Davivienda le informa pago de BEATRIZ CECILIA RIANO VAL por 115000 con comision de 0, a PAN PAN Y PAN en T000. 2026-12-04 15:46:47.';

      expect(
        parseBankingNotification(sms1, '85104', 'com.davivienda.bancamovil'),
      ).toEqual({
        success: true,
        payment: {
          wallet: 'DAVIPLATA',
          amount: 7500,
          senderName: 'Ximena Del Pilar Santana',
          reference: null,
          rawText: sms1,
        },
      });

      expect(
        parseBankingNotification(sms2, '85104', 'com.google.android.apps.messaging'),
      ).toEqual({
        success: true,
        payment: {
          wallet: 'DAVIPLATA',
          amount: 9500,
          senderName: 'Daniel Fernando Lopez Sar',
          reference: null,
          rawText: sms2,
        },
      });

      expect(parseBankingNotification(sms3, '85104')).toEqual({
        success: true,
        payment: {
          wallet: 'DAVIPLATA',
          amount: 115000,
          senderName: 'Beatriz Cecilia Riano Val',
          reference: null,
          rawText: sms3,
        },
      });
    });

    it('debe rechazar egresos, compras y retiros de Banco Davivienda', () => {
      expect(
        parseBankingNotification(
          'Banco Davivienda le informa compra por 45000 en SUPERMERCADO. 2026-12-04 14:03:37.',
          '85104',
          'com.davivienda.bancamovil',
        ).success,
      ).toBe(false);
      expect(
        parseBankingNotification(
          'Banco Davivienda le informa retiro por 100000 en cajero. 2026-12-04 14:03:37.',
          '85104',
          'com.davivienda.bancamovil',
        ).success,
      ).toBe(false);
      expect(
        parseBankingNotification(
          'Banco Davivienda le informa pago de factura por 80000 en CODENSA. 2026-12-04 14:03:37.',
          '85104',
          'com.davivienda.bancamovil',
        ).success,
      ).toBe(false);
    });
  });
});

