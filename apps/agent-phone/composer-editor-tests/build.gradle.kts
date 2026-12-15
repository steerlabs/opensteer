plugins { kotlin("jvm") }
layout.buildDirectory = rootProject.layout.buildDirectory.dir("composer-editor-tests")
kotlin { jvmToolchain(21) }

sourceSets {
    main {
        kotlin.srcDir("../../mobile/modules/composer-editor/android/src/main/java")
        kotlin.include("**/ComposerDocument.kt")
    }
    test { kotlin.srcDir("../../mobile/modules/composer-editor/android/src/test/java") }
}
dependencies { testImplementation(libs.junit) }
