plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// The release version comes from the tag (CI passes -PversionName=1.2.3). The
// code is derived from it so it only ever goes up: 1.2.3 → 10203.
val appVersionName = (findProperty("versionName") as String?) ?: "0.1.0"
val appVersionCode = appVersionName.split(".").map { it.toInt() }.let { (major, minor, patch) ->
    require(minor < 100 && patch < 100) { "versionName $appVersionName: minor and patch must stay under 100" }
    major * 10_000 + minor * 100 + patch
}

android {
    namespace = "com.hoppe.bridge"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.hoppe.bridge"
        minSdk = 26
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersionName
    }

    // The release key never sits in the repo or on a dev machine: CI decodes it
    // from the repository's secrets for the build and nothing else. Every update
    // must be signed with the same key, or it won't install over the old app.
    signingConfigs {
        create("release") {
            System.getenv("ANDROID_KEYSTORE_PATH")?.let { path ->
                storeFile = file(path)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        getByName("release") {
            // Without the key (a local check of the release build) it signs with
            // the debug key, which only installs over a debug build.
            signingConfig = if (System.getenv("ANDROID_KEYSTORE_PATH") != null) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
            // Five Kotlin files: nothing worth shrinking, and nothing for R8 to break.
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
}

dependencies {
    implementation("androidx.webkit:webkit:1.18.0")
}
