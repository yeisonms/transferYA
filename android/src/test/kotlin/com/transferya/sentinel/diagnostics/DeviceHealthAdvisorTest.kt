package com.transferya.sentinel.diagnostics

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class DeviceHealthAdvisorTest {

    private fun healthy(
        isSamsung: Boolean = false,
        isIgnoringBatteryOptimizations: Boolean = true,
        isBackgroundRestricted: Boolean = false,
        googleTtsInstalled: Boolean = true,
        defaultTtsEngine: String? = "com.google.android.tts",
        musicVolume: Int = 10,
        notificationVolume: Int = 10,
        dndBlocksMedia: Boolean = false,
        unusedAppRestrictionsActive: Boolean = false,
        voiceAlertsEnabled: Boolean = true,
        chimeAlertsEnabled: Boolean = true
    ) = DeviceHealthSnapshot(
        isSamsung = isSamsung,
        isIgnoringBatteryOptimizations = isIgnoringBatteryOptimizations,
        isBackgroundRestricted = isBackgroundRestricted,
        googleTtsInstalled = googleTtsInstalled,
        defaultTtsEngine = defaultTtsEngine,
        musicVolume = musicVolume,
        notificationVolume = notificationVolume,
        dndBlocksMedia = dndBlocksMedia,
        unusedAppRestrictionsActive = unusedAppRestrictionsActive,
        voiceAlertsEnabled = voiceAlertsEnabled,
        chimeAlertsEnabled = chimeAlertsEnabled
    )

    @Test
    fun `1 celular bien configurado no reporta problemas (sin cambios visuales en produccion)`() {
        assertTrue(DeviceHealthAdvisor.evaluate(healthy()).isEmpty())
        assertTrue(DeviceHealthAdvisor.evaluate(healthy(isSamsung = true)).isEmpty())
    }

    @Test
    fun `2 detecta Samsung por fabricante o marca`() {
        assertTrue(DeviceHealthAdvisor.isSamsung("samsung", "samsung"))
        assertTrue(DeviceHealthAdvisor.isSamsung("SAMSUNG", null))
        assertFalse(DeviceHealthAdvisor.isSamsung("Xiaomi", "Redmi"))
        assertFalse(DeviceHealthAdvisor.isSamsung(null, null))
    }

    @Test
    fun `3 recomienda Google TTS solo en Samsung con motor de fabrica y sin Google instalado`() {
        assertTrue(DeviceHealthAdvisor.shouldRecommendGoogleTts(true, null, false))
        assertTrue(DeviceHealthAdvisor.shouldRecommendGoogleTts(true, "", false))
        assertTrue(DeviceHealthAdvisor.shouldRecommendGoogleTts(true, "com.samsung.SMT", false))
        assertFalse(DeviceHealthAdvisor.shouldRecommendGoogleTts(true, "com.samsung.SMT", true))
        assertFalse(DeviceHealthAdvisor.shouldRecommendGoogleTts(false, "", false))
        assertFalse(DeviceHealthAdvisor.shouldRecommendGoogleTts(true, "com.other.tts", false))
    }

    @Test
    fun `4 aviso de voz Google solo si la voz esta activada`() {
        val s24 = healthy(isSamsung = true, googleTtsInstalled = false, defaultTtsEngine = null)
        assertTrue(DeviceHealthAdvisor.evaluate(s24).contains(DeviceHealthIssue.SAMSUNG_TTS_WITHOUT_GOOGLE))
        assertFalse(
            DeviceHealthAdvisor.evaluate(s24.copy(voiceAlertsEnabled = false))
                .contains(DeviceHealthIssue.SAMSUNG_TTS_WITHOUT_GOOGLE)
        )
    }

    @Test
    fun `5 volumen coherente con la seleccion de canal de VoiceAlertManager`() {
        assertEquals(
            listOf(DeviceHealthIssue.AUDIO_FULLY_MUTED),
            DeviceHealthAdvisor.evaluate(healthy(musicVolume = 0, notificationVolume = 0))
        )
        assertEquals(
            listOf(DeviceHealthIssue.MEDIA_VOLUME_MUTED),
            DeviceHealthAdvisor.evaluate(healthy(musicVolume = 0, notificationVolume = 5))
        )
        assertTrue(DeviceHealthAdvisor.evaluate(healthy(musicVolume = 3, notificationVolume = 0)).isEmpty())
    }

    @Test
    fun `6 no avisa volumen ni No molestar si timbre y voz estan apagados`() {
        val silentByChoice = healthy(
            musicVolume = 0,
            notificationVolume = 0,
            dndBlocksMedia = true,
            voiceAlertsEnabled = false,
            chimeAlertsEnabled = false
        )
        assertTrue(DeviceHealthAdvisor.evaluate(silentByChoice).isEmpty())
    }

    @Test
    fun `7 No molestar solo bloquea cuando silencia multimedia`() {
        assertTrue(DeviceHealthAdvisor.dndBlocksMedia(DeviceHealthAdvisor.INTERRUPTION_FILTER_NONE, null))
        assertTrue(DeviceHealthAdvisor.dndBlocksMedia(DeviceHealthAdvisor.INTERRUPTION_FILTER_PRIORITY, false))
        assertFalse(DeviceHealthAdvisor.dndBlocksMedia(DeviceHealthAdvisor.INTERRUPTION_FILTER_PRIORITY, true))
        assertFalse(DeviceHealthAdvisor.dndBlocksMedia(DeviceHealthAdvisor.INTERRUPTION_FILTER_PRIORITY, null))
        assertFalse(DeviceHealthAdvisor.dndBlocksMedia(DeviceHealthAdvisor.INTERRUPTION_FILTER_ALARMS, null))
        assertFalse(DeviceHealthAdvisor.dndBlocksMedia(DeviceHealthAdvisor.INTERRUPTION_FILTER_ALL, false))
    }

    @Test
    fun `8 modo Restringido es critico y reemplaza el aviso de bateria optimizada`() {
        val issues = DeviceHealthAdvisor.evaluate(
            healthy(isBackgroundRestricted = true, isIgnoringBatteryOptimizations = false)
        )
        assertEquals(listOf(DeviceHealthIssue.BACKGROUND_RESTRICTED), issues)
    }

    @Test
    fun `9 los problemas criticos aparecen primero`() {
        val issues = DeviceHealthAdvisor.evaluate(
            healthy(
                isSamsung = true,
                isIgnoringBatteryOptimizations = false,
                googleTtsInstalled = false,
                defaultTtsEngine = "com.samsung.SMT",
                musicVolume = 0,
                notificationVolume = 0,
                unusedAppRestrictionsActive = true
            )
        )
        assertEquals(DeviceHealthIssue.AUDIO_FULLY_MUTED, issues.first())
        assertTrue(issues.containsAll(listOf(
            DeviceHealthIssue.BATTERY_OPTIMIZED,
            DeviceHealthIssue.SAMSUNG_TTS_WITHOUT_GOOGLE,
            DeviceHealthIssue.APP_HIBERNATION_ENABLED
        )))
        val firstWarning = issues.indexOfFirst { it.severity == HealthSeverity.WARNING }
        assertTrue(issues.drop(firstWarning).none { it.severity == HealthSeverity.CRITICAL })
    }
}
