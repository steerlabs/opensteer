plugins { kotlin("jvm") }
layout.buildDirectory = rootProject.layout.buildDirectory.dir("phone-display-tests")
kotlin { jvmToolchain(21) }

val sources = layout.projectDirectory.dir("../../mobile/modules/phone-display/android/src")
sourceSets {
    main {
        kotlin.srcDir(sources.dir("main/java"))
        kotlin.exclude("**/PhoneDisplayModule.kt", "**/PhoneMediaSurfaceView.kt")
    }
    test { kotlin.srcDir(sources.dir("test/java")) }
}
dependencies {
    // MediaLinkClient references MediaCodecList APIs newer than the legacy Maven stubs.
    val sdk = providers.environmentVariable("ANDROID_HOME").orElse(providers.environmentVariable("ANDROID_SDK_ROOT"))
    implementation(files(sdk.map { "$it/platforms/android-37.0/android.jar" }))
    implementation(libs.okhttp)
    testImplementation(libs.junit)
}
