// AGP 9 compiles Kotlin itself; this classpath entry only picks the Kotlin
// version it uses (AGP's own default lags behind).
buildscript {
    repositories {
        mavenCentral()
    }
    dependencies {
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.5.0")
    }
}
plugins {
    id("com.android.application") version "9.5.3" apply false
}
