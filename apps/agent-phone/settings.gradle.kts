pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "opensteer-agent-phone"

include(":app", ":fixture")

include(":notification-preview-tests")
include(":phone-connection-tests", ":phone-browser-tests", ":remote-text-input-tests")
include(":composer-editor-tests", ":phone-display-tests")
