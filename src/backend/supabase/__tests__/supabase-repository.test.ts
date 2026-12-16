import { describe, expect, it, vi } from 'vitest';
import { SupabaseRepository } from '../repository.js';

describe('SupabaseRepository REST Adapter', () => {
  const repository = new SupabaseRepository({
    supabaseUrl: 'https://test-project.supabase.co',
    serviceKey: 'test_service_key',
  });

  it('debe registrar un nuevo enrollment token correctamente', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => [{}],
      text: async () => '',
    } as any);

    await repository.createEnrollmentToken({
      token: 'tok_123',
      merchantId: 'merch_1',
      deviceId: 'dev_1',
      expiresAt: 123456789,
      isConsumed: false,
      createdAt: 123450000,
    });

    expect(fetchSpy).toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('debe consultar y parsear un enrollment token existente', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => [
        {
          token: 'tok_abc',
          merchant_id: 'merch_42',
          device_id: 'dev_caja_1',
          expires_at: '1700000000000',
          is_consumed: false,
          created_at: '1699999000000',
        },
      ],
    } as any);

    const token = await repository.getEnrollmentToken('tok_abc');
    expect(token).not.toBeNull();
    expect(token?.token).toBe('tok_abc');
    expect(token?.merchantId).toBe('merch_42');
    expect(token?.deviceId).toBe('dev_caja_1');

    fetchSpy.mockRestore();
  });

  it('debe adquirir nonces y prevenir ataques de repetición en memoria', async () => {
    const firstAcquire = await repository.acquireNonce('dev_1', 'nonce_1', 60);
    expect(firstAcquire).toBe(true);

    const replayAcquire = await repository.acquireNonce('dev_1', 'nonce_1', 60);
    expect(replayAcquire).toBe(false);

    const differentNonce = await repository.acquireNonce('dev_1', 'nonce_2', 60);
    expect(differentNonce).toBe(true);
  });

  it('debe omitir failure_reason en updateNotification para evitar rechazo 400 de PostgREST', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => [{}],
      text: async () => '',
    } as any);

    await repository.updateNotification('notif_1', {
      status: 'IGNORED_NON_PAYMENT',
      failureReason: 'Promoción',
    });

    const callOptions = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    const sentBody = JSON.parse(callOptions.body as string);
    expect(sentBody.status).toBe('IGNORED_NON_PAYMENT');
    expect(sentBody.failure_reason).toBeUndefined();
    fetchSpy.mockRestore();
  });

  it('debe formatear huellas y notificaciones de un dispositivo en resetDeviceTestData', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [{ id: 'fp1' }],
        text: async () => '',
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [{ id: 'n1' }, { id: 'n2' }],
        text: async () => '',
      } as any);

    const result = await repository.resetDeviceTestData('dev_centinela_caja_1');
    expect(result.deletedFingerprints).toBe(1);
    expect(result.deletedNotifications).toBe(2);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    fetchSpy.mockRestore();
  });

  it('debe persistir last_heartbeat_at y updated_at al recibir heartbeat', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => [{ id: 'dev_5f38cd_caja_1' }],
      text: async () => '',
    } as any);

    await repository.upsertDeviceHeartbeat({
      deviceId: 'dev_5f38cd_caja_1',
      lastSeenAt: 1700000000000,
      batteryLevel: 88,
      isCharging: false,
      networkType: 'WIFI',
      appVersion: '0.2.2-beta',
      status: 'ONLINE',
    });

    const callUrl = String(fetchSpy.mock.calls[0]?.[0]);
    const callInit = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(callInit.body as string);
    expect(callUrl).toContain('/rest/v1/devices?id=eq.dev_5f38cd_caja_1');
    expect(callInit.method).toBe('PATCH');
    expect(body.last_heartbeat_at).toBe('2023-11-14T22:13:20.000Z');
    expect(body.updated_at).toBe('2023-11-14T22:13:20.000Z');
    expect(body.status).toBe('ACTIVE');
    fetchSpy.mockRestore();
  });

  describe('IBillingInvoicesRepository (Ticket 22)', () => {
    it('debe buscar comercio por billing_phone', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: async () => [
          {
            id: 'm_123',
            owner_id: 'o_123',
            name: 'Pizzería Napoles',
            status: 'ACTIVE',
            subscription_status: 'ACTIVE',
            subscription_ends_at: '2026-12-01T00:00:00Z',
            billing_phone: '+573113654315',
            created_at: '2026-11-01T00:00:00Z',
          },
        ],
      } as any);

      const merchant = await repository.findMerchantByBillingPhone('+573113654315');
      expect(merchant).not.toBeNull();
      expect(merchant?.id).toBe('m_123');
      expect(merchant?.name).toBe('Pizzería Napoles');
      expect(merchant?.billingPhone).toBe('+573113654315');

      const url = String(fetchSpy.mock.calls[0]?.[0]);
      expect(url).toContain('/rest/v1/merchants');
      fetchSpy.mockRestore();
    });

    it('debe buscar factura por reference_code', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: async () => [
          {
            id: 'inv_abc',
            merchant_id: 'm_123',
            amount_cop: 50000,
            reference_code: 'TYA-7B8K2M',
            status: 'PENDING',
          },
        ],
      } as any);

      const invoice = await repository.findInvoiceByReference('TYA-7B8K2M');
      expect(invoice).not.toBeNull();
      expect(invoice?.reference_code).toBe('TYA-7B8K2M');
      expect(invoice?.amount_cop).toBe(50000);

      const url = String(fetchSpy.mock.calls[0]?.[0]);
      expect(url).toContain('/rest/v1/billing_invoices');
      fetchSpy.mockRestore();
    });

    it('debe crear y marcar factura pagada', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            {
              id: 'inv_new',
              merchant_id: 'm_123',
              amount_cop: 50000,
              reference_code: 'TYA-AUTOREF',
              status: 'PENDING',
            },
          ],
        } as any)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            {
              id: 'inv_new',
              merchant_id: 'm_123',
              amount_cop: 50000,
              reference_code: 'TYA-AUTOREF',
              status: 'PAID',
              notification_id: 'notif_1',
            },
          ],
        } as any);

      const created = await repository.createInvoice({
        merchantId: 'm_123',
        amountCop: 50000,
        referenceCode: 'TYA-AUTOREF',
      });
      expect(created.id).toBe('inv_new');

      const paid = await repository.markInvoicePaid('inv_new', 'notif_1', 1700000000000);
      expect(paid.status).toBe('PAID');
      expect(paid.notification_id).toBe('notif_1');

      fetchSpy.mockRestore();
    });

    it('debe extender suscripción +30 días atómicamente', async () => {
      const nowMs = new Date('2026-11-15T00:00:00Z').getTime();
      const currentEnds = new Date('2026-11-20T00:00:00Z').toISOString();

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        // 1. getMerchantById
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            {
              id: 'm_123',
              name: 'Pizzería Napoles',
              subscription_status: 'ACTIVE',
              subscription_ends_at: currentEnds,
            },
          ],
        } as any)
        // 2. updateMerchantSubscription (PATCH)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            {
              id: 'm_123',
              subscription_status: 'ACTIVE',
              subscription_ends_at: '2026-12-20T00:00:00.000Z',
            },
          ],
        } as any);

      const result = await repository.extendMerchantSubscription('m_123', 30, nowMs);
      expect(result.previousEndsAt).toBe(currentEnds);
      expect(result.newEndsAt).toBe('2026-12-20T00:00:00.000Z');
      expect(result.daysRemaining).toBe(35);

      fetchSpy.mockRestore();
    });

    it('debe eliminar un dispositivo y desvincular sus recursos asociados', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        // 1. DELETE enrollment_tokens
        .mockResolvedValueOnce({ ok: true, json: async () => [] } as any)
        // 2. PATCH cashier_recipients
        .mockResolvedValueOnce({ ok: true, json: async () => [] } as any)
        // 3. DELETE payment_fingerprints
        .mockResolvedValueOnce({ ok: true, json: async () => [] } as any)
        // 4. DELETE captured_notifications
        .mockResolvedValueOnce({ ok: true, json: async () => [] } as any)
        // 5. DELETE devices
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [{ id: 'dev_caja_3', merchant_id: 'm_123' }],
        } as any);

      const deleted = await repository.deleteDevice('dev_caja_3', 'm_123');
      expect(deleted).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(5);

      fetchSpy.mockRestore();
    });

    it('debe hacer fallback multi-caja en findByMerchantFingerprint cuando merchant_id no existe aún (HTTP 400)', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        // 1. Consulta por merchant_id falla con 400 (columna aún no migrada)
        .mockResolvedValueOnce({ ok: false, status: 400, text: async () => 'column merchant_id does not exist' } as any)
        // 2. getMerchantDevices devuelve las cajas del comercio
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            { id: 'dev_bc8b5b_caja_1', status: 'ACTIVE', label: 'Caja 1' },
            { id: 'dev_bc8b5b_caja_2', status: 'ACTIVE', label: 'Caja 2' },
          ],
        } as any)
        // 3. Consulta fallback por device_id=in.(...) encuentra la huella de Caja 1
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            {
              id: 'fp_caja_1',
              device_id: 'dev_bc8b5b_caja_1',
              payment_fingerprint: 'abc123fp',
              wallet: 'NEQUI',
              amount: 1000,
              sender_name: 'Transferencia Bre-B',
              captured_at: 1795561863802,
            },
          ],
        } as any);

      const found = await repository.findByMerchantFingerprint('m_pruebas', 'abc123fp');
      expect(found).not.toBeNull();
      expect(found?.deviceId).toBe('dev_bc8b5b_caja_1');
      expect(found?.amount).toBe(1000);

      fetchSpy.mockRestore();
    });

    it('debe detectar duplicados entre dos cajas físicas distintas del mismo comercio e incluso con nombre Bre-B enriquecido', async () => {
      const baseTime = 1795564633822;
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        // 1. devices del comercio
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            { id: 'dev_bc8b5b_caja_1' },
            { id: 'dev_bc8b5b_caja_3' },
          ],
        } as any)
        // 2. captured_notifications filtradas por device_id=in.(...) y ventana de captured_at
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            {
              id: 'orig_4d50bc10',
              device_id: 'dev_bc8b5b_caja_1',
              amount: 1000,
              sender_name: 'Yeison Stiven Murcia Calvo', // Enriquecido desde Gmail!
              payment_reference: 'BREB-9C04698E',
              captured_at: baseTime,
              raw_title: 'Te enviaron plata por Bre-B',
              raw_text: 'Te enviaron $1.000. Entra a tu app y revisa tu saldo.',
              wallet_package: 'com.nequi.MobileApp',
            },
          ],
        } as any);

      const dup = await repository.findRecentDuplicatePayment({
        merchantId: 'bc8b5b58-1514-4daf-836f-3bc36a9f61b1',
        amount: 1000,
        capturedAt: baseTime,
        currentDeviceId: 'dev_bc8b5b_caja_3', // Otra caja física del mismo comercio!
        currentNotificationId: 'new_dup_id',
        senderName: 'Transferencia Bre-B', // Nombre genérico del push original!
        rawTitle: 'Te enviaron plata por Bre-B',
        rawText: 'Te enviaron $1.000. Entra a tu app y revisa tu saldo.',
      });

      expect(dup).not.toBeNull();
      expect(dup?.id).toBe('orig_4d50bc10');
      // Verificar que el query SQL filtró directamente por device_id=in.(...) y captured_at
      const secondCallUrl = String(fetchSpy.mock.calls[1][0]);
      expect(secondCallUrl).toContain('device_id=in.');
      expect(secondCallUrl).toContain('captured_at=gte.');

      fetchSpy.mockRestore();
    });

    it('debe usar on_conflict=endpoint en saveSubscription y lanzar error si PostgREST devuelve 404/500', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({
          ok: true,
          status: 201,
          text: async () => '',
        } as any)
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          text: async () => '{"code":"PGRST205","message":"table not found"}',
        } as any);

      await repository.saveSubscription({
        merchantId: 'm_123',
        endpoint: 'https://fcm.googleapis.com/fcm/send/token-1',
        keys: { p256dh: 'key-p256', auth: 'key-auth' },
        userAgent: 'Chrome Android',
      });

      const okCallUrl = String(fetchSpy.mock.calls[0]?.[0]);
      expect(okCallUrl).toContain('/rest/v1/web_push_subscriptions?on_conflict=endpoint');

      await expect(
        repository.saveSubscription({
          merchantId: 'm_123',
          endpoint: 'https://fcm.googleapis.com/fcm/send/token-2',
          keys: { p256dh: 'key-p256', auth: 'key-auth' },
        }),
      ).rejects.toThrow(/Error guardando suscripción Web Push \(404\)/);

      fetchSpy.mockRestore();
    });

    it('debe contabilizar alertas WhatsApp reales del mes desde captured_notifications.whatsapp_message_ids en getMerchantUsage', async () => {
      const nowMs = Date.UTC(2026, 10, 27, 16, 0, 0); // 27 Nov 2026 11:00 AM Bogota
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        // 1. getMerchantById
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            {
              id: 'bc8b5b58-1514-4daf-836f-3bc36a9f61b1',
              name: 'pruebas',
              plan_id: 'pro',
            },
          ],
        } as any)
        // 2. devices del comercio
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            { id: 'dev_bc8b5b_caja_1' },
            { id: 'cloud_email_bc8b5b58-1514-4daf-836f-3bc36a9f61b1' },
          ],
        } as any)
        // 3. captured_notifications con whatsapp_message_ids en el mes actual
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            { whatsapp_message_ids: ['wamid.1', 'wamid.2'] },
            { whatsapp_message_ids: ['wamid.3', 'wamid.4'] },
            { whatsapp_message_ids: ['wamid.5'] },
          ],
        } as any);

      const usage = await repository.getMerchantUsage(
        'bc8b5b58-1514-4daf-836f-3bc36a9f61b1',
        nowMs,
      );

      expect(usage.planId).toBe('pro');
      expect(usage.quotaAlerts).toBe(7500);
      expect(usage.usedAlerts).toBe(5);
      expect(String(fetchSpy.mock.calls[2][0])).toContain('2026-11-01T05%3A00%3A00.000Z');

      fetchSpy.mockRestore();
    });

    it('debe evitar cancelación mutua en carrera concurrente Centinela + Gmail (caso Divanas 12/12 $17.000)', async () => {
      const centinelaRow = {
        id: '23f83421-0c77-4585-9080-47969a94c4b6',
        device_id: 'dev_8ee014_caja_1',
        amount: 17000,
        sender_name: 'Maria Alejandra Nandar',
        payment_reference: 'M24089321',
        captured_at: 1797121377214,
        received_at: 1797121379433,
        created_at: '2026-12-13T00:22:59.622603+00:00',
        status: 'PROCESSING',
        raw_title: '890806',
        raw_text: 'Nequi: Tu negocio DIVANAS recibio $17.000 de MARIA ALEJANDRA NANDAR el 12/12/2026 a las 07:22 p.m. a través de Bre-B',
        wallet_package: 'com.nequi.MobileApp',
      };
      const gmailRow = {
        id: 'e53b41a5-3308-4a55-9b39-6383b5f48b4b',
        device_id: 'cloud_email_8ee014f0-3b8f-402d-8128-14c8e3e95027',
        amount: 17000,
        sender_name: 'Maria Alejandra Nandar',
        payment_reference: 'BREB-9A94C4B6',
        captured_at: 1797121378563,
        received_at: 1797121379317,
        created_at: '2026-12-13T00:22:59.669899+00:00',
        status: 'PROCESSING',
        raw_title: 'Detalle de tu venta por Bre-B',
        raw_text: 'Venta exitosa por $ 17.000 Pagador: Maria Alejandra Nandar',
        wallet_package: 'com.nequi.inbound.email',
      };

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        // Llamada 1 (Centinela): devices -> ref query -> window query (ve a Gmail más tardío en PROCESSING)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [{ id: centinelaRow.device_id }, { id: gmailRow.device_id }],
        } as any)
        .mockResolvedValueOnce({ ok: true, json: async () => [] } as any)
        .mockResolvedValueOnce({ ok: true, json: async () => [gmailRow] } as any)
        // Llamada 2 (Gmail): devices -> ref query -> window query (ve a Centinela más temprano en PROCESSING)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [{ id: centinelaRow.device_id }, { id: gmailRow.device_id }],
        } as any)
        .mockResolvedValueOnce({ ok: true, json: async () => [] } as any)
        .mockResolvedValueOnce({ ok: true, json: async () => [centinelaRow] } as any);

      // Centinela (created_at .622603) gana y retorna null para continuar procesando
      const dupForCentinela = await repository.findRecentDuplicatePayment({
        merchantId: '8ee014f0-3b8f-402d-8128-14c8e3e95027',
        amount: 17000,
        capturedAt: centinelaRow.captured_at,
        currentDeviceId: centinelaRow.device_id,
        currentNotificationId: centinelaRow.id,
        reference: 'M24089321',
        senderName: 'Maria Alejandra Nandar',
        rawTitle: centinelaRow.raw_title,
        rawText: centinelaRow.raw_text,
        currentCreatedAt: centinelaRow.created_at,
        currentReceivedAt: centinelaRow.received_at,
      });

      // Gmail (created_at .669899) cede ante Centinela y lo retorna como duplicado
      const dupForGmail = await repository.findRecentDuplicatePayment({
        merchantId: '8ee014f0-3b8f-402d-8128-14c8e3e95027',
        amount: 17000,
        capturedAt: gmailRow.captured_at,
        currentDeviceId: gmailRow.device_id,
        currentNotificationId: gmailRow.id,
        reference: 'M24089321',
        senderName: 'Maria Alejandra Nandar',
        rawTitle: gmailRow.raw_title,
        rawText: gmailRow.raw_text,
        currentCreatedAt: gmailRow.created_at,
        currentReceivedAt: gmailRow.received_at,
      });

      expect(dupForCentinela).toBeNull();
      expect(dupForGmail).not.toBeNull();
      expect(dupForGmail?.id).toBe(centinelaRow.id);

      fetchSpy.mockRestore();
    });

    it('debe detectar como duplicado un registro PROCESSED aunque tenga created_at posterior', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [{ id: 'dev_a' }, { id: 'cloud_email_m' }],
        } as any)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            {
              id: 'later_processed',
              device_id: 'cloud_email_m',
              amount: 17000,
              sender_name: 'Maria Alejandra Nandar',
              payment_reference: 'M24089321',
              captured_at: 1797121378563,
              received_at: 1797121379317,
              created_at: '2026-12-13T00:23:05.000000+00:00',
              status: 'PROCESSED',
              raw_title: 'Detalle de tu venta por Bre-B',
              raw_text: 'Venta exitosa por $ 17.000',
              wallet_package: 'com.nequi.inbound.email',
            },
          ],
        } as any);

      const dup = await repository.findRecentDuplicatePayment({
        merchantId: 'm',
        amount: 17000,
        capturedAt: 1797121377214,
        currentDeviceId: 'dev_a',
        currentNotificationId: 'earlier_curr',
        senderName: 'Maria Alejandra Nandar',
        currentCreatedAt: '2026-12-13T00:22:59.000000+00:00',
        currentReceivedAt: 1797121379000,
      });

      expect(dup?.id).toBe('later_processed');
      fetchSpy.mockRestore();
    });

    it('debe extraer correctamente el monto vía parseBankingNotification para candidatos RECEIVED con amount=null y descartar egresos', async () => {
      const baseTime = 1797121377214;
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [{ id: 'dev_8ee014_caja_1' }, { id: 'cloud_email_m' }],
        } as any)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            // Egreso que contiene $17.000 pero NO es ingreso -> debe ignorarse
            {
              id: 'egreso_received',
              device_id: 'dev_8ee014_caja_1',
              amount: null,
              sender_name: null,
              payment_reference: null,
              captured_at: baseTime - 500,
              received_at: baseTime - 400,
              created_at: '2026-12-13T00:22:58.000000+00:00',
              status: 'RECEIVED',
              raw_title: 'Envío de plata exitoso',
              raw_text: 'Enviaste $17.000 a Pedro Perez el 12/12/2026 a las 07:22 p.m.',
              wallet_package: 'com.nequi.MobileApp',
            },
            // SMS RECEIVED con fecha/hora en el texto -> debe extraer 17000 (no concatenar 121220260722)
            {
              id: 'sms_received_real',
              device_id: 'dev_8ee014_caja_1',
              amount: null,
              sender_name: null,
              payment_reference: null,
              captured_at: baseTime,
              received_at: baseTime + 100,
              created_at: '2026-12-13T00:22:59.100000+00:00',
              status: 'RECEIVED',
              raw_title: '890806',
              raw_text: 'Nequi: Tu negocio DIVANAS recibio $17.000 de MARIA ALEJANDRA NANDAR el 12/12/2026 a las 07:22 p.m. a través de Bre-B - Vende mas con Nequi Negocios.',
              wallet_package: 'com.nequi.MobileApp',
            },
          ],
        } as any);

      const dup = await repository.findRecentDuplicatePayment({
        merchantId: 'm',
        amount: 17000,
        capturedAt: baseTime + 500,
        currentDeviceId: 'cloud_email_m',
        currentNotificationId: 'email_curr',
        senderName: 'Maria Alejandra Nandar',
        currentCreatedAt: '2026-12-13T00:22:59.500000+00:00',
        currentReceivedAt: baseTime + 500,
      });

      expect(dup).not.toBeNull();
      expect(dup?.id).toBe('sms_received_real');
      fetchSpy.mockRestore();
    });

    it('detecta duplicado en caso real los 2 krnales ($25 08:50 p.m.) cuando SMS 890806 llega +1h50m tarde frente a Gmail M30013309', async () => {
      const paymentTime = Date.UTC(2026, 11, 16, 1, 50, 47); // 20:50:47 COT
      const delayedSmsCapturedAt = Date.UTC(2026, 11, 16, 3, 40, 58); // 22:40:58 COT (+1h50m)
      const gmailRow = {
        id: 'gmail_m30013309',
        device_id: 'cloud_email_78049b94-aa8f-48eb-bde3-0962bba5b599',
        amount: 25,
        sender_name: 'Yeison Murcia',
        payment_reference: 'M30013309',
        captured_at: paymentTime,
        received_at: paymentTime + 200,
        created_at: '2026-12-16T01:50:47.373608+00:00',
        status: 'PROCESSED',
        raw_title: 'Detalle de tu venta por Bre-B',
        raw_text:
          'Venta exitosa por $ 25 Monto:$ 25 Fecha:15/12/2026 20:50:45 Pagador:YEISON MURCIA Referencia:M30013309',
        wallet_package: 'com.nequi.inbound.email',
      };

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            { id: 'dev_78049b_caja_2' },
            { id: gmailRow.device_id },
          ],
        } as any)
        // Ventana 2b alrededor de delayedSmsCapturedAt -> vacía
        .mockResolvedValueOnce({ ok: true, json: async () => [] } as any)
        // Ventana 2c ampliada alrededor de 08:50 p.m. -> encuentra Gmail
        .mockResolvedValueOnce({ ok: true, json: async () => [gmailRow] } as any);

      const dup = await repository.findRecentDuplicatePayment({
        merchantId: '78049b94-aa8f-48eb-bde3-0962bba5b599',
        amount: 25,
        capturedAt: delayedSmsCapturedAt,
        currentDeviceId: 'dev_78049b_caja_2',
        currentNotificationId: 'sms_890806_delayed',
        senderName: 'Yeison Murcia',
        rawTitle: '890806',
        rawText:
          'Nequi: Tu negocio LOS 2 KRNALESLD recibio $25 de YEISON MURCIA el 15/12/2026 a las 08:50 p.m. a través de Bre-B - Vende mas con Nequi Negocios.',
        currentCreatedAt: '2026-12-16T03:40:59.407389+00:00',
        currentReceivedAt: delayedSmsCapturedAt + 700,
      });

      expect(dup).not.toBeNull();
      expect(dup?.id).toBe('gmail_m30013309');
      expect(dup?.paymentReference).toBe('M30013309');
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      fetchSpy.mockRestore();
    });

    it('detecta duplicado en caso real La Sinvergüencería ($21.000 Linda 10:42 p.m.) cuando SMS Caja 3 llega +33m tarde frente a Gmail M33215786', async () => {
      const gmailTime = Date.UTC(2026, 11, 16, 3, 43, 3); // 22:43:03 COT
      const delayedCaja3At = Date.UTC(2026, 11, 16, 4, 16, 14); // 23:16:14 COT (+33m)
      const gmailRow = {
        id: 'gmail_m33215786',
        device_id: 'cloud_email_7ba727b7-5f0a-402c-ad47-e020a259e0c3',
        amount: 21000,
        sender_name: 'Linda Talia Ortiz Catuche',
        payment_reference: 'M33215786',
        captured_at: gmailTime,
        received_at: gmailTime + 600,
        created_at: '2026-12-16T03:43:04.000000+00:00',
        status: 'PROCESSED',
        raw_title: 'Detalle de tu venta por Bre-B',
        raw_text:
          'Venta exitosa por $ 21.000 Monto:$ 21.000 Fecha:15/12/2026 22:42:58 Pagador:Linda talia Ortiz catuche Referencia:M33215786',
        wallet_package: 'com.nequi.inbound.email',
      };

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            { id: 'dev_7ba727_caja_1' },
            { id: 'dev_7ba727_caja_3' },
            { id: gmailRow.device_id },
          ],
        } as any)
        .mockResolvedValueOnce({ ok: true, json: async () => [] } as any)
        .mockResolvedValueOnce({ ok: true, json: async () => [gmailRow] } as any);

      const dup = await repository.findRecentDuplicatePayment({
        merchantId: '7ba727b7-5f0a-402c-ad47-e020a259e0c3',
        amount: 21000,
        capturedAt: delayedCaja3At,
        currentDeviceId: 'dev_7ba727_caja_3',
        currentNotificationId: '18069f9b-dde9-4f33-aecf-5988dfed37ab',
        senderName: 'Linda Talia Ortiz Catuche',
        rawTitle: '890806',
        rawText:
          'Notificacion Nequi: el negocio LA SINVERGUECERIA BURGUER recibio $21.000 de LINDA TALIA ORTIZ CATUCHE el 15/12/2026 a las 10:42 p.m. a través de Bre-B.',
        currentCreatedAt: '2026-12-16T04:16:15.712125+00:00',
        currentReceivedAt: delayedCaja3At + 900,
      });

      expect(dup?.id).toBe('gmail_m33215786');
      expect(dup?.paymentReference).toBe('M33215786');
      fetchSpy.mockRestore();
    });

    it('detecta duplicado entre dos cajas físicas sin Gmail cuando ambas reciben el mismo SMS con retrasos distintos (+8m y +33m)', async () => {
      const caja1At = Date.UTC(2026, 11, 16, 3, 50, 0); // +8m
      const caja3At = Date.UTC(2026, 11, 16, 4, 15, 0); // +33m
      const caja1Row = {
        id: 'caja1_sms_delayed',
        device_id: 'dev_7ba727_caja_1',
        amount: 21000,
        sender_name: 'Linda Talia Ortiz Catuche',
        payment_reference: 'BREB-CAJA1AAA',
        captured_at: caja1At,
        received_at: caja1At + 400,
        created_at: '2026-12-16T03:50:01.000000+00:00',
        status: 'PROCESSED',
        raw_title: '890806',
        raw_text:
          'Nequi: Tu negocio LA SINVERGUECERIA BURGUER recibio $21.000 de LINDA TALIA ORTIZ CATUCHE el 15/12/2026 a las 10:42 p.m. a través de Bre-B',
        wallet_package: 'com.nequi.MobileApp',
      };

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [{ id: 'dev_7ba727_caja_1' }, { id: 'dev_7ba727_caja_3' }],
        } as any)
        .mockResolvedValueOnce({ ok: true, json: async () => [] } as any)
        .mockResolvedValueOnce({ ok: true, json: async () => [caja1Row] } as any);

      const dup = await repository.findRecentDuplicatePayment({
        merchantId: '7ba727b7-5f0a-402c-ad47-e020a259e0c3',
        amount: 21000,
        capturedAt: caja3At,
        currentDeviceId: 'dev_7ba727_caja_3',
        currentNotificationId: 'caja3_sms_delayed',
        senderName: 'Linda Talia Ortiz Catuche',
        rawTitle: '890806',
        rawText:
          'Notificacion Nequi: el negocio LA SINVERGUECERIA BURGUER recibio $21.000 de LINDA TALIA ORTIZ CATUCHE el 15/12/2026 a las 10:42 p.m. a través de Bre-B.',
        currentCreatedAt: '2026-12-16T04:15:01.000000+00:00',
        currentReceivedAt: caja3At + 400,
      });

      expect(dup?.id).toBe('caja1_sms_delayed');
      fetchSpy.mockRestore();
    });

    it('NO marca falso positivo si el mismo cliente repite el mismo monto a una hora distinta (08:00 p.m. vs 09:30 p.m.)', async () => {
      const firstPaymentAt = Date.UTC(2026, 11, 16, 1, 0, 5); // 20:00:05 COT
      const secondSmsCapturedAt = Date.UTC(2026, 11, 16, 2, 45, 0); // 21:45:00 COT (+15m de 21:30)
      const firstRow = {
        id: 'first_payment_2000',
        device_id: 'cloud_email_m',
        amount: 36000,
        sender_name: 'Carlos Andres Murillo',
        payment_reference: 'M11111111',
        captured_at: firstPaymentAt,
        received_at: firstPaymentAt + 200,
        created_at: '2026-12-16T01:00:06.000000+00:00',
        status: 'PROCESSED',
        raw_title: 'Detalle de tu venta por Bre-B',
        raw_text: 'Venta exitosa por $ 36.000 Fecha:15/12/2026 20:00:02 Pagador:CARLOS ANDRES MURILLO',
        wallet_package: 'com.nequi.inbound.email',
      };

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [{ id: 'dev_caja_1' }, { id: 'cloud_email_m' }],
        } as any)
        .mockResolvedValueOnce({ ok: true, json: async () => [] } as any)
        .mockResolvedValueOnce({ ok: true, json: async () => [firstRow] } as any);

      const dup = await repository.findRecentDuplicatePayment({
        merchantId: 'm',
        amount: 36000,
        capturedAt: secondSmsCapturedAt,
        currentDeviceId: 'dev_caja_1',
        currentNotificationId: 'second_payment_2130',
        senderName: 'Carlos Andres Murillo',
        rawTitle: '890806',
        rawText:
          'Nequi: Tu negocio TEST recibio $36.000 de CARLOS ANDRES MURILLO el 15/12/2026 a las 09:30 p.m. a través de Bre-B',
        currentCreatedAt: '2026-12-16T02:45:01.000000+00:00',
        currentReceivedAt: secondSmsCapturedAt + 200,
      });

      expect(dup).toBeNull();
      fetchSpy.mockRestore();
    });

    it('NO dispara query adicional 2c cuando el SMS llega dentro de los 2 minutos de la hora declarada', async () => {
      const smsCapturedAt = Date.UTC(2026, 11, 16, 3, 42, 30); // +30s respecto a 22:42:00
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [{ id: 'dev_caja_1' }],
        } as any)
        .mockResolvedValueOnce({ ok: true, json: async () => [] } as any);

      const dup = await repository.findRecentDuplicatePayment({
        merchantId: 'm',
        amount: 21000,
        capturedAt: smsCapturedAt,
        currentDeviceId: 'dev_caja_1',
        currentNotificationId: 'sms_on_time',
        senderName: 'Linda Talia Ortiz Catuche',
        rawTitle: '890806',
        rawText:
          'Notificacion Nequi: el negocio TEST recibio $21.000 de LINDA TALIA ORTIZ CATUCHE el 15/12/2026 a las 10:42 p.m. a través de Bre-B.',
      });

      expect(dup).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      fetchSpy.mockRestore();
    });
  });
});

