plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "tools.lars.wgo.example"
    compileSdk = 35

    defaultConfig {
        applicationId = "tools.lars.wgo.example"
        minSdk = 23
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"
        // ./gradlew :example:installDebug -Pwgo.writeKey=wk_… -Pwgo.endpoint=https://wgo.example.com
        // The default endpoint is the host machine as seen from the emulator.
        buildConfigField("String", "WGO_WRITE_KEY", "\"${providers.gradleProperty("wgo.writeKey").getOrElse("wk_example")}\"")
        buildConfigField("String", "WGO_ENDPOINT", "\"${providers.gradleProperty("wgo.endpoint").getOrElse("http://10.0.2.2:8787")}\"")
        // "your API", for the failed-request button: any URL that answers with an error status
        buildConfigField("String", "API_URL", "\"${providers.gradleProperty("wgo.apiUrl").getOrElse("https://httpbin.org/status/503")}\"")
    }

    buildTypes {
        release {
            // minified like a real app's release build, to check the SDK survives R8
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures {
        compose = true
        buildConfig = true
    }
}

dependencies {
    implementation(project(":wgo"))
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation(platform("androidx.compose:compose-bom:2024.12.01"))
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
