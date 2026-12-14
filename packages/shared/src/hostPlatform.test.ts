import { describe, expect, it, vi } from "vitest";
import { defaultHostPlatform, hostOs } from "./hostPlatform.js";

describe("defaultHostPlatform", () => {
  it("names each desktop OS and calls the rest unsupported", () => {
    expect(hostOs("darwin")).toBe("macos");
    expect(hostOs("win32")).toBe("windows");
    expect(hostOs("linux")).toBe("linux");
    expect(hostOs("freebsd")).toBe("unsupported");
  });

  it("reads no Linux facts on macOS or Windows, even from an AppImage-looking environment", () => {
    const readFile = vi.fn(() => "deb");
    const glibcVersion = vi.fn(() => "2.39");
    for (const [platform, os] of [
      ["darwin", "macos"],
      ["win32", "windows"],
    ] as const) {
      expect(
        defaultHostPlatform({
          platform,
          arch: "arm64",
          env: { APPIMAGE: "/home/zoe/Opensteer.AppImage" },
          resourcesPath: "/Applications/Opensteer.app/Contents/Resources",
          readFile,
          glibcVersion,
        }),
      ).toEqual({ os, platform, arch: "arm64", linuxLibc: null, appImage: null, packaging: null });
    }
    expect(readFile).not.toHaveBeenCalled();
    expect(glibcVersion).not.toHaveBeenCalled();
  });

  it("knows an AppImage by its own path, whatever package type the image carries", () => {
    const readFile = vi.fn(() => "deb");
    expect(
      defaultHostPlatform({
        platform: "linux",
        arch: "x64",
        env: { APPIMAGE: " /home/zoe/Applications/Opensteer.AppImage " },
        resourcesPath: "/tmp/.mount_OpensXYZ/resources",
        readFile,
        glibcVersion: () => "2.39",
      }),
    ).toEqual({
      os: "linux",
      platform: "linux",
      arch: "x64",
      linuxLibc: "glibc",
      appImage: "/home/zoe/Applications/Opensteer.AppImage",
      packaging: "appimage",
    });
    expect(readFile).not.toHaveBeenCalled();
  });

  it("reads a distribution package's type from resources/package-type", () => {
    const linux = (
      type: string | Error,
      resourcesPath: string | null = "/opt/Opensteer/resources",
    ) =>
      defaultHostPlatform({
        platform: "linux",
        arch: "x64",
        env: {},
        resourcesPath,
        readFile: (file) => {
          expect(file).toBe("/opt/Opensteer/resources/package-type");
          if (type instanceof Error) throw type;
          return type;
        },
        glibcVersion: () => undefined,
      });
    expect(linux("deb\n")).toMatchObject({ packaging: "deb", appImage: null, linuxLibc: "musl" });
    expect(linux("rpm").packaging).toBe("rpm");
    expect(linux("pacman").packaging).toBe("pacman");
    expect(linux("snap").packaging).toBeNull();
    expect(linux(new Error("ENOENT")).packaging).toBeNull();
    // A source run has no resources directory of its own.
    expect(linux("deb", null).packaging).toBeNull();
  });

  it("ignores an APPIMAGE that is not an absolute path", () => {
    expect(
      defaultHostPlatform({
        platform: "linux",
        env: { APPIMAGE: "Opensteer.AppImage" },
        glibcVersion: () => "2.39",
      }),
    ).toMatchObject({ appImage: null, packaging: null });
  });

  it("describes the running process by default", () => {
    const host = defaultHostPlatform();
    expect(host.platform).toBe(process.platform);
    expect(host.arch).toBe(process.arch);
    expect(host.os).toBe(hostOs(process.platform));
  });
});
