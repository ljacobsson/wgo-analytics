# The SDK reads its own classes by name only for the optional Compose and OkHttp integrations.
-keep class tools.lars.wgo.sdk.** { public *; }
-dontwarn okhttp3.**
-dontwarn androidx.compose.**
