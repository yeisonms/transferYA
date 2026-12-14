package com.transferya.sentinel.diagnostics

import android.app.Activity
import android.app.ActivityManager
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import androidx.core.content.IntentCompat
import com.transferya.sentinel.onboarding.SharedPreferencesCredentialsStorage

/**
 * Lee el estado real del celular para DeviceHealthAdvisor.
 * Fail-safe: ante cualquier error de lectura asume "OK" para no mostrar falsas alarmas.
 * Solo lectura: no modifica volumen, motor TTS, servicios ni el pipeline de alertas.
 */
class AndroidDeviceHealthProbe(context: Context) {

    private val ctx = context.applicationContext

    companion object {
        private const val TAG = "DeviceHealthProbe"
        const val GOOGLE_TTS_PACKAGE = "com.google.android.tts"
    }

    fun isSamsung(): Boolean = DeviceHealthAdvisor.isSamsung(Build.MANUFACTURER, Build.BRAND)

    fun snapshot(): DeviceHealthSnapshot {
        val storage = SharedPreferencesCredentialsStorage(ctx)
        val audioManager = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager

        return DeviceHealthSnapshot(
            isSamsung = isSamsung(),
            isIgnoringBatteryOptimizations = safe(true) {
                val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager
                pm?.isIgnoringBatteryOptimizations(ctx.packageName) ?: true
            },
            isBackgroundRestricted = safe(false) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                    am?.isBackgroundRestricted ?: false
                } else false
            },
            googleTtsInstalled = isGoogleTtsInstalled(),
            defaultTtsEngine = safe(null as String?) {
                Settings.Secure.getString(ctx.contentResolver, "tts_default_synth")
            },
            musicVolume = safe(1) { audioManager?.getStreamVolume(AudioManager.STREAM_MUSIC) ?: 1 },
            notificationVolume = safe(1) { audioManager?.getStreamVolume(AudioManager.STREAM_NOTIFICATION) ?: 1 },
            dndBlocksMedia = safe(false) { readDndBlocksMedia() },
            unusedAppRestrictionsActive = safe(false) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    !ctx.packageManager.isAutoRevokeWhitelisted
                } else false
            },
            voiceAlertsEnabled = safe(true) { storage.isVoiceAlertsEnabled() },
            chimeAlertsEnabled = safe(true) { storage.isChimeAlertsEnabled() }
        )
    }

    private fun isGoogleTtsInstalled(): Boolean = try {
        ctx.packageManager.getPackageInfo(GOOGLE_TTS_PACKAGE, 0)
        true
    } catch (_: PackageManager.NameNotFoundException) {
        false
    } catch (_: Exception) {
        true // Error inesperado: no alarmar al comerciante
    }

    private fun readDndBlocksMedia(): Boolean {
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return false
        val filter = nm.currentInterruptionFilter
        val mediaAllowed: Boolean? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                val policy = nm.notificationPolicy
                (policy.priorityCategories and NotificationManager.Policy.PRIORITY_CATEGORY_MEDIA) != 0
            } catch (_: Exception) {
                null
            }
        } else null
        return DeviceHealthAdvisor.dndBlocksMedia(filter, mediaAllowed)
    }

    private inline fun <T> safe(default: T, block: () -> T): T = try {
        block()
    } catch (e: Exception) {
        Log.d(TAG, "Lectura de diagnóstico no disponible: ${e.message}")
        default
    }
}

/**
 * Abre la pantalla de Ajustes adecuada para cada corrección, con cadena de respaldo
 * (Samsung Device Care -> Info de la app -> Ajustes) para que nunca falle el botón.
 */
object DeviceSettingsNavigator {

    private const val TAG = "DeviceSettingsNav"

    // Mantenimiento del dispositivo (Device Care) de Samsung One UI
    private val SAMSUNG_BATTERY_COMPONENTS = listOf(
        ComponentName("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity"),
        ComponentName("com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity"),
        ComponentName("com.samsung.android.sm", "com.samsung.android.sm.ui.battery.BatteryActivity")
    )

    fun perform(activity: Activity, action: HealthFixAction) {
        when (action) {
            HealthFixAction.REQUEST_BATTERY_UNRESTRICTED -> requestBatteryUnrestricted(activity)
            HealthFixAction.OPEN_APP_DETAILS -> openAppDetails(activity)
            HealthFixAction.INSTALL_GOOGLE_TTS -> openGoogleTtsInStore(activity)
            HealthFixAction.OPEN_SOUND_SETTINGS -> openFirst(activity, listOf(Intent(Settings.ACTION_SOUND_SETTINGS)))
            HealthFixAction.OPEN_DND_SETTINGS -> openFirst(
                activity,
                listOf(Intent("android.settings.ZEN_MODE_SETTINGS"), Intent(Settings.ACTION_SOUND_SETTINGS))
            )
            HealthFixAction.OPEN_UNUSED_APP_SETTINGS -> {
                val intents = mutableListOf<Intent>()
                try {
                    intents += IntentCompat.createManageUnusedAppRestrictionsIntent(activity, activity.packageName)
                } catch (_: Exception) {
                }
                intents += appDetailsIntent(activity)
                openFirst(activity, intents)
            }
        }
    }

    /**
     * Si la app aún está optimizada, muestra el diálogo nativo "¿Permitir en segundo plano?"
     * (en Samsung la deja en "Sin restricciones"). Si ya está permitido, abre Info de la app.
     */
    fun requestBatteryUnrestricted(activity: Activity) {
        val pm = activity.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val alreadyIgnoring = try {
            pm?.isIgnoringBatteryOptimizations(activity.packageName) ?: false
        } catch (_: Exception) {
            false
        }
        val intents = mutableListOf<Intent>()
        if (!alreadyIgnoring) {
            intents += Intent(
                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:${activity.packageName}")
            )
        }
        intents += appDetailsIntent(activity)
        openFirst(activity, intents)
    }

    fun openSamsungDeviceCareBattery(activity: Activity) {
        val intents = SAMSUNG_BATTERY_COMPONENTS.map { Intent().setComponent(it) } + appDetailsIntent(activity)
        openFirst(activity, intents)
    }

    fun openTtsSettings(activity: Activity) {
        openFirst(activity, listOf(Intent("com.android.settings.TTS_SETTINGS"), Intent(Settings.ACTION_SETTINGS)))
    }

    fun openAppDetails(activity: Activity) {
        openFirst(activity, listOf(appDetailsIntent(activity)))
    }

    private fun openGoogleTtsInStore(activity: Activity) {
        val pkg = AndroidDeviceHealthProbe.GOOGLE_TTS_PACKAGE
        openFirst(
            activity,
            listOf(
                Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=$pkg")),
                Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=$pkg"))
            )
        )
    }

    private fun appDetailsIntent(activity: Activity): Intent =
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", activity.packageName, null))

    private fun openFirst(activity: Activity, intents: List<Intent>) {
        for (intent in intents) {
            try {
                activity.startActivity(intent)
                return
            } catch (e: Exception) {
                Log.d(TAG, "Intent no disponible (${intent.action ?: intent.component}): ${e.message}")
            }
        }
        try {
            activity.startActivity(Intent(Settings.ACTION_SETTINGS))
        } catch (_: Exception) {
        }
    }
}
