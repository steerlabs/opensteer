import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HostPlatform } from "@opensteer/shared/hostPlatform";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopEnvironment } from "./desktop-environment.js";
import {
  configureDesktopPlatformBeforeReady,
  mergedDisableFeatures,
  type PreReadyApplication,
} from "./pre-ready.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

function application(switches: Record<string, string> = {}) {
  const values = new Map(Object.entries(switches));
  const app = {
    setAppUserModelId: vi.fn(),
    setDesktopName: vi.fn(),
    commandLine: {
      appendSwitch: vi.fn((name: string, value?: string) => {
        values.set(name, value ?? "");
      }),
      getSwitchValue: vi.fn((name: string) => values.get(name) ?? ""),
      hasSwitch: vi.fn((name: string) => values.has(name)),
    },
  } satisfies PreReadyApplication;
  return { app, values };
}

function host(overrides: Partial<HostPlatform> & Pick<HostPlatform, "os">): HostPlatform {
  return {
    platform: "linux",
    arch: "x64",
    linuxLibc: null,
    appImage: null,
    packaging: null,
    ...overrides,
  };
}

function configure(input: {
  app: PreReadyApplication;
  host: HostPlatform;
  env?: Record<string, string>;
  homeDirectory?: string;
  log?: (event: string, fields: Record<string, unknown>) => void;
}) {
  configureDesktopPlatformBeforeReady({
    application: input.app,
    environment: desktopEnvironment({
      applicationId: "com.opensteer.opensteer",
      packaged: true,
      host: input.host,
    }),
    env: input.env ?? {},
    homeDirectory: input.homeDirectory ?? "/home/ada",
    name: "Opensteer",
    schemes: ["opensteer"],
    log: input.log ?? vi.fn(),
  });
}

describe("configureDesktopPlatformBeforeReady", () => {
  it("does nothing at all on macOS", () => {
    const { app } = application();
    const log = vi.fn();
    configure({ app, host: host({ os: "macos", platform: "darwin" }), log });
    expect(app.setAppUserModelId).not.toHaveBeenCalled();
    expect(app.setDesktopName).not.toHaveBeenCalled();
    expect(app.commandLine.appendSwitch).not.toHaveBeenCalled();
    expect(app.commandLine.getSwitchValue).not.toHaveBeenCalled();
    expect(app.commandLine.hasSwitch).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("gives Windows the installer shortcut's identity, and nothing else", () => {
    const { app } = application();
    configure({ app, host: host({ os: "windows", platform: "win32" }) });
    expect(app.setAppUserModelId).toHaveBeenCalledExactlyOnceWith("com.opensteer.opensteer");
    expect(app.setDesktopName).not.toHaveBeenCalled();
    expect(app.commandLine.appendSwitch).not.toHaveBeenCalled();
  });

  it("names the desktop entry on Linux and keeps the switches set before it", () => {
    const { app, values } = application({ "disable-features": "FedCm" });
    configure({ app, host: host({ os: "linux" }), env: { XDG_CURRENT_DESKTOP: "GNOME" } });
    expect(app.setDesktopName).toHaveBeenCalledExactlyOnceWith("opensteer.desktop");
    expect(app.setAppUserModelId).not.toHaveBeenCalled();
    expect(values.has("password-store")).toBe(false);
    expect(values.get("disable-features")).toBe("FedCm,FontDataServiceLinux");
  });

  it.each([
    ["Hyprland", "gnome-libsecret"],
    ["LXQt", "gnome-libsecret"],
    ["", "gnome-libsecret"],
    ["KDE", undefined],
    ["ubuntu:GNOME", undefined],
  ])(
    "asks for libsecret on a %s desktop only where Chromium picks no keyring",
    (desktop, store) => {
      const { app, values } = application();
      configure({ app, host: host({ os: "linux" }), env: { XDG_CURRENT_DESKTOP: desktop } });
      expect(values.get("password-store")).toBe(store);
    },
  );

  it("keeps a password store the person chose", () => {
    const { app, values } = application({ "password-store": "basic" });
    configure({ app, host: host({ os: "linux" }), env: {} });
    expect(values.get("password-store")).toBe("basic");
  });

  it("writes the AppImage's link handler under its own entry name, leaving the deb entry untouched", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "opensteer-pre-ready-"));
    directories.push(home);
    const debEntry = path.join(home, ".local", "share", "applications", "opensteer.desktop");
    const appImageEntry = path.join(
      home,
      ".local",
      "share",
      "applications",
      "opensteer-appimage.desktop",
    );

    configure({
      app: application().app,
      host: host({ os: "linux", packaging: "deb" }),
      homeDirectory: home,
    });
    await expect(readFile(debEntry, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(appImageEntry, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    configure({
      app: application().app,
      host: host({ os: "linux", appImage: "/home/ada/Opensteer.AppImage", packaging: "appimage" }),
      homeDirectory: home,
    });
    await expect(readFile(debEntry, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(appImageEntry, "utf8")).resolves.toContain(
      'Exec="/home/ada/Opensteer.AppImage" %U',
    );
  });

  it("still starts when the AppImage's link handler cannot be written, and says so", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opensteer-pre-ready-err-"));
    directories.push(dir);
    await writeFile(path.join(dir, ".local"), "");
    const log = vi.fn();
    configure({
      app: application().app,
      host: host({ os: "linux", appImage: "/home/ada/Opensteer.AppImage" }),
      homeDirectory: dir,
      log,
    });
    expect(log).toHaveBeenCalledWith("desktop.linux.desktop-entry-failed", {
      message: expect.any(String),
    });
  });
});

describe("mergedDisableFeatures", () => {
  const commandLine = (switches: Record<string, string>) => ({
    getSwitchValue: (name: string) => switches[name] ?? "",
  });

  it("adds a feature after what is there", () => {
    expect(mergedDisableFeatures(commandLine({}), ["A"])).toBe("A");
    expect(mergedDisableFeatures(commandLine({ "disable-features": "FedCm" }), ["A"])).toBe(
      "FedCm,A",
    );
  });

  it("adds nothing already off, or that the person turned on", () => {
    expect(mergedDisableFeatures(commandLine({ "disable-features": "FedCm,A" }), ["A"])).toBeNull();
    expect(
      mergedDisableFeatures(commandLine({ "enable-features": "*A<Trial:x/y" }), ["A"]),
    ).toBeNull();
  });
});
