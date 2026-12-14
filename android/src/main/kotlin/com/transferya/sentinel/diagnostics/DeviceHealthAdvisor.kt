package com.transferya.sentinel.diagnostics

/**
 * Diagnóstico de salud del celular para alertas sonoras (Samsung One UI / Android 14-16).
 *
 * Lógica pura sin I/O: recibe una foto del estado del dispositivo y devuelve los problemas
 * que impiden que Centinela timbre o cante los pagos. Es solo informativo: NO toca el
 * pipeline de voz (VoiceAlertManager) ni el listener, por lo que jamás puede provocar
 * anuncios duplicados.
 */
enum class HealthSeverity { CRITICAL, WARNING }

enum class HealthFixAction {
    REQUEST_BATTERY_UNRESTRICTED,
    OPEN_APP_DETAILS,
    INSTALL_GOOGLE_TTS,
    OPEN_SOUND_SETTINGS,
    OPEN_DND_SETTINGS,
    OPEN_UNUSED_APP_SETTINGS
}

enum class DeviceHealthIssue(
    val severity: HealthSeverity,
    val title: String,
    val detail: String,
    val fixLabel: String,
    val action: HealthFixAction
) {
    BACKGROUND_RESTRICTED(
        HealthSeverity.CRITICAL,
        "Batería en modo Restringido",
        "El sistema bloquea Centinela en segundo plano: no podrá cantar pagos con la pantalla apagada.",
        "Quitar restricción",
        HealthFixAction.OPEN_APP_DETAILS
    ),
    AUDIO_FULLY_MUTED(
        HealthSeverity.CRITICAL,
        "Volumen en 0",
        "Multimedia y notificaciones están en silencio: el timbre y la voz no se escucharán.",
        "Subir volumen",
        HealthFixAction.OPEN_SOUND_SETTINGS
    ),
    MEDIA_VOLUME_MUTED(
        HealthSeverity.WARNING,
        "Volumen multimedia en 0",
        "La voz sale por el canal de notificaciones, que algunos celulares silencian con la pantalla bloqueada. Sube el volumen multimedia.",
        "Subir volumen",
        HealthFixAction.OPEN_SOUND_SETTINGS
    ),
    DND_BLOCKS_MEDIA(
        HealthSeverity.WARNING,
        "No molestar silencia la voz",
        "El modo No molestar está bloqueando el sonido multimedia. Permite \"Sonido multimedia\" o desactívalo en horario de atención.",
        "Abrir No molestar",
        HealthFixAction.OPEN_DND_SETTINGS
    ),
    BATTERY_OPTIMIZED(
        HealthSeverity.WARNING,
        "Batería optimizada",
        "Android puede dormir Centinela y perder pagos con la pantalla apagada. Marca la batería como \"Sin restricciones\".",
        "Permitir sin restricciones",
        HealthFixAction.REQUEST_BATTERY_UNRESTRICTED
    ),
    SAMSUNG_TTS_WITHOUT_GOOGLE(
        HealthSeverity.WARNING,
        "Falta la voz de Google",
        "Este Samsung usa su motor de voz propio, que suele quedarse callado con la pantalla bloqueada. Instala \"Servicios de voz de Google\".",
        "Instalar voz de Google",
        HealthFixAction.INSTALL_GOOGLE_TTS
    ),
    APP_HIBERNATION_ENABLED(
        HealthSeverity.WARNING,
        "Pausa por inactividad activa",
        "Android puede pausar Centinela si no la abres en un tiempo. Desactiva \"Pausar actividad de la app si no se usa\".",
        "Desactivar pausa",
        HealthFixAction.OPEN_UNUSED_APP_SETTINGS
    )
}

data class DeviceHealthSnapshot(
    val isSamsung: Boolean,
    val isIgnoringBatteryOptimizations: Boolean,
    val isBackgroundRestricted: Boolean,
    val googleTtsInstalled: Boolean,
    val defaultTtsEngine: String?,
    val musicVolume: Int,
    val notificationVolume: Int,
    val dndBlocksMedia: Boolean,
    val unusedAppRestrictionsActive: Boolean,
    val voiceAlertsEnabled: Boolean,
    val chimeAlertsEnabled: Boolean
)

object DeviceHealthAdvisor {

    // Valores de NotificationManager.INTERRUPTION_FILTER_* (copiados para mantener la lógica pura y testeable)
    const val INTERRUPTION_FILTER_ALL = 1
    const val INTERRUPTION_FILTER_PRIORITY = 2
    const val INTERRUPTION_FILTER_NONE = 3
    const val INTERRUPTION_FILTER_ALARMS = 4

    private const val GOOGLE_TTS_PACKAGE = "com.google.android.tts"

    fun isSamsung(manufacturer: String?, brand: String?): Boolean =
        manufacturer.equals("samsung", ignoreCase = true) || brand.equals("samsung", ignoreCase = true)

    /**
     * Mismo criterio que VoiceAlertManager.shouldPreferGoogleEngine: en Samsung con motor de fábrica
     * (vacío o Samsung) se usa Google TTS si está instalado. Si no lo está, se avisa al comerciante.
     */
    fun shouldRecommendGoogleTts(isSamsung: Boolean, defaultTtsEngine: String?, googleTtsInstalled: Boolean): Boolean {
        if (!isSamsung || googleTtsInstalled) return false
        val engine = defaultTtsEngine?.trim().orEmpty()
        if (engine.equals(GOOGLE_TTS_PACKAGE, ignoreCase = true)) return false
        return engine.isEmpty() || engine.contains("samsung", ignoreCase = true)
    }

    /**
     * Determina si No molestar silencia el canal multimedia (donde sale la voz).
     * `mediaAllowedInPriority` es null cuando no se pudo leer la política (se asume permitido para evitar falsas alarmas).
     */
    fun dndBlocksMedia(interruptionFilter: Int, mediaAllowedInPriority: Boolean?): Boolean = when (interruptionFilter) {
        INTERRUPTION_FILTER_NONE -> true
        INTERRUPTION_FILTER_PRIORITY -> mediaAllowedInPriority == false
        else -> false
    }

    fun evaluate(snapshot: DeviceHealthSnapshot): List<DeviceHealthIssue> {
        val issues = mutableListOf<DeviceHealthIssue>()
        val anyAudioEnabled = snapshot.voiceAlertsEnabled || snapshot.chimeAlertsEnabled

        if (snapshot.isBackgroundRestricted) {
            issues += DeviceHealthIssue.BACKGROUND_RESTRICTED
        }

        if (anyAudioEnabled) {
            // Coherente con VoiceAlertManager.resolvePreferredStreamAndAttributes:
            // multimedia > 0 -> OK; multimedia 0 y notificaciones > 0 -> fallback débil; ambos 0 -> silencio total.
            if (snapshot.musicVolume <= 0 && snapshot.notificationVolume <= 0) {
                issues += DeviceHealthIssue.AUDIO_FULLY_MUTED
            } else if (snapshot.musicVolume <= 0) {
                issues += DeviceHealthIssue.MEDIA_VOLUME_MUTED
            }

            if (snapshot.dndBlocksMedia) {
                issues += DeviceHealthIssue.DND_BLOCKS_MEDIA
            }
        }

        if (!snapshot.isIgnoringBatteryOptimizations && !snapshot.isBackgroundRestricted) {
            issues += DeviceHealthIssue.BATTERY_OPTIMIZED
        }

        if (snapshot.voiceAlertsEnabled &&
            shouldRecommendGoogleTts(snapshot.isSamsung, snapshot.defaultTtsEngine, snapshot.googleTtsInstalled)
        ) {
            issues += DeviceHealthIssue.SAMSUNG_TTS_WITHOUT_GOOGLE
        }

        if (snapshot.unusedAppRestrictionsActive) {
            issues += DeviceHealthIssue.APP_HIBERNATION_ENABLED
        }

        return issues.sortedBy { it.severity.ordinal }
    }
}
