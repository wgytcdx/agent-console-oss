plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}
android {
    namespace = "local.agentconsole"
    compileSdk = 35
    defaultConfig {
        applicationId = "local.agentconsole"
        minSdk = 26
        targetSdk = 35
        versionCode = 60
        versionName = "0.13.6"
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["allowCleartextTraffic"] = "true"
        }
        getByName("release") {
            manifestPlaceholders["allowCleartextTraffic"] = "false"
        }
    }
    buildFeatures { compose = true; buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}
dependencies {
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation(platform("androidx.compose:compose-bom:2024.10.01"))
    implementation("androidx.compose.material3:material3")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // The pinned Gradle distribution supplies the JVM test runner and JSON fixtures.
    testImplementation(fileTree(checkNotNull(gradle.gradleHomeDir).resolve("lib")) {
        include("junit-*.jar", "hamcrest-core-*.jar", "gson-*.jar")
    })
}
