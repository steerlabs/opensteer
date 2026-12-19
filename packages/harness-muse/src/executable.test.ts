import type { CommandProbes } from "@opensteer/shared/command";
import { describe, expect, it } from "vitest";
import {
  defaultLocalMuseExecutable,
  installedMuseExecutable,
  resolveMuseExecutable,
} from "./executable.js";

function fakeProbes(executables: readonly string[]): CommandProbes {
  const allowed = new Set(executables);
  return {
    isExecutable: (candidate) => allowed.has(candidate),
    isExecutionAlias: () => false,
    isFile: (candidate) => allowed.has(candidate),
    readStart: () => undefined,
  };
}

describe("Muse executable resolution", () => {
  const home = "/Users/tester";
  const localBin = defaultLocalMuseExecutable(home);

  it("returns bare muse on Windows", () => {
    expect(installedMuseExecutable("win32")).toBe("muse");
  });

  it("finds muse on PATH on POSIX even when ~/.local/bin/muse does not exist", () => {
    const probes = fakeProbes(["/opt/homebrew/bin/muse"]);
    expect(
      installedMuseExecutable("darwin", {
        environment: { HOME: home, PATH: "/opt/homebrew/bin:/usr/bin" },
        home,
        probes,
      }),
    ).toBe("/opt/homebrew/bin/muse");
  });

  it("falls back to ~/.local/bin/muse on POSIX when PATH does not contain muse", () => {
    const probes = fakeProbes([localBin]);
    expect(
      installedMuseExecutable("linux", {
        environment: { HOME: home, PATH: "/usr/local/bin:/usr/bin" },
        home,
        probes,
      }),
    ).toBe(localBin);
    expect(
      resolveMuseExecutable("muse", {
        cwd: "/tmp",
        environment: { HOME: home, PATH: "/usr/local/bin:/usr/bin" },
        platform: "linux",
        probes,
      }),
    ).toBe(localBin);
  });

  it("falls back to PATH when given the missing default ~/.local/bin/muse path", () => {
    const probes = fakeProbes(["/usr/local/bin/muse"]);
    expect(
      resolveMuseExecutable(localBin, {
        cwd: "/tmp",
        environment: { HOME: home, PATH: "/usr/local/bin:/usr/bin" },
        home,
        platform: "darwin",
        probes,
      }),
    ).toBe("/usr/local/bin/muse");
  });

  it("returns bare muse when uninstalled on POSIX so login-shell PATH can still resolve it later", () => {
    const probes = fakeProbes([]);
    expect(
      installedMuseExecutable("darwin", {
        environment: { HOME: home, PATH: "/usr/bin" },
        home,
        probes,
      }),
    ).toBe("muse");
  });

  it("does not silently redirect an explicit missing custom executable path", () => {
    const probes = fakeProbes(["/opt/homebrew/bin/muse", localBin]);
    expect(
      resolveMuseExecutable("/custom/missing/muse", {
        cwd: "/tmp",
        environment: { HOME: home, PATH: "/opt/homebrew/bin" },
        home,
        platform: "darwin",
        probes,
      }),
    ).toBe("/custom/missing/muse");
  });
});
