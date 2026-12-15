const { withMainApplication } = require("expo/config-plugins");

const ANCHOR = "    super.onCreate()";
const MODULE_OPTION_MARKER =
  "com.oney.WebRTCModule.WebRTCModuleOptions.getInstance().audioDeviceModule";
const ENHANCED_MARKER = ".setUseHardwareAcousticEchoCanceler(false)";

const BASE_BUILDER_SNIPPET = `      org.webrtc.audio.JavaAudioDeviceModule.builder(this)
        .setAudioAttributes(voiceAudio).createAudioDeviceModule()`;

const ENHANCED_BUILDER_SNIPPET = `      // Hardware AEC/NS on Android Audio HALs only tracks USAGE_VOICE_COMMUNICATION
      // playback, and leaving HW AEC enabled disables WebRTC's software AEC3.
      // Disable both HW effects so WebRTC's software AEC3 + NS cancel USAGE_MEDIA
      // speaker echo cleanly while keeping OS headset/Bluetooth routing without
      // BLUETOOTH_CONNECT, and enable low-latency AudioTrack output for tight AEC delay tracking.
      org.webrtc.audio.JavaAudioDeviceModule.builder(this)
        .setAudioAttributes(voiceAudio)
        .setUseHardwareAcousticEchoCanceler(false)
        .setUseHardwareNoiseSuppressor(false)
        .setUseLowLatency(true)
        .setEnableVolumeLogger(false)
        .createAudioDeviceModule()`;

const FULL_SNIPPET = `    val voiceAudio = android.media.AudioAttributes.Builder()
      .setUsage(android.media.AudioAttributes.USAGE_MEDIA)
      .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SPEECH)
      .build()
    ${MODULE_OPTION_MARKER} =
${ENHANCED_BUILDER_SNIPPET}
`;

/**
 * Transforms Android `MainApplication.kt` so WebRTC's `JavaAudioDeviceModule` uses
 * software AEC3 + NS + low-latency playback with `USAGE_MEDIA` + `CONTENT_TYPE_SPEECH`.
 * Works whether this plugin runs before `with-voice.cjs` (Expo LIFO mod order) or upgrades
 * a `MainApplication.kt` already patched by `with-voice.cjs`.
 */
function transformMainApplication(contents) {
  if (contents.includes(ENHANCED_MARKER)) {
    return contents;
  }
  if (contents.includes(BASE_BUILDER_SNIPPET)) {
    return contents.replace(BASE_BUILDER_SNIPPET, ENHANCED_BUILDER_SNIPPET);
  }
  if (contents.includes(MODULE_OPTION_MARKER)) {
    throw new Error("AndroidVoiceAudio: unrecognized JavaAudioDeviceModule configuration");
  }
  if (!contents.includes(ANCHOR)) {
    throw new Error("AndroidVoiceAudio: missing MainApplication anchor");
  }
  return contents.replace(ANCHOR, ANCHOR + "\n" + FULL_SNIPPET);
}

// Android-only plugin kept separate from `with-voice.cjs` so the iOS native fingerprint stays byte-identical.
function withAndroidVoiceAudio(config) {
  return withMainApplication(config, (next) => {
    next.modResults.contents = transformMainApplication(next.modResults.contents);
    return next;
  });
}

withAndroidVoiceAudio.transformMainApplication = transformMainApplication;

module.exports = withAndroidVoiceAudio;
