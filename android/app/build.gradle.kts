plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.yg.frankenmix"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.yg.frankenmix"
        minSdk = 29
        targetSdk = 34
        versionCode = 1
        versionName = "1.0.0"
    }

    buildTypes {
        release {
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
}

tasks.register<Exec>("genIcon") {
    workingDir = rootProject.projectDir
    commandLine("python3", "../tools/make_icon.py")
}

tasks.whenTaskAdded {
    if (name == "preBuild") {
        dependsOn("genIcon")
    }
}
