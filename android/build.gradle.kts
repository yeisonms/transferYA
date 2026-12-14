import java.io.FileInputStream
import java.util.Properties

plugins {
    id("com.android.application") version "8.7.2"
    kotlin("android") version "2.0.20"
    id("com.google.gms.google-services") version "4.4.2" apply false
}

// -----------------------------------------------------------------------------
// Credenciales de firma release (NUNCA escritas en el código).
// Prioridad: variables de entorno (CI) > android/keystore.properties (local, ignorado por git).
// Plantilla: android/keystore.properties.example
// -----------------------------------------------------------------------------
val keystoreProps = Properties().apply {
    val propsFile = file("keystore.properties")
    if (propsFile.exists()) FileInputStream(propsFile).use { load(it) }
}

fun signingValue(envName: String, propName: String): String? =
    System.getenv(envName)?.takeIf { it.isNotBlank() }
        ?: keystoreProps.getProperty(propName)?.trim()?.takeIf { it.isNotBlank() }

val releaseStoreFile = file(signingValue("KEYSTORE_FILE", "storeFile") ?: "transferya-release.keystore")
val releaseStorePassword = signingValue("KEYSTORE_PASSWORD", "storePassword")
val releaseKeyAlias = signingValue("KEY_ALIAS", "keyAlias") ?: "transferya-sentinel"
// PKCS12: la clave usa la misma contraseña del almacén salvo que se indique otra
val releaseKeyPassword = signingValue("KEY_PASSWORD", "keyPassword") ?: releaseStorePassword
val hasReleaseSigning = releaseStoreFile.exists() && !releaseStorePassword.isNullOrBlank()

android {
    namespace = "com.transferya.sentinel"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.transferya.sentinel"
        minSdk = 26
        targetSdk = 36
        versionCode = 19
        versionName = "0.5.2"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        create("release") {
            if (hasReleaseSigning) {
                storeFile = releaseStoreFile
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            } else {
                logger.warn(
                    "⚠️ Release SIN FIRMA: falta transferya-release.keystore o la contraseña. " +
                        "Crea android/keystore.properties (ver keystore.properties.example) o define KEYSTORE_PASSWORD."
                )
            }
        }
        debug {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    testOptions {
        unitTests.all {
            it.useJUnitPlatform()
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    implementation("com.google.firebase:firebase-messaging:24.1.0")

    testImplementation(kotlin("test"))
    testImplementation("org.junit.jupiter:junit-jupiter:5.10.2")
    testImplementation("org.xerial:sqlite-jdbc:3.47.1.0")
}

// Activa automáticamente Google Services (FCM Soundbox) en cuanto se agregue google-services.json
if (file("google-services.json").exists()) {
    apply(plugin = "com.google.gms.google-services")
}
