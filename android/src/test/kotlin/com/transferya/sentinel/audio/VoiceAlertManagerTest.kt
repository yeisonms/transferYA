package com.transferya.sentinel.audio

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class VoiceAlertManagerTest {

    @Test
    fun `debe parsear y enunciar correctamente notificacion estandar de Nequi`() {
        val alert = PaymentNotificationParser.parseNotificationText(
            packageName = "com.nequi.MobileApp",
            rawTitle = "Te enviaron plata",
            rawText = "Carlos Perez te envio $50.000. ¡Que buena plata!"
        )

        assertEquals("Nequi", alert.wallet)
        assertEquals("50.000", alert.amountClean)
        assertNotNull(alert.payer)

        val phrase = PaymentNotificationParser.buildSpeechPhrase(alert)
        assertTrue(phrase.contains("50.000 pesos"), "La frase debe contener el monto")
        assertTrue(phrase.contains("Nequi"), "La frase debe nombrar a Nequi")
    }

    @Test
    fun `debe parsear y enunciar correctamente notificacion de DaviPlata`() {
        val alert = PaymentNotificationParser.parseNotificationText(
            packageName = "com.davivienda.daviplata",
            rawTitle = "DaviPlata",
            rawText = "Ha recibido una transferencia por $35.000 de Maria Gomez."
        )

        assertEquals("DaviPlata", alert.wallet)
        assertEquals("35.000", alert.amountClean)

        val phrase = PaymentNotificationParser.buildSpeechPhrase(alert)
        assertTrue(phrase.contains("35.000 pesos"))
        assertTrue(phrase.contains("DaviPlata"))
    }

    @Test
    fun `debe parsear y enunciar correctamente notificacion de Bancolombia`() {
        val alert = PaymentNotificationParser.parseNotificationText(
            packageName = "com.bancolombia.personas",
            rawTitle = "Bancolombia",
            rawText = "Bancolombia le informa recepcion de pago por $120.000"
        )

        assertEquals("Bancolombia", alert.wallet)
        assertEquals("120.000", alert.amountClean)

        val phrase = PaymentNotificationParser.buildSpeechPhrase(alert)
        assertEquals("¡Pago confirmado! Recibiste 120.000 pesos por Bancolombia.", phrase)
    }

    @Test
    fun `debe manejar notificaciones sin monto con frase generica segura`() {
        val alert = PaymentNotificationParser.parseNotificationText(
            packageName = "com.nequi.MobileApp",
            rawTitle = "Nequi Negocios",
            rawText = "Recibiste un nuevo pago exitoso."
        )

        assertEquals("Nequi", alert.wallet)
        assertNull(alert.amountClean)

        val phrase = PaymentNotificationParser.buildSpeechPhrase(alert)
        assertEquals("¡Pago confirmado por Nequi recibido con éxito!", phrase)
    }

    @Test
    fun `debe parsear montos de Nequi sin simbolo peso como te envio 150`() {
        val alert = PaymentNotificationParser.parseNotificationText(
            packageName = "com.nequi.MobileApp",
            rawTitle = "Envío",
            rawText = "KAROLL SIERRA te envió 150, ¡lo mejor!"
        )

        assertEquals("Nequi", alert.wallet)
        assertEquals("150", alert.amountClean)
        assertEquals("KAROLL SIERRA", alert.payer)

        val phrase = PaymentNotificationParser.buildSpeechPhrase(alert)
        assertEquals("¡Pago confirmado! Recibiste 150 pesos de KAROLL SIERRA por Nequi.", phrase)
    }

    @Test
    fun `debe parsear montos pequenos de un solo digito con simbolo peso`() {
        val alert = PaymentNotificationParser.parseNotificationText(
            packageName = "com.nequi.MobileApp",
            rawTitle = "Te enviaron plata por Bre-B",
            rawText = "Te enviaron $3. Entra a tu app y revisa tu saldo."
        )

        assertEquals("Nequi", alert.wallet)
        assertEquals("3", alert.amountClean)
        val phrase = PaymentNotificationParser.buildSpeechPhrase(alert)
        assertEquals("¡Pago confirmado! Recibiste 3 pesos por Nequi.", phrase)
    }

    @Test
    fun `debe descartar publicidad Black Friday de DaviPlata y no cantarla como pago`() {
        assertFalse(
            PaymentNotificationParser.isIncomingPayment(
                rawTitle = "Cuidado personal en Bellapiel con..",
                rawText = "¡En Black Friday activa tu Tarjeta Débito DaviPlata hoy! Llegan tus favoritos en cuidado personal"
            )
        )
    }

    @Test
    fun `debe descartar promociones, pagos salientes, retiros y claves dinamicas`() {
        assertFalse(
            PaymentNotificationParser.isIncomingPayment(
                rawTitle = "Nequi",
                rawText = "¡Pide tu tarjeta de crédito Nequi sin cuota de manejo hoy!"
            )
        )
        assertFalse(
            PaymentNotificationParser.isIncomingPayment(
                rawTitle = "Nequi",
                rawText = "Enviaste $50.000 a Carlos Perez"
            )
        )
        assertFalse(
            PaymentNotificationParser.isIncomingPayment(
                rawTitle = "Bancolombia",
                rawText = "Retiro exitoso por $200.000 en cajero Bancolombia"
            )
        )
        assertFalse(
            PaymentNotificationParser.isIncomingPayment(
                rawTitle = "DaviPlata",
                rawText = "Tu clave dinámica es 482910. No la compartas."
            )
        )
        assertFalse(
            PaymentNotificationParser.isIncomingPayment(
                rawTitle = "Tu comprobante de pago Claro Móvil",
                rawText = "Pagaste con Nequi tu factura por \$192.395."
            )
        )
    }

    @Test
    fun `debe aceptar pagos entrantes reales y enunciar alerta preventiva en DaviPlata Bre-B sin monto`() {
        assertTrue(
            PaymentNotificationParser.isIncomingPayment(
                rawTitle = "Te enviaron plata por Bre-B",
                rawText = "Te enviaron $100.000. Entra a tu app y revisa tu saldo."
            )
        )
        assertTrue(
            PaymentNotificationParser.isIncomingPayment(
                rawTitle = "DaviPlata",
                rawText = "Recibiste una transferencia por Bre-B. Entra a la app para ver el detalle."
            )
        )

        val brebAlert = PaymentNotificationParser.parseNotificationText(
            packageName = "com.davivienda.daviplataapp",
            rawTitle = "DaviPlata",
            rawText = "Recibiste una transferencia por Bre-B. Entra a la app para ver el detalle."
        )
        assertTrue(brebAlert.isBreBHiddenAmount)
        val phrase = PaymentNotificationParser.buildSpeechPhrase(brebAlert)
        assertTrue(phrase.contains("Bre-B") && phrase.contains("Verifica el valor"))
    }

    @Test
    fun `debe limpiar centavos americanos y soportar nombres largos en SMS QR Bancolombia 85540`() {
        val sms1 = "Bancolombia: MUZO A MIL, recibiste un pago de LUIS QUIROGA por \$5,800.00 en tu cuenta *4016 conectado a la llave 0091585782 el 02/12/2026 a las 18:13. Con codigo QR es facil y de una. Dudas al 018000912345."
        val alert1 = PaymentNotificationParser.parseNotificationText(
            packageName = "com.bancolombia.personas",
            rawTitle = "85540",
            rawText = sms1
        )
        assertEquals("Bancolombia", alert1.wallet)
        assertEquals("5.800", alert1.amountClean)
        assertEquals("LUIS QUIROGA", alert1.payer)
        assertEquals(
            "¡Pago confirmado! Recibiste 5.800 pesos de LUIS QUIROGA por Bancolombia.",
            PaymentNotificationParser.buildSpeechPhrase(alert1)
        )

        val sms2 = "Bancolombia: MUZO A MIL, recibiste un pago de YEISON STIVEN MURCIA CALVO por \$11.00 en tu cuenta *4016 conectado a la llave 0091585782 el 02/12/2026 a las 18:46."
        val alert2 = PaymentNotificationParser.parseNotificationText(
            packageName = "com.bancolombia.personas",
            rawTitle = "85540",
            rawText = sms2
        )
        assertEquals("Bancolombia", alert2.wallet)
        assertEquals("11", alert2.amountClean)
        assertEquals("YEISON STIVEN MURCIA CALVO", alert2.payer)
        assertEquals(
            "¡Pago confirmado! Recibiste 11 pesos de YEISON STIVEN MURCIA CALVO por Bancolombia.",
            PaymentNotificationParser.buildSpeechPhrase(alert2)
        )
    }

    @Test
    fun `canonicalDeduplicationKey unifica monto local y monto cloud del mismo pagador sin silenciar clientes distintos`() {
        val localKey = PaymentNotificationParser.canonicalDeduplicationKey(
            wallet = "Bancolombia",
            amountOrClean = "50.000",
            payer = "Brayan Miranda Ardila"
        )
        val cloudKey = PaymentNotificationParser.canonicalDeduplicationKey(
            wallet = "BANCOLOMBIA",
            amountOrClean = "50000",
            payer = "BRAYAN MIRANDA"
        )
        assertEquals("BANCOLOMBIA:50000:brayan", localKey)
        assertEquals(localKey, cloudKey)

        // Dos clientes distintos pagando el mismo monto de $5.000 en fila generan claves distintas
        val otherCustomerKey = PaymentNotificationParser.canonicalDeduplicationKey(
            wallet = "BANCOLOMBIA",
            amountOrClean = "5000",
            payer = "Maria Gomez"
        )
        val firstCustomerKey = PaymentNotificationParser.canonicalDeduplicationKey(
            wallet = "BANCOLOMBIA",
            amountOrClean = "5.000",
            payer = "Carlos Perez"
        )
        assertNotEquals(firstCustomerKey, otherCustomerKey)
    }

    @Test
    fun `CrossChannelAlertDeduplicator suprime ecos locales-cloud con o sin nombre en 25s pero permite clientes distintos seguidos`() {
        val dedup = CrossChannelAlertDeduplicator()
        val t0 = 1_700_000_000_000L

        // 1. Notificación local llega sin remitente ("Recibiste $50.000") -> suena
        assertFalse(dedup.shouldSuppressAndRecord(null, "Nequi", "50.000", null, t0))
        // 2. 18s después llega eco de Respaldo Gmail con remitente ("Carlos Perez") -> se suprime (no suena doble)
        assertTrue(dedup.shouldSuppressAndRecord("notif_gmail_1", "NEQUI", "50000", "Carlos Perez", t0 + 18_000L))

        // 3. Dos clientes distintos en fila ("Carlos" y "Maria") pagan $5.000 con 3s de diferencia -> AMBOS suenan
        assertFalse(dedup.shouldSuppressAndRecord("notif_1", "BANCOLOMBIA", "5.000", "Carlos Perez", t0 + 30_000L))
        assertFalse(dedup.shouldSuppressAndRecord("notif_2", "BANCOLOMBIA", "5000", "Maria Gomez", t0 + 33_000L))

        // 4. Mismo notificationId repetido nunca vuelve a sonar aunque pase tiempo
        assertTrue(dedup.shouldSuppressAndRecord("notif_2", "BANCOLOMBIA", "5000", "Maria Gomez", t0 + 90_000L))
    }

    @Test
    fun `debe aceptar y enunciar SMS de Banco Davivienda 85104 y bloquear egresos`() {
        val smsIngreso = "Banco Davivienda le informa pago de DANIEL FERNANDO LOPEZ SAR por 9500 con comision de 0, a PAN PAN Y PAN en T000. 2026-12-04 14:03:37."
        assertTrue(PaymentNotificationParser.isIncomingPayment("85104", smsIngreso))

        assertFalse(
            PaymentNotificationParser.isIncomingPayment(
                "85104",
                "Banco Davivienda le informa compra por 45000 en SUPERMERCADO. 2026-12-04 14:03:37."
            )
        )
        assertFalse(
            PaymentNotificationParser.isIncomingPayment(
                "85104",
                "Banco Davivienda le informa retiro por 100000 en cajero. 2026-12-04 14:03:37."
            )
        )
        assertFalse(
            PaymentNotificationParser.isIncomingPayment(
                "85104",
                "Banco Davivienda le informa pago de factura por 80000 en CODENSA. 2026-12-04 14:03:37."
            )
        )

        val alert = PaymentNotificationParser.parseNotificationText(
            packageName = "com.davivienda.bancamovil",
            rawTitle = "85104",
            rawText = smsIngreso
        )
        assertEquals("Davivienda", alert.wallet)
        assertEquals("9500", alert.amountClean)
        assertEquals("DANIEL FERNANDO LOPEZ SAR", alert.payer)

        val phrase = PaymentNotificationParser.buildSpeechPhrase(alert)
        assertEquals(
            "¡Pago confirmado! Recibiste 9500 pesos de DANIEL FERNANDO LOPEZ SAR por Davivienda.",
            phrase
        )

        // Deduplicación cruzada: voz local ("Davivienda") y FCM Soundbox ("DAVIPLATA") comparten clave
        val localKey = PaymentNotificationParser.canonicalDeduplicationKey(
            wallet = "Davivienda",
            amountOrClean = "9500",
            payer = "DANIEL FERNANDO LOPEZ SAR"
        )
        val cloudKey = PaymentNotificationParser.canonicalDeduplicationKey(
            wallet = "DAVIPLATA",
            amountOrClean = "9500",
            payer = "Daniel Fernando Lopez Sar"
        )
        assertEquals(localKey, cloudKey)
    }

    @Test
    fun `debe priorizar packageName de Nequi aunque el texto mencione banco Davivienda`() {
        val alert = PaymentNotificationParser.parseNotificationText(
            packageName = "com.nequi.MobileApp",
            rawTitle = "Nequi",
            rawText = "Recibiste $50.000 de Juan desde el banco Davivienda"
        )
        assertEquals("Nequi", alert.wallet)
    }
}
