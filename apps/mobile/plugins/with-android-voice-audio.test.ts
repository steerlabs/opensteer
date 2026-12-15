import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(new URL("../package.json", import.meta.url));
const withVoice = require("./plugins/with-voice.cjs");
const withAndroidVoiceAudio = require("./plugins/with-android-voice-audio.cjs");

const TEMPLATE = `package com.opensteer.mobile

import android.app.Application

class MainApplication : Application() {
  override fun onCreate() {
    super.onCreate()
  }
}
`;

async function runAndroidMainApplicationMod(
  config: {
    mods?: {
      android?: {
        mainApplication?: (arg: unknown) => Promise<{ modResults: { contents: string } }>;
      };
    };
  },
  contents: string,
): Promise<string> {
  const mod = config.mods?.android?.mainApplication;
  if (!mod) throw new Error("Expected android.mainApplication mod");
  const result = await mod({ modResults: { contents } });
  return result.modResults.contents;
}

describe("with-android-voice-audio plugin", () => {
  it("configures WebRTC software AEC3/NS and low latency when registered after with-voice.cjs", async () => {
    let config: Record<string, unknown> = { name: "opensteer", slug: "opensteer" };
    config = withVoice(config);
    config = withAndroidVoiceAudio(config);

    const output = await runAndroidMainApplicationMod(config, TEMPLATE);
    expect(output).toContain("android.media.AudioAttributes.USAGE_MEDIA");
    expect(output).toContain("android.media.AudioAttributes.CONTENT_TYPE_SPEECH");
    expect(output).toContain(".setUseHardwareAcousticEchoCanceler(false)");
    expect(output).toContain(".setUseHardwareNoiseSuppressor(false)");
    expect(output).toContain(".setUseLowLatency(true)");
    expect(output).toContain(".setEnableVolumeLogger(false)");
    // Must configure audioDeviceModule exactly once even after both plugins run.
    expect(output.match(/WebRTCModuleOptions\.getInstance\(\)\.audioDeviceModule/gu)).toHaveLength(
      1,
    );
    // Repeated prebuild over the output is byte-identical.
    expect(await runAndroidMainApplicationMod(config, output)).toBe(output);
  });

  it("upgrades an existing MainApplication.kt already patched by with-voice.cjs", async () => {
    const voiceOnly = await runAndroidMainApplicationMod(
      withVoice({ name: "opensteer", slug: "opensteer" }),
      TEMPLATE,
    );
    expect(voiceOnly).not.toContain(".setUseHardwareAcousticEchoCanceler(false)");

    const upgraded = withAndroidVoiceAudio.transformMainApplication(voiceOnly);
    expect(upgraded).toContain("android.media.AudioAttributes.USAGE_MEDIA");
    expect(upgraded).toContain(".setUseHardwareAcousticEchoCanceler(false)");
    expect(upgraded).toContain(".setUseHardwareNoiseSuppressor(false)");
    expect(upgraded).toContain(".setUseLowLatency(true)");
    expect(upgraded).toContain(".setEnableVolumeLogger(false)");
    expect(
      upgraded.match(/WebRTCModuleOptions\.getInstance\(\)\.audioDeviceModule/gu),
    ).toHaveLength(1);
    expect(withAndroidVoiceAudio.transformMainApplication(upgraded)).toBe(upgraded);
  });

  it("never attaches an iOS mod so the iOS native fingerprint stays unaffected", () => {
    const config = withAndroidVoiceAudio({ name: "opensteer", slug: "opensteer" });
    expect(config.mods?.ios).toBeUndefined();
    expect(config.mods?.android?.mainApplication).toBeTypeOf("function");
  });

  it("throws clearly when super.onCreate() anchor is missing", () => {
    expect(() =>
      withAndroidVoiceAudio.transformMainApplication("class MainApplication : Application() {}\n"),
    ).toThrow("AndroidVoiceAudio: missing MainApplication anchor");
  });
});
