package com.transferya.sentinel.audio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.RingtoneManager
import android.media.ToneGenerator
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import com.transferya.sentinel.onboarding.SharedPreferencesCredentialsStorage
import java.util.Locale

/**
 * Datos estructurados extraídos de la notificación bancaria para síntesis de voz y display.
 */
data class PaymentAlert(
    val wallet: String,
    val amountClean: String?,
    val payer: String?,
    val isBreBHiddenAmount: Boolean = false
)

/**
 * Parser puro de notificaciones bancarias colombianas (Nequi, DaviPlata, Bancolombia).
 * Desacoplado del framework de Android para permitir ejecución de pruebas unitarias puras en JVM.
 */
object PaymentNotificationParser {

    // 1. Monto con símbolo $: $50.000, $ 50.000, $50000, $150.000,00, $3
    private val currencyAmountRegex = Regex("""\$\s*([\d\.\,]{1,12})""")

    // 2. Respaldo sin símbolo $ tras verbos bancarios colombianos:
    //    "KAROLL SIERRA te envió 150, ¡lo mejor!", "Recibiste 1.500 de Juan"
    private val contextualAmountRegex = Regex(
        """(?:te\s+envi[oó]|te\s+transfiri[oó]|recibiste|pago\s+por|transferencia\s+(?:de|por)|valor(?:\s+de)?|por)\s+(?:COP\s*)?([\d][\d\.\,]{0,11})(?=\s|$|[,\.!¡])""",
        RegexOption.IGNORE_CASE
    )

    // Barrera 1 (Negativa): descarta publicidad, promociones, pagos salientes, retiros y avisos de seguridad
    private val nonPaymentPatterns = listOf(
        Regex(
            """\b(black\s+friday|activa\s+tu\s+tarjeta|pide\s+tu\s+tarjeta|tarjeta\s+d[eé]bito|tarjeta\s+de\s+cr[eé]dito|disfruta\s+de\s+descuentos|descuentos?|promoci[oó]n|ofertas?|cashback|cup[oó]n|sorteo|concurso|cr[eé]dito\s+salvavidas|conoce\s+el\s+nuevo\s+cr[eé]dito|desbloqueaste|bolsillos\s+interesantes|haz\s+crecer\s+tu\s+plata|aplican\s+tyc|t[eé]rminos\s+y\s+condiciones|tus\s+favoritos|financia\s+tu\s+compra|invita\s+a\s+tus\s+amigos)\b""",
            RegexOption.IGNORE_CASE
        ),
        Regex(
            """\b(retiro\s+exitoso|sacaste\s+\$|retiro\s+en\s+cajero|en\s+cajero\s+bancolombia|retiro\s+por\s+\$)\b""",
            RegexOption.IGNORE_CASE
        ),
        Regex(
            """\b(pagaste|enviaste|compraste|transferiste|retiraste|sacaste|le\s+informa\s+(?:compra|retiro|pago\s+de\s+factura|transferencia\s+realizada)|listo\s+tu\s+pago\s+en|tu\s+comprobante\s+de\s+pago|referente\s+de\s+pago|pago\s+de\s+factura|realizaste\s+un\s+pago|pago\s+pse|compra\s+por\s+\$|env[ií]o\s+de\s+plata(?:\s+exitoso|\s+por)|el\s+env[ií]o\s+de\s+plata\s+por|detalle\s+del\s+env[ií]o)\b""",
            RegexOption.IGNORE_CASE
        ),
        Regex(
            """\b(clave\s+din[aá]mica|c[oó]digo\s+de\s+verificaci[oó]n|nuevo\s+inicio\s+de\s+sesi[oó]n|detectamos\s+un\s+nuevo|informaci[oó]n\s+de\s+tus\s+llaves)\b""",
            RegexOption.IGNORE_CASE
        )
    )

    // Barrera 2 (Positiva obligatoria): evidencia explícita de dinero ENTRANTE
    private val incomingPaymentRegex = Regex(
        """\b(recibiste|recibi[oó]|ha\s+recibido|te\s+envi[oó]|te\s+enviaron|te\s+acaban\s+de\s+enviar|te\s+transfiri[oó]|te\s+transfirieron|le\s+transfirieron|te\s+pasaron|plata\s+recibida|te\s+lleg[oó]\s+plata|recepci[oó]n\s+de\s+pago|recepcion\s+de\s+pago|pago\s+recibido|transferencia\s+recibida|abono\s+por|ingreso\s+de\s+dinero|lleg[oó]\s+un\s+pago|(?:banco\s+)?davivienda\s+le\s+informa\s+pago\s+de)\b""",
        RegexOption.IGNORE_CASE
    )

    /**
     * Valida de forma estricta si una notificación bancaria corresponde a un PAGO ENTRANTE real
     * antes de emitir timbre o síntesis de voz. Evita cantar publicidad (ej. Black Friday DaviPlata),
     * compras salientes, retiros o códigos de seguridad.
     */
    fun isIncomingPayment(rawTitle: String, rawText: String): Boolean {
        val combined = "${rawTitle.trim()} ${rawText.trim()}".trim()
        if (combined.isBlank()) return false

        if (nonPaymentPatterns.any { it.containsMatchIn(combined) }) {
            return false
        }

        return incomingPaymentRegex.containsMatchIn(combined)
    }

    fun parseNotificationText(packageName: String, rawTitle: String, rawText: String): PaymentAlert {
        val title = rawTitle.trim()
        val text = rawText.trim()
        val combined = "$title $text"
        val lower = combined.lowercase()

        val wallet = when {
            packageName.contains("daviplata", ignoreCase = true) -> "DaviPlata"
            packageName.contains("davivienda", ignoreCase = true) -> "Davivienda"
            packageName.contains("bancolombia", ignoreCase = true) -> "Bancolombia"
            packageName.contains("nequi", ignoreCase = true) -> "Nequi"
            lower.contains("daviplata") -> "DaviPlata"
            lower.contains("davivienda") -> "Davivienda"
            lower.contains("bancolombia") || lower.contains("a la mano") -> "Bancolombia"
            lower.contains("nequi") -> "Nequi"
            else -> "Transferencia"
        }

        val amountMatch = currencyAmountRegex.find(combined) ?: contextualAmountRegex.find(combined)
        val rawAmount = amountMatch?.groups?.get(1)?.value?.trim()
        val cleanAmount = rawAmount
            ?.trimEnd('.', ',')
            ?.replace(Regex("""[.,]00$"""), "")
            ?.replace(Regex("""(?<=\d),(?=\d{3}\b)"""), ".")

        // Regex para detectar remitente (soporta nombres completos de hasta 4+ palabras, ej. 60 caracteres)
        // 1. Detectar remitente antes de "te envió / te transfirió": "Carlos Pérez te envió $50.000"
        val prefixPayerRegex = Regex("""^([A-Za-zÁ-ÿ\s]{3,60}?)\s+te\s+(?:envi[oó]|transfiri[oó])""", RegexOption.IGNORE_CASE)
        val prefixMatch = prefixPayerRegex.find(text)

        // 2. Detectar remitente después de "de / desde": "Recibiste $50.000 de Carlos Pérez" o "recibiste un pago de YEISON STIVEN MURCIA CALVO por $11.00"
        val suffixPayerRegex = Regex("""(?:de|desde)\s+([A-Za-zÁ-ÿ\s]{3,60}?)(?:\.|\s+a\s+través|\s+a\s+traves|\s+por\b|\s+el\s+\d|\s+en\s+tu\s+cuenta|$)""", RegexOption.IGNORE_CASE)
        val suffixMatch = suffixPayerRegex.find(text)

        val rawPayer = (prefixMatch?.groups?.get(1)?.value ?: suffixMatch?.groups?.get(1)?.value)?.trim()

        val excludedWords = setOf(
            "pago", "transferencia", "plata", "fondos", "nequi", "daviplata",
            "bancolombia", "su", "tu", "un", "una", "cuenta", "origen", "bre-b", "breb"
        )

        val cleanPayer = if (rawPayer != null && !excludedWords.contains(rawPayer.lowercase())) {
            rawPayer
        } else null

        val isBreBHidden = cleanAmount.isNullOrBlank() && (lower.contains("bre-b") || lower.contains("breb"))
        return PaymentAlert(wallet, cleanAmount, cleanPayer, isBreBHidden)
    }

    fun buildSpeechPhrase(alert: PaymentAlert): String {
        return if (!alert.amountClean.isNullOrBlank()) {
            if (!alert.payer.isNullOrBlank()) {
                "¡Pago confirmado! Recibiste ${alert.amountClean} pesos de ${alert.payer} por ${alert.wallet}."
            } else {
                "¡Pago confirmado! Recibiste ${alert.amountClean} pesos por ${alert.wallet}."
            }
        } else if (alert.isBreBHiddenAmount) {
            "¡Atención! Recibiste una transferencia por Bre-B en ${alert.wallet}. Verifica el valor en tu aplicación."
        } else {
            "¡Pago confirmado por ${alert.wallet} recibido con éxito!"
        }
    }

    /**
     * Genera clave canónica para deduplicación cruzada (Notificación Local vs FCM Soundbox en la nube):
     * - Normaliza billetera ("Nequi"/"NEQUI" -> "NEQUI")
     * - Extrae solo dígitos del monto ("50.000" y "50000" -> "50000")
     * - Incluye el primer nombre normalizado del pagador para no silenciar dos clientes distintos
     *   que paguen el mismo monto seguido (ej. dos ventas de $5.000 en fila en "Muzo a mil").
     */
    fun canonicalDeduplicationKey(wallet: String, amountOrClean: String?, payer: String?): String {
        val normWallet = when {
            wallet.contains("bancolombia", ignoreCase = true) -> "BANCOLOMBIA"
            wallet.contains("daviplata", ignoreCase = true) || wallet.contains("davivienda", ignoreCase = true) -> "DAVIPLATA"
            wallet.contains("nequi", ignoreCase = true) -> "NEQUI"
            else -> wallet.trim().uppercase()
        }
        val normDigits = amountOrClean?.replace(Regex("""[^\d]"""), "").orEmpty().ifBlank { "gen" }
        val firstPayerWord = payer
            ?.trim()
            ?.split(Regex("""\s+"""))
            ?.firstOrNull()
            ?.lowercase()
            ?.replace(Regex("""[^a-záéíóúñ0-9]"""), "")
            .orEmpty()

        return if (firstPayerWord.length >= 2) {
            "$normWallet:$normDigits:$firstPayerWord"
        } else {
            "$normWallet:$normDigits"
        }
    }

    fun formatCopForSpeech(amountCop: Long): String {
        if (amountCop <= 0L) return ""
        return amountCop.toString().replace(Regex("""\B(?=(\d{3})+(?!\d))"""), ".")
    }

    fun normalizeWalletDisplay(walletRaw: String): String {
        return when {
            walletRaw.contains("bancolombia", ignoreCase = true) -> "Bancolombia"
            walletRaw.contains("daviplata", ignoreCase = true) -> "DaviPlata"
            walletRaw.contains("davivienda", ignoreCase = true) -> "Davivienda"
            walletRaw.contains("nequi", ignoreCase = true) -> "Nequi"
            else -> "Transferencia"
        }
    }
}

/**
 * Deduplicador cruzado en memoria (Listener Local vs FCM Soundbox en la nube / Respaldo Gmail):
 * - Suprime repeticiones del mismo pago en ventana de 25s incluso cuando un canal trae remitente
 *   y el otro no (ej. push local sin nombre + correo Gmail con nombre 15s después).
 * - Preserva intactos dos pagos consecutivos del mismo monto cuando corresponden a pagadores
 *   distintos identificados (ej. Carlos y María pagando $5.000 con 3 segundos de diferencia).
 */
class CrossChannelAlertDeduplicator(
    private val crossChannelWindowMs: Long = 25_000L,
    private val anonymousBurstWindowMs: Long = 12_000L
) {
    private val exactPayerAlerts = mutableMapOf<String, Long>()
    private val anonymousAlerts = mutableMapOf<String, Long>()
    private val knownPayerByBase = mutableMapOf<String, Long>()
    private val announcedIds = LinkedHashSet<String>()

    @Synchronized
    fun shouldSuppressAndRecord(
        notificationId: String?,
        wallet: String,
        amountOrClean: String?,
        payer: String?,
        nowMs: Long
    ): Boolean {
        val cleanId = notificationId?.trim().orEmpty()
        if (cleanId.isNotEmpty() && announcedIds.contains(cleanId)) {
            return true
        }

        val fullKey = PaymentNotificationParser.canonicalDeduplicationKey(wallet, amountOrClean, payer)
        val baseKey = PaymentNotificationParser.canonicalDeduplicationKey(wallet, amountOrClean, null)
        val hasKnownPayer = fullKey != baseKey

        val isDuplicate = if (hasKnownPayer) {
            val lastExact = exactPayerAlerts[fullKey] ?: -1_000_000L
            val lastAnon = anonymousAlerts[baseKey] ?: -1_000_000L
            (nowMs - lastExact) < crossChannelWindowMs || (nowMs - lastAnon) < crossChannelWindowMs
        } else {
            val lastAnon = anonymousAlerts[baseKey] ?: -1_000_000L
            val lastKnown = knownPayerByBase[baseKey] ?: -1_000_000L
            (nowMs - lastAnon) < anonymousBurstWindowMs || (nowMs - lastKnown) < crossChannelWindowMs
        }

        if (isDuplicate) {
            return true
        }

        if (hasKnownPayer) {
            exactPayerAlerts[fullKey] = nowMs
            knownPayerByBase[baseKey] = nowMs
        } else {
            anonymousAlerts[baseKey] = nowMs
        }

        if (cleanId.isNotEmpty()) {
            if (announcedIds.size >= 200) {
                val oldest = announcedIds.firstOrNull()
                if (oldest != null) announcedIds.remove(oldest)
            }
            announcedIds.add(cleanId)
        }
        return false
    }
}

/**
 * Gestor de Alertas Sonoras y Síntesis de Voz en Segundo Plano (Ticket Fase 1 - Soundbox Nativo).
 * Blindado contra suspensión de CPU (PARTIAL_WAKE_LOCK dedicado), desconexión silenciosa
 * del Binder de Google TTS en pantalla bloqueada y colisiones de canal de audio (AudioFocus + USAGE_MEDIA).
 */
object VoiceAlertManager : TextToSpeech.OnInitListener {
    private const val TAG = "VoiceAlertManager"
    private const val WAKE_LOCK_TAG = "TransferYA:VoiceAlertLock"
    private const val MAX_WAKE_LOCK_MS = 15_000L
    private const val SAFETY_CLEANUP_MS = 14_000L

    @Volatile
    private var appContext: Context? = null

    @Volatile
    private var tts: TextToSpeech? = null

    @Volatile
    private var isTtsReady = false

    @Volatile
    private var isInitializing = false

    @Volatile
    private var pendingPhrase: String? = null

    @Volatile
    private var lastAttemptedPhrase: String? = null

    @Volatile
    private var retryCount = 0

    @Volatile
    private var mainHandler: Handler? = null

    private val lockGuard = Any()
    private var alertWakeLock: PowerManager.WakeLock? = null
    private var audioFocusRequest: AudioFocusRequest? = null
    private var safetyCleanupRunnable: Runnable? = null

    // Deduplicador cruzado (25s) para evitar doble voz entre Listener Local y FCM Soundbox
    private val alertDeduplicator = CrossChannelAlertDeduplicator()

    // Motor Google TTS preferido solo cuando el motor por defecto es Samsung TTS (One UI suele fallar en segundo plano)
    private const val GOOGLE_TTS_PACKAGE = "com.google.android.tts"

    @Volatile
    private var usingGoogleEngine = false

    @Volatile
    private var engineFallbackAttempted = false

    // Callback para que el receptor FCM espere a que termine la voz antes de que Android 15 congele el proceso
    @Volatile
    private var onAlertFinished: (() -> Unit)? = null

    private fun isPackageInstalled(ctx: Context, pkg: String): Boolean {
        return try {
            ctx.packageManager.getPackageInfo(pkg, 0)
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun shouldPreferGoogleEngine(ctx: Context): Boolean {
        if (engineFallbackAttempted) return false
        val isSamsungDevice = Build.MANUFACTURER.equals("samsung", ignoreCase = true) ||
            Build.BRAND.equals("samsung", ignoreCase = true)
        if (!isSamsungDevice) return false

        // En Samsung de fábrica (sin tocar Ajustes -> Texto a voz), tts_default_synth viene null/vacío
        // pero el firmware usa com.samsung.SMT por defecto, el cual suele silenciarse con pantalla bloqueada.
        val defaultEngine = try {
            android.provider.Settings.Secure.getString(ctx.contentResolver, "tts_default_synth")
        } catch (_: Exception) {
            null
        }.orEmpty()
        val usesSamsungOrFactoryDefault =
            defaultEngine.isBlank() ||
                defaultEngine.contains("samsung", ignoreCase = true) ||
                defaultEngine.equals(GOOGLE_TTS_PACKAGE, ignoreCase = true)

        return usesSamsungOrFactoryDefault && isPackageInstalled(ctx, GOOGLE_TTS_PACKAGE)
    }

    private fun createTtsEngine(ctx: Context): TextToSpeech {
        return if (shouldPreferGoogleEngine(ctx)) {
            usingGoogleEngine = true
            Log.i(TAG, "Motor por defecto Samsung detectado: usando Google TTS para voz en segundo plano")
            TextToSpeech(ctx, this, GOOGLE_TTS_PACKAGE)
        } else {
            usingGoogleEngine = false
            TextToSpeech(ctx, this)
        }
    }

    private fun fallbackToDefaultEngine(): Boolean {
        val ctx = appContext ?: return false
        if (!usingGoogleEngine || engineFallbackAttempted) return false
        engineFallbackAttempted = true
        Log.w(TAG, "Google TTS no disponible; volviendo al motor de voz por defecto del sistema")
        isTtsReady = false
        isInitializing = true
        getHandler().post {
            try {
                tts?.shutdown()
            } catch (_: Exception) {
            }
            tts = null
            try {
                tts = createTtsEngine(ctx)
            } catch (e: Exception) {
                isInitializing = false
                Log.e(TAG, "Error reinstanciando motor TTS por defecto", e)
                releaseAudioResources()
            }
        }
        return true
    }

    private fun getHandler(): Handler {
        if (mainHandler == null) {
            synchronized(this) {
                if (mainHandler == null) {
                    mainHandler = Handler(Looper.getMainLooper())
                }
            }
        }
        return mainHandler!!
    }

    fun parseNotificationText(packageName: String, rawTitle: String, rawText: String): PaymentAlert =
        PaymentNotificationParser.parseNotificationText(packageName, rawTitle, rawText)

    fun buildSpeechPhrase(alert: PaymentAlert): String =
        PaymentNotificationParser.buildSpeechPhrase(alert)

    fun initialize(context: Context) {
        val appCtx = context.applicationContext
        appContext = appCtx
        if (tts == null && !isInitializing) {
            isInitializing = true
            getHandler().post {
                try {
                    tts = createTtsEngine(appCtx)
                } catch (e: Exception) {
                    isInitializing = false
                    Log.e(TAG, "Error instanciando TextToSpeech nativo", e)
                }
            }
        }
    }

    private fun resetAndReinitializeTts(phraseToRetry: String) {
        val ctx = appContext ?: return
        pendingPhrase = phraseToRetry
        isTtsReady = false
        isInitializing = true
        getHandler().post {
            try {
                tts?.stop()
                tts?.shutdown()
            } catch (e: Exception) {
                Log.w(TAG, "Advertencia cerrando instancia TTS obsoleta: ${e.message}")
            }
            tts = null
            try {
                Log.i(TAG, "Reinicializando motor TextToSpeech para recuperar conexión en segundo plano")
                tts = createTtsEngine(ctx)
            } catch (e: Exception) {
                isInitializing = false
                Log.e(TAG, "Error reinstanciando TextToSpeech nativo", e)
                releaseAudioResources()
            }
        }
    }

    private fun resolvePreferredStreamAndAttributes(context: Context?): Pair<Int, AudioAttributes> {
        val audioManager = context?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        val musicVolume = try {
            audioManager?.getStreamVolume(AudioManager.STREAM_MUSIC) ?: 1
        } catch (_: Exception) {
            1
        }
        val notifVolume = try {
            audioManager?.getStreamVolume(AudioManager.STREAM_NOTIFICATION) ?: 0
        } catch (_: Exception) {
            0
        }

        // Preferir STREAM_MUSIC / USAGE_MEDIA (inmune a colisión con Nequi y supresión OEM con pantalla bloqueada).
        // Solo hacer fallback a STREAM_NOTIFICATION si el usuario tiene Multimedia en 0 y Notificaciones con volumen.
        return if (musicVolume > 0 || notifVolume == 0) {
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build()
            Pair(AudioManager.STREAM_MUSIC, attrs)
        } else {
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_EVENT)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build()
            Pair(AudioManager.STREAM_NOTIFICATION, attrs)
        }
    }

    private fun acquireAlertWakeLock(context: Context?, timeoutMs: Long = MAX_WAKE_LOCK_MS) {
        val ctx = context?.applicationContext ?: appContext ?: return
        synchronized(lockGuard) {
            try {
                val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
                if (alertWakeLock == null) {
                    alertWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG).apply {
                        setReferenceCounted(false)
                    }
                }
                alertWakeLock?.acquire(timeoutMs)
            } catch (e: Exception) {
                Log.w(TAG, "No se pudo adquirir WakeLock para alerta de voz: ${e.message}")
            }
        }
        scheduleSafetyCleanup(SAFETY_CLEANUP_MS)
    }

    private fun scheduleSafetyCleanup(delayMs: Long) {
        val handler = getHandler()
        synchronized(lockGuard) {
            safetyCleanupRunnable?.let { handler.removeCallbacks(it) }
            val runnable = Runnable {
                releaseAudioResources()
            }
            safetyCleanupRunnable = runnable
            handler.postDelayed(runnable, delayMs)
        }
    }

    private fun requestTransientAudioFocus(audioAttributes: AudioAttributes) {
        val ctx = appContext ?: return
        val audioManager = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        synchronized(lockGuard) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    audioFocusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
                    val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                        .setAudioAttributes(audioAttributes)
                        .setAcceptsDelayedFocusGain(false)
                        .setWillPauseWhenDucked(false)
                        .build()
                    audioFocusRequest = req
                    audioManager.requestAudioFocus(req)
                } else {
                    @Suppress("DEPRECATION")
                    audioManager.requestAudioFocus(
                        null,
                        AudioManager.STREAM_MUSIC,
                        AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK
                    )
                }
            } catch (e: Exception) {
                Log.w(TAG, "Advertencia solicitando AudioFocus: ${e.message}")
            }
        }
    }

    private fun releaseAudioResources() {
        val handler = getHandler()
        synchronized(lockGuard) {
            safetyCleanupRunnable?.let { handler.removeCallbacks(it) }
            safetyCleanupRunnable = null

            try {
                val ctx = appContext
                val audioManager = ctx?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                if (audioManager != null) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        audioFocusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
                        audioFocusRequest = null
                    } else {
                        @Suppress("DEPRECATION")
                        audioManager.abandonAudioFocus(null)
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "Advertencia liberando AudioFocus: ${e.message}")
            }

            try {
                if (alertWakeLock?.isHeld == true) {
                    alertWakeLock?.release()
                }
            } catch (e: Exception) {
                Log.w(TAG, "Advertencia liberando WakeLock de voz: ${e.message}")
            }
        }

        val finishedCallback = onAlertFinished
        onAlertFinished = null
        try {
            finishedCallback?.invoke()
        } catch (_: Exception) {
        }
    }

    override fun onInit(status: Int) {
        isInitializing = false
        if (status == TextToSpeech.SUCCESS) {
            val currentTts = tts ?: return
            try {
                val colombianSpanish = Locale.forLanguageTag("es-CO")
                val langResult = currentTts.setLanguage(colombianSpanish)
                if (langResult == TextToSpeech.LANG_MISSING_DATA || langResult == TextToSpeech.LANG_NOT_SUPPORTED) {
                    val esResult = currentTts.setLanguage(Locale.forLanguageTag("es-ES"))
                    if ((esResult == TextToSpeech.LANG_MISSING_DATA || esResult == TextToSpeech.LANG_NOT_SUPPORTED) &&
                        fallbackToDefaultEngine()
                    ) {
                        return
                    }
                }
                currentTts.setPitch(1.0f)
                currentTts.setSpeechRate(1.05f)

                val (_, attrs) = resolvePreferredStreamAndAttributes(appContext)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    currentTts.setAudioAttributes(attrs)
                }

                currentTts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {
                        Log.d(TAG, "Reproducción TTS iniciada ($utteranceId)")
                    }

                    override fun onDone(utteranceId: String?) {
                        retryCount = 0
                        lastAttemptedPhrase = null
                        releaseAudioResources()
                    }

                    @Deprecated("Deprecated in Java")
                    override fun onError(utteranceId: String?) {
                        handleTtsUtteranceError(utteranceId, -1)
                    }

                    override fun onError(utteranceId: String?, errorCode: Int) {
                        handleTtsUtteranceError(utteranceId, errorCode)
                    }
                })

                isTtsReady = true
                Log.i(TAG, "Motor TextToSpeech inicializado exitosamente en español")

                val pending = pendingPhrase
                if (!pending.isNullOrBlank()) {
                    pendingPhrase = null
                    speakText(pending)
                }
            } catch (e: Exception) {
                Log.e(TAG, "Error configurando idioma de TextToSpeech", e)
                releaseAudioResources()
            }
        } else {
            isTtsReady = false
            Log.w(TAG, "Fallo al inicializar TextToSpeech (status=$status)")
            if (!fallbackToDefaultEngine()) {
                releaseAudioResources()
            }
        }
    }

    private fun handleTtsUtteranceError(utteranceId: String?, errorCode: Int) {
        Log.w(TAG, "Error durante reproducción TTS (utterance=$utteranceId, code=$errorCode)")
        val phraseToRetry = lastAttemptedPhrase
        if (!phraseToRetry.isNullOrBlank() && retryCount < 1) {
            retryCount += 1
            resetAndReinitializeTts(phraseToRetry)
        } else {
            retryCount = 0
            lastAttemptedPhrase = null
            releaseAudioResources()
        }
    }

    fun playChime(context: Context) {
        appContext = context.applicationContext
        val (streamType, _) = resolvePreferredStreamAndAttributes(context)
        try {
            val toneGen = ToneGenerator(streamType, 95)
            toneGen.startTone(ToneGenerator.TONE_PROP_ACK, 250)
            getHandler().postDelayed({
                try {
                    toneGen.release()
                } catch (_: Exception) {
                    // Ignorar liberación
                }
            }, 400)
        } catch (e: Exception) {
            try {
                val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                val ringtone = RingtoneManager.getRingtone(context.applicationContext, uri)
                ringtone?.play()
            } catch (ex: Exception) {
                Log.w(TAG, "No se pudo reproducir chime de notificación: ${ex.message}")
            }
        }
    }

    fun speakText(phrase: String) {
        acquireAlertWakeLock(appContext)
        lastAttemptedPhrase = phrase

        val currentTts = tts
        if (!isTtsReady || currentTts == null) {
            pendingPhrase = phrase
            if (!isInitializing) {
                appContext?.let { initialize(it) }
            }
            return
        }

        getHandler().post {
            try {
                val (streamType, audioAttributes) = resolvePreferredStreamAndAttributes(appContext)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    currentTts.setAudioAttributes(audioAttributes)
                }
                requestTransientAudioFocus(audioAttributes)

                val utteranceId = "alert_${System.currentTimeMillis()}"
                val speakResult = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    val params = Bundle().apply {
                        putInt(TextToSpeech.Engine.KEY_PARAM_STREAM, streamType)
                        putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1.0f)
                    }
                    currentTts.speak(phrase, TextToSpeech.QUEUE_FLUSH, params, utteranceId)
                } else {
                    @Suppress("DEPRECATION")
                    val map = HashMap<String, String>().apply {
                        put(TextToSpeech.Engine.KEY_PARAM_STREAM, streamType.toString())
                        put(TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID, utteranceId)
                    }
                    @Suppress("DEPRECATION")
                    currentTts.speak(phrase, TextToSpeech.QUEUE_FLUSH, map)
                }

                if (speakResult == TextToSpeech.ERROR) {
                    Log.w(TAG, "tts.speak retornó ERROR (posible binder desconectado en pantalla bloqueada). Reintentando...")
                    if (retryCount < 1) {
                        retryCount += 1
                        resetAndReinitializeTts(phrase)
                    } else {
                        retryCount = 0
                        lastAttemptedPhrase = null
                        releaseAudioResources()
                    }
                } else {
                    Log.i(TAG, "Enunciando alerta de voz (stream=$streamType): \"$phrase\"")
                }
            } catch (e: Exception) {
                Log.e(TAG, "Error ejecutando tts.speak", e)
                if (retryCount < 1) {
                    retryCount += 1
                    resetAndReinitializeTts(phrase)
                } else {
                    retryCount = 0
                    lastAttemptedPhrase = null
                    releaseAudioResources()
                }
            }
        }
    }

    fun handleIncomingNotification(
        context: Context,
        packageName: String,
        rawTitle: String,
        rawText: String,
        isLive: Boolean = true
    ) {
        if (!isLive) {
            Log.d(TAG, "Notificación histórica o represada omitida de alerta sonora")
            return
        }

        appContext = context.applicationContext
        initialize(context)
        val storage = SharedPreferencesCredentialsStorage(context)
        val chimeEnabled = storage.isChimeAlertsEnabled()
        val voiceEnabled = storage.isVoiceAlertsEnabled()

        if (!chimeEnabled && !voiceEnabled) {
            Log.d(TAG, "Alertas sonoras y voz desactivadas por el usuario en Centinela")
            return
        }

        // Filtro anti-publicidad / no-pago: jamás sonar ni cantar promociones, compras salientes ni OTP
        if (!PaymentNotificationParser.isIncomingPayment(rawTitle, rawText)) {
            Log.d(TAG, "Notificación descartada por filtro anti-publicidad/no-pago en voz: $rawTitle | $rawText")
            return
        }

        val alert = parseNotificationText(packageName, rawTitle, rawText)
        val alertKey = PaymentNotificationParser.canonicalDeduplicationKey(
            alert.wallet,
            alert.amountClean,
            alert.payer
        )
        val now = System.currentTimeMillis()
        if (alertDeduplicator.shouldSuppressAndRecord(null, alert.wallet, alert.amountClean, alert.payer, now)) {
            Log.d(TAG, "Alerta sonora local descartada por deduplicación cruzada (< 25s): $alertKey")
            return
        }

        triggerChimeAndSpeech(context, alert, chimeEnabled, voiceEnabled)
    }

    /**
     * Canal "Soundbox en la Nube" (FCM High-Priority):
     * Permite que Centinela anuncie en voz alta pagos recibidos por Respaldo Gmail o Atajos iOS
     * incluso con pantalla bloqueada en Android 15 (ej. Samsung Galaxy S24 Ultra), sin repetir
     * pagos que ya hayan sido cantados localmente por `SentinelNotificationListener`.
     */
    fun handleCloudPaymentAlert(
        context: Context,
        notificationId: String?,
        walletRaw: String,
        amountCop: Long,
        senderName: String?,
        timestampMs: Long,
        onFinished: (() -> Unit)? = null
    ): Boolean {
        if (amountCop <= 0L) return false

        val now = System.currentTimeMillis()
        if (timestampMs > 0L && kotlin.math.abs(now - timestampMs) > 90_000L) {
            Log.d(TAG, "Alerta FCM Soundbox expirada (>90s) omitida: id=$notificationId")
            return false
        }

        val storage = SharedPreferencesCredentialsStorage(context)
        val subStatus = storage.getSubscriptionStatus()
        if (subStatus == "PAST_DUE" || subStatus == "SUSPENDED") {
            Log.w(TAG, "Alerta FCM Soundbox omitida por estado comercial ($subStatus)")
            return false
        }

        val chimeEnabled = storage.isChimeAlertsEnabled()
        val voiceEnabled = storage.isVoiceAlertsEnabled()
        if (!chimeEnabled && !voiceEnabled) return false

        val cleanId = notificationId?.trim().orEmpty()
        val alert = PaymentAlert(
            wallet = PaymentNotificationParser.normalizeWalletDisplay(walletRaw),
            amountClean = PaymentNotificationParser.formatCopForSpeech(amountCop),
            payer = senderName?.trim()?.takeIf { it.isNotEmpty() }
        )
        val alertKey = PaymentNotificationParser.canonicalDeduplicationKey(
            alert.wallet,
            amountCop.toString(),
            alert.payer
        )

        if (alertDeduplicator.shouldSuppressAndRecord(cleanId, alert.wallet, amountCop.toString(), alert.payer, now)) {
            Log.i(TAG, "Alerta FCM Soundbox omitida (ya anunciada localmente o duplicada): $alertKey")
            return false
        }

        appContext = context.applicationContext
        initialize(context)
        Log.i(TAG, "Anunciando pago vía FCM Cloud Soundbox: $alertKey")
        try {
            onAlertFinished?.invoke()
        } catch (_: Exception) {
        }
        onAlertFinished = onFinished
        triggerChimeAndSpeech(context, alert, chimeEnabled, voiceEnabled)
        return true
    }

    private fun triggerChimeAndSpeech(
        context: Context,
        alert: PaymentAlert,
        chimeEnabled: Boolean,
        voiceEnabled: Boolean
    ) {
        // Mantener el CPU despierto desde t=0ms hasta que termine tanto el timbre como el dictado TTS
        acquireAlertWakeLock(context)
        retryCount = 0

        // 1. Timbre de cobro (suena primero)
        if (chimeEnabled) {
            playChime(context)
        }

        // 2. Voz en español (suena ~450ms después para no sobreponerse al timbre)
        if (voiceEnabled) {
            val phrase = buildSpeechPhrase(alert)
            getHandler().postDelayed({
                speakText(phrase)
            }, if (chimeEnabled) 450L else 0L)
        } else {
            // Solo timbre: liberar WakeLock apenas termina el tono
            scheduleSafetyCleanup(1_200L)
        }
    }

    fun playTestAlert(context: Context) {
        appContext = context.applicationContext
        initialize(context)
        val storage = SharedPreferencesCredentialsStorage(context)
        val chimeEnabled = storage.isChimeAlertsEnabled()
        val voiceEnabled = storage.isVoiceAlertsEnabled()

        acquireAlertWakeLock(context)
        retryCount = 0

        if (chimeEnabled) {
            playChime(context)
        }

        if (voiceEnabled) {
            val testPhrase = "¡TransferYA Centinela! Prueba de voz exitosa. Recibiste cincuenta mil pesos por Nequi."
            getHandler().postDelayed({
                speakText(testPhrase)
            }, if (chimeEnabled) 450L else 0L)
        } else {
            scheduleSafetyCleanup(1_200L)
        }
    }
}
