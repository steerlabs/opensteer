import type { HostPlatform } from "@opensteer/shared/hostPlatform";
import { describe, expect, it } from "vitest";
import { desktopEnvironment } from "./desktop-environment.js";

function host(os: HostPlatform["os"], platform: NodeJS.Platform): HostPlatform {
  return { os, platform, arch: "arm64", linuxLibc: null, appImage: null, packaging: null };
}

describe("desktopEnvironment", () => {
  it("keeps the Mac's microphone settings link as it was", () => {
    expect(
      desktopEnvironment({
        applicationId: "com.opensteer.opensteer",
        packaged: true,
        host: host("macos", "darwin"),
      }).microphoneSettingsUrl,
    ).toBe("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone");
  });

  it("links Windows' microphone privacy page, and nothing on Linux", () => {
    const environment = (os: HostPlatform["os"], platform: NodeJS.Platform) =>
      desktopEnvironment({ applicationId: "app", packaged: true, host: host(os, platform) });
    expect(environment("windows", "win32").microphoneSettingsUrl).toBe(
      "ms-settings:privacy-microphone",
    );
    expect(environment("linux", "linux").microphoneSettingsUrl).toBeNull();
  });

  it("is the installer shortcut's AppUserModelID when packaged, and its own from source", () => {
    const windows = host("windows", "win32");
    expect(
      desktopEnvironment({
        applicationId: "com.opensteer.opensteer",
        packaged: true,
        host: windows,
      }).appUserModelId,
    ).toBe("com.opensteer.opensteer");
    expect(
      desktopEnvironment({
        applicationId: "com.opensteer.opensteer",
        packaged: false,
        host: windows,
      }).appUserModelId,
    ).toBe("com.opensteer.opensteer.development");
  });

  it("names the deb's desktop entry", () => {
    expect(
      desktopEnvironment({ applicationId: "app", packaged: true, host: host("linux", "linux") })
        .linuxDesktopEntryName,
    ).toBe("opensteer");
  });

  it("reads this computer when given no host", () => {
    const environment = desktopEnvironment({ applicationId: "app", packaged: false });
    expect(environment.host.platform).toBe(process.platform);
    expect(environment.host.arch).toBe(process.arch);
  });
});
