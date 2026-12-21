plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
    `maven-publish`
}

group = providers.gradleProperty("wgo.group").get()
version = providers.gradleProperty("wgo.version").get()

android {
    namespace = "tools.lars.wgo.sdk"
    compileSdk = 35

    defaultConfig {
        minSdk = 21
        consumerProguardFiles("consumer-rules.pro")
        buildConfigField("String", "VERSION", "\"${version}\"")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    kotlinOptions { jvmTarget = "1.8" }
    buildFeatures {
        buildConfig = true
    }
    publishing {
        singleVariant("release") { withSourcesJar() }
    }
    testOptions { unitTests.isReturnDefaultValues = false }
}

// every public declaration of the library is deliberate (not the tests')
tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
    if (!name.contains("UnitTest")) compilerOptions.freeCompilerArgs.add("-Xexplicit-api=strict")
}

dependencies {
    // Optional integrations: the app brings them. Their code is only loaded when the app has them.
    compileOnly(platform("androidx.compose:compose-bom:2024.12.01"))
    compileOnly("androidx.compose.ui:ui")
    compileOnly("com.squareup.okhttp3:okhttp:4.12.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("com.squareup.okhttp3:okhttp:4.12.0")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
}

publishing {
    publications {
        register<MavenPublication>("release") {
            artifactId = "wgo-android"
            afterEvaluate { from(components["release"]) }
            pom {
                name.set("WGO for Android")
                description.set("Android SDK for WGO analytics: screens, taps, crashes and failed requests from Kotlin apps")
                licenses { license { name.set("MIT") } }
            }
        }
    }
}
