package com.transferya.sentinel.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.transferya.sentinel.audio.PaymentNotificationParser
import com.transferya.sentinel.audio.VoiceAlertManager
import com.transferya.sentinel.onboarding.SharedPreferencesCredentialsStorage
import com.transferya.sentinel.ui.MainActivity
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Inicializador defensivo de FCM:
 * Si `google-services.json` aún no está configurado en el build, no falla ni lanza excepción.
 * En cuanto Firebase está activo, solicita el token y dispara un heartbeat firmado para registrarlo.
 */
object FcmTokenInitializer {
    private const val TAG = "FcmSoundbox"

    fun refreshIfConfigured(context: Context) {
        try {
            val appCtx = context.applicationContext
            if (FirebaseApp.getApps(appCtx).isEmpty()) {
                return
            }
            FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
                if (!task.isSuccessful) {
                    Log.w(TAG, "No se pudo obtener token FCM aún: ${task.exception?.message}")
                    return@addOnCompleteListener
                }
                val token = task.result?.trim().orEmpty()
                if (token.length >= 20) {
                    val storage = SharedPreferencesCredentialsStorage(appCtx)
                    val previous = storage.getFcmToken()
                    storage.saveFcmToken(token)
                    if (previous != token) {
                        Log.i(TAG, "Token FCM Soundbox actualizado; sincronizando con backend...")
                        SentinelForegroundService.triggerImmediateHeartbeat(appCtx)
                    }
                }
            }
        } catch (e: Throwable) {
            Log.d(TAG, "FCM aún no inicializado en este entorno: ${e.message}")
        }
    }
}

/**
 * Servicio Receptor FCM de Alta Prioridad ("Soundbox en la Nube").
 * Despierta el dispositivo incluso bloqueado en Android 15 / Samsung One UI 7 cuando un pago
 * entra por Respaldo Gmail o Atajos iOS, anunciándolo en voz alta sin duplicar alertas locales.
 */
class SentinelFirebaseMessagingService : FirebaseMessagingService() {

    companion object {
        private const val TAG = "SentinelFcmService"
        // Canal visual silencioso (sin sonido del SO) para que suene únicamente el timbre + voz de VoiceAlertManager
        private const val PAYMENT_ALERT_CHANNEL_ID = "transferya_cloud_payments_silent_v2"
    }

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        val clean = token.trim()
        if (clean.length >= 20) {
            Log.i(TAG, "Nuevo token FCM recibido; guardando y disparando heartbeat")
            SharedPreferencesCredentialsStorage(applicationContext).saveFcmToken(clean)
            SentinelForegroundService.triggerImmediateHeartbeat(applicationContext)
        }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        val data = message.data
        if (data.isEmpty()) return

        val type = data["type"] ?: ""
        if (type != "PAYMENT_VERIFIED" && type != "TEST_SOUND_ALERT") return

        val notificationId = data["notificationId"]
        val wallet = data["wallet"] ?: "Transferencia"
        val amountCop = data["amount"]?.toLongOrNull() ?: 0L
        val senderName = data["senderName"]
        val timestampMs = data["timestamp"]?.toLongOrNull() ?: System.currentTimeMillis()
        val title = data["title"] ?: "⚡ ¡Pago Verificado! · TransferYA"
        val body = data["body"] ?: buildFallbackBody(wallet, amountCop, senderName)

        // Android 15 / One UI 7 congela el proceso apenas retorna onMessageReceived:
        // mantenemos vivo este hilo trabajador (máx. 8s) hasta que termine el timbre + voz.
        val speechDone = CountDownLatch(1)
        val announced = VoiceAlertManager.handleCloudPaymentAlert(
            context = applicationContext,
            notificationId = notificationId,
            walletRaw = wallet,
            amountCop = amountCop,
            senderName = senderName,
            timestampMs = timestampMs,
            onFinished = { speechDone.countDown() }
        )

        if (announced) {
            showVisualPaymentNotification(title, body, notificationId)
            try {
                speechDone.await(8, TimeUnit.SECONDS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
    }

    private fun buildFallbackBody(wallet: String, amountCop: Long, senderName: String?): String {
        val walletName = PaymentNotificationParser.normalizeWalletDisplay(wallet)
        val formatted = PaymentNotificationParser.formatCopForSpeech(amountCop)
        val fromPart = if (!senderName.isNullOrBlank()) " de $senderName" else ""
        return "$walletName · Recibiste \$ $formatted COP$fromPart."
    }

    private fun showVisualPaymentNotification(title: String, body: String, notificationId: String?) {
        try {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val channel = NotificationChannel(
                    PAYMENT_ALERT_CHANNEL_ID,
                    "Pagos Verificados TransferYA",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Confirmaciones visuales de pagos en la nube (el audio lo emite la voz de TransferYA)"
                    setSound(null, null)
                    enableVibration(true)
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                }
                manager.createNotificationChannel(channel)
            }

            val launchIntent = Intent(this, MainActivity::class.java)
            val pendingFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
            val pendingIntent = PendingIntent.getActivity(this, 102, launchIntent, pendingFlags)

            val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(this, PAYMENT_ALERT_CHANNEL_ID)
            } else {
                @Suppress("DEPRECATION")
                Notification.Builder(this)
            }

            val notification = builder
                .setContentTitle(title)
                .setContentText(body)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentIntent(pendingIntent)
                .setAutoCancel(true)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .build()

            val notifIdInt = (notificationId?.hashCode() ?: System.currentTimeMillis().toInt()) and 0x7FFFFFFF
            manager.notify(notifIdInt.coerceAtLeast(2000), notification)
        } catch (e: Exception) {
            Log.w(TAG, "Advertencia mostrando notificación visual FCM: ${e.message}")
        }
    }
}
