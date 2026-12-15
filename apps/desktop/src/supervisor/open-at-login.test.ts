import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hiddenDesktopLaunchArgument,
  linuxAutostartPath,
  openAtLoginChoiceFileStore,
  OpenAtLoginPolicy,
  OpenAtLoginService,
  shouldOpenDesktopWindowAtLaunch,
  type OpenAtLoginChoiceStore,
  type OpenAtLoginRecord,
} from "./open-at-login.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("OpenAtLoginService", () => {
  it("uses an explicit hidden launch argument on Windows", async () => {
    const setLoginItemSettings = vi.fn();
    const service = openAtLoginService(
      "win32",
      "C:\\Opensteer\\Opensteer.exe",
      setLoginItemSettings,
    );

    await service.sync(true);
    await service.sync(false);

    expect(setLoginItemSettings.mock.calls).toEqual([
      [
        {
          args: [hiddenDesktopLaunchArgument],
          openAtLogin: true,
        },
      ],
      [{ args: [], openAtLogin: false }],
    ]);
  });

  it("writes and removes the XDG autostart entry on Linux", async () => {
    const directory = await temporaryDirectory();
    const configDirectory = path.join(directory, "xdg");
    const executable = path.join(directory, "Open Steer", "opensteer");
    const setLoginItemSettings = vi.fn();
    const service = new OpenAtLoginService({
      applicationName: "Opensteer",
      environment: { XDG_CONFIG_HOME: configDirectory },
      executablePath: executable,
      getLoginItemSettings: noLoginItem,
      homeDirectory: directory,
      packaged: true,
      platform: "linux",
      setLoginItemSettings,
    });

    await service.sync(true);
    const filePath = linuxAutostartPath({ XDG_CONFIG_HOME: configDirectory }, directory);
    await expect(readFile(filePath, "utf8")).resolves.toContain(
      `Exec="${executable}" ${hiddenDesktopLaunchArgument}`,
    );
    expect(setLoginItemSettings).not.toHaveBeenCalled();

    await service.sync(false);
    await expect(readFile(filePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not touch login startup state from an unpackaged build", async () => {
    const setLoginItemSettings = vi.fn();
    const replaceFile = vi.fn(async () => undefined);
    const service = new OpenAtLoginService({
      applicationName: "Opensteer",
      environment: {},
      executablePath: "/Applications/Opensteer.app",
      getLoginItemSettings: noLoginItem,
      homeDirectory: "/Users/test",
      packaged: false,
      platform: "linux",
      replaceFile,
      setLoginItemSettings,
    });

    await service.sync(true);
    await service.sync(false);

    expect(replaceFile).not.toHaveBeenCalled();
    expect(setLoginItemSettings).not.toHaveBeenCalled();
  });

  it("starts the AppImage file at login, not the executable inside its mount", async () => {
    const directory = await temporaryDirectory();
    const appImage = path.join(directory, "Apps", "Opensteer.AppImage");
    const service = new OpenAtLoginService({
      applicationName: "Opensteer",
      appImagePath: appImage,
      environment: {},
      executablePath: "/tmp/.mount_OpensteXYZ/opensteer",
      getLoginItemSettings: noLoginItem,
      homeDirectory: directory,
      packaged: true,
      platform: "linux",
      setLoginItemSettings: vi.fn(),
    });

    await service.sync(true);

    await expect(readFile(linuxAutostartPath({}, directory), "utf8")).resolves.toContain(
      `Exec="${appImage}" ${hiddenDesktopLaunchArgument}`,
    );
  });

  it("opens a window only for an ordinary launch", () => {
    expect(shouldOpenDesktopWindowAtLaunch({ arguments: [], wasOpenedAtLogin: false })).toBe(true);
    expect(
      shouldOpenDesktopWindowAtLaunch({
        arguments: [hiddenDesktopLaunchArgument],
        wasOpenedAtLogin: false,
      }),
    ).toBe(false);
    expect(shouldOpenDesktopWindowAtLaunch({ arguments: [], wasOpenedAtLogin: true })).toBe(false);
  });
});

describe("OpenAtLoginService.systemEnabled", () => {
  function service(input: {
    platform: NodeJS.Platform;
    packaged?: boolean;
    state?: { openAtLogin: boolean; executableWillLaunchAtLogin: boolean };
    readFile?: (file: string) => string;
  }) {
    const getLoginItemSettings = vi.fn(
      (_options?: { readonly path?: string; readonly args?: string[] }) =>
        input.state ?? noLoginItem(),
    );
    const value = new OpenAtLoginService({
      applicationName: "Opensteer",
      environment: { XDG_CONFIG_HOME: "/home/test/.config" },
      executablePath: "C:\\Opensteer\\Opensteer.exe",
      getLoginItemSettings,
      homeDirectory: "/home/test",
      packaged: input.packaged ?? true,
      platform: input.platform,
      ...(input.readFile ? { readFile: input.readFile } : {}),
      setLoginItemSettings: vi.fn(),
    });
    return { getLoginItemSettings, value };
  }

  it("reads macOS's login item exactly as before, with no arguments", () => {
    const { getLoginItemSettings, value } = service({
      platform: "darwin",
      state: { openAtLogin: true, executableWillLaunchAtLogin: false },
    });
    expect(value.systemEnabled()).toBe(true);
    expect(getLoginItemSettings.mock.calls).toEqual([[]]);
  });

  it("reads whether Windows will start this executable, honoring Startup apps", () => {
    const { getLoginItemSettings, value } = service({
      platform: "win32",
      // Registered, but the person turned it off in Task Manager.
      state: { openAtLogin: true, executableWillLaunchAtLogin: false },
    });
    expect(value.systemEnabled()).toBe(false);
    expect(getLoginItemSettings.mock.calls).toEqual([
      [{ path: "C:\\Opensteer\\Opensteer.exe", args: [hiddenDesktopLaunchArgument] }],
    ]);
  });

  it.each([
    ["an entry", "[Desktop Entry]\nX-GNOME-Autostart-enabled=true\n", true],
    ["a hidden entry", "[Desktop Entry]\nHidden=true\n", false],
    ["an entry GNOME turned off", "[Desktop Entry]\nX-GNOME-Autostart-enabled=false\n", false],
  ])("reads %s in the Linux autostart directory", (_name, entry, enabled) => {
    const read: string[] = [];
    const { getLoginItemSettings, value } = service({
      platform: "linux",
      readFile: (file) => {
        read.push(file);
        return entry;
      },
    });
    expect(value.systemEnabled()).toBe(enabled);
    expect(read).toEqual([
      linuxAutostartPath({ XDG_CONFIG_HOME: "/home/test/.config" }, "/home/test"),
    ]);
    expect(getLoginItemSettings).not.toHaveBeenCalled();
  });

  it("reads a missing Linux autostart entry as off, and an unreadable one as unknown", () => {
    const failing = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    expect(service({ platform: "linux", readFile: failing("ENOENT") }).value.systemEnabled()).toBe(
      false,
    );
    expect(service({ platform: "linux", readFile: failing("EACCES") }).value.systemEnabled()).toBe(
      null,
    );
  });

  it.each(["darwin", "win32", "linux"] as const)(
    "cannot tell from an unpackaged build on %s",
    (platform) => {
      const { getLoginItemSettings, value } = service({
        platform,
        packaged: false,
        readFile: () => "[Desktop Entry]\n",
      });
      expect(value.systemEnabled()).toBeNull();
      expect(getLoginItemSettings).not.toHaveBeenCalled();
    },
  );
});

function openAtLoginService(
  platform: NodeJS.Platform,
  executablePath: string,
  setLoginItemSettings: (settings: {
    readonly args?: string[];
    readonly openAtLogin: boolean;
  }) => void,
): OpenAtLoginService {
  return new OpenAtLoginService({
    applicationName: "Opensteer",
    environment: {},
    executablePath,
    getLoginItemSettings: noLoginItem,
    homeDirectory: "/Users/test",
    packaged: true,
    platform,
    setLoginItemSettings,
  });
}

function noLoginItem() {
  return { openAtLogin: false, executableWillLaunchAtLogin: false };
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "opensteer-open-at-login-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("OpenAtLoginPolicy", () => {
  const home = { hostsHome: true, enrolledRunners: false };
  const nothing = { hostsHome: false, enrolledRunners: false };
  function policy(input: { system?: { enabled: boolean | null }; saved?: unknown } = {}) {
    const system = input.system ?? { enabled: false };
    const synced: boolean[] = [];
    let saved: OpenAtLoginRecord | null = null;
    const choices: OpenAtLoginChoiceStore = {
      load: async () => saved,
      save: async (record) => {
        saved = record;
      },
    };
    const value = new OpenAtLoginPolicy({
      service: {
        sync: async (enabled) => {
          synced.push(enabled);
          system.enabled = enabled;
        },
      },
      choices,
      systemEnabled: () => system.enabled,
    });
    return { synced, system, value, saved: () => saved };
  }

  it("opens at login when this Mac hosts a Home or lends itself to one", async () => {
    const { synced, value } = policy();
    await value.sync(home);
    await value.sync(nothing);
    expect(synced).toEqual([true, false]);
  });

  it("shows what macOS will do, and that a Mac with nothing to open for has no switch", async () => {
    const { value } = policy();
    await expect(value.effective(nothing)).resolves.toEqual({ on: false, available: false });
    await value.sync(home);
    await expect(value.effective(home)).resolves.toEqual({ on: true, available: true });
  });

  it("never undoes System Settings, either way, until what Opensteer wants changes", async () => {
    const { synced, system, value } = policy();
    await value.sync(home);
    system.enabled = false;
    await value.sync(home);
    await expect(value.effective(home)).resolves.toMatchObject({ on: false });
    system.enabled = true;
    await value.sync(home);
    await expect(value.effective(home)).resolves.toMatchObject({ on: true });
    expect(synced).toEqual([true]);
  });

  it("keeps a login item the person disabled in System Settings through losing and regaining a Home", async () => {
    const { synced, system, value } = policy();
    await value.sync(home);
    system.enabled = false;
    await value.sync(nothing);
    await value.sync(home);
    expect(synced).toEqual([true]);
    await expect(value.effective(home)).resolves.toMatchObject({ on: false });
    // The person's own switch here still turns it back on.
    await value.choose(true, home);
    expect(synced).toEqual([true, true]);
  });

  it("keeps an item the person disabled before upgrading", async () => {
    const { synced, value } = policy({ system: { enabled: false } });
    await value.sync({ hostsHome: true, enrolledRunners: true });
    expect(synced).toEqual([]);
  });

  it("lets the person turn it off and on again", async () => {
    const { synced, value } = policy({ system: { enabled: null } });
    await value.choose(false, home);
    await value.sync(home);
    await expect(value.effective(home)).resolves.toMatchObject({ on: false });
    await value.choose(true, home);
    await value.sync(home);
    expect(synced).toEqual([false, true]);
  });

  it("reads its own record, and a previous build's choice as what that build registered", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "open-at-login-choice-"));
    temporaryDirectories.push(directory);
    const file = path.join(directory, "open-at-login.json");
    const store = openAtLoginChoiceFileStore(file);
    await expect(store.load(home)).resolves.toBeNull();
    await writeFile(file, JSON.stringify({ turnedOff: true, applied: true }));
    await expect(store.load(home)).resolves.toEqual({
      version: 2,
      choice: "off",
      registered: true,
    });
    await store.save({ version: 2, choice: null, registered: false });
    await expect(store.load(home)).resolves.toEqual({
      version: 2,
      choice: null,
      registered: false,
    });
  });
});
