import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import {
  desktopUpdateFeedName,
  desktopUpdateFeedYaml,
  desktopUpdateInstallers,
  windowsUpdateInstaller,
  writeDesktopUpdateFeed,
} from "./desktop-update-feed.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});
async function releaseDirectory(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "opensteer-update-feed-"));
  roots.push(root);
  for (const [name, contents] of Object.entries(files))
    await writeFile(path.join(root, name), contents);
  return root;
}
function sha512(contents: string): string {
  return createHash("sha512").update(contents).digest("base64");
}

describe("the Windows and Linux update feed", () => {
  it("names each track's feed as electron-updater asks for it", () => {
    expect(desktopUpdateFeedName("win32", "stable")).toBe("latest.yml");
    expect(desktopUpdateFeedName("win32", "beta")).toBe("insider.yml");
    expect(desktopUpdateFeedName("linux", "stable")).toBe("latest-linux.yml");
    expect(desktopUpdateFeedName("linux", "beta")).toBe("insider-linux.yml");
  });

  it("lists exactly the unversioned Windows installer", () => {
    expect(windowsUpdateInstaller).toBe("Opensteer-win-x64-setup.exe");
    expect(
      desktopUpdateInstallers("win32", [
        "Opensteer-win-x64-setup.exe.blockmap",
        "builder-debug.yml",
        "Opensteer-win-x64-setup.exe",
      ]),
    ).toEqual(["Opensteer-win-x64-setup.exe"]);
  });

  it.each([
    [[]],
    // The versioned name electron-builder used before would strand in-place updates.
    [["opensteer-1.2.3-x64-setup.exe"]],
    [["Opensteer-win-arm64-setup.exe"]],
    [["opensteer-win-x64-setup.exe"]],
    // A stale installer beside the new one is ambiguous, whichever extension case it has.
    [["Opensteer-win-x64-setup.exe", "opensteer-1.2.2-x64-setup.exe"]],
    [["Opensteer-win-x64-setup.exe", "Uninstall Opensteer.EXE"]],
  ])("refuses a Windows release directory holding %j", (names) => {
    expect(() => desktopUpdateInstallers("win32", names)).toThrow(
      "A win32 release needs exactly one installer, Opensteer-win-x64-setup.exe.",
    );
  });

  it("keeps listing the Linux AppImage and .deb by extension", () => {
    expect(
      desktopUpdateInstallers("linux", [
        "opensteer_1.2.3_amd64.deb",
        "opensteer-x86_64.AppImage",
        "latest-linux.yml",
      ]),
    ).toEqual(["opensteer-x86_64.AppImage", "opensteer_1.2.3_amd64.deb"]);
    expect(() => desktopUpdateInstallers("linux", ["opensteer-x86_64.AppImage"])).toThrow(
      "A linux release needs exactly one .deb installer.",
    );
    // A Windows installer means nothing to a Linux feed.
    expect(() => desktopUpdateInstallers("linux", ["Opensteer-win-x64-setup.exe"])).toThrow(
      "A linux release needs exactly one .AppImage installer.",
    );
  });

  it("writes the Windows feed for the installer's exact bytes", async () => {
    const installer = "signed installer bytes";
    const directory = await releaseDirectory({
      "Opensteer-win-x64-setup.exe": installer,
      "Opensteer-win-x64-setup.exe.blockmap": "blockmap",
    });
    // electron-builder's unpacked app sits beside the installers.
    await mkdir(path.join(directory, "win-unpacked"));
    await writeFile(path.join(directory, "win-unpacked", "Opensteer.exe"), "app");
    const releaseDate = new Date("2026-12-01T12:00:00.000Z");
    const feed = await writeDesktopUpdateFeed({
      directory,
      operatingSystem: "win32",
      releaseDate,
      track: "beta",
      version: "1.2.3-insider",
    });
    expect(path.basename(feed)).toBe("insider.yml");
    expect(parse(await readFile(feed, "utf8"))).toEqual({
      version: "1.2.3-insider",
      files: [
        { url: "Opensteer-win-x64-setup.exe", sha512: sha512(installer), size: installer.length },
      ],
      path: "Opensteer-win-x64-setup.exe",
      sha512: sha512(installer),
      releaseDate: releaseDate.toISOString(),
    });
  });

  it("writes no Windows feed for a versioned installer", async () => {
    const directory = await releaseDirectory({ "opensteer-1.2.3-x64-setup.exe": "installer" });
    await expect(
      writeDesktopUpdateFeed({
        directory,
        operatingSystem: "win32",
        track: "stable",
        version: "1.2.3",
      }),
    ).rejects.toThrow(/exactly one installer, Opensteer-win-x64-setup\.exe/u);
  });

  it("writes the Linux feed with the AppImage as its primary file", async () => {
    const directory = await releaseDirectory({
      "opensteer-x86_64.AppImage": "appimage",
      "opensteer_1.2.3_amd64.deb": "deb",
    });
    const feed = await writeDesktopUpdateFeed({
      directory,
      operatingSystem: "linux",
      releaseDate: new Date("2026-12-01T12:00:00.000Z"),
      track: "stable",
      version: "1.2.3",
    });
    const parsed = parse(await readFile(feed, "utf8")) as {
      readonly files: readonly { readonly url: string }[];
      readonly path: string;
    };
    expect(path.basename(feed)).toBe("latest-linux.yml");
    expect(parsed.files.map((file) => file.url)).toEqual([
      "opensteer-x86_64.AppImage",
      "opensteer_1.2.3_amd64.deb",
    ]);
    expect(parsed.path).toBe("opensteer-x86_64.AppImage");
  });

  it("quotes every scalar and lists at least one installer", () => {
    const yaml = desktopUpdateFeedYaml(
      "1.2.3",
      [{ url: "Opensteer-win-x64-setup.exe", sha512: "abc==", size: 3 }],
      new Date("2026-12-01T12:00:00.000Z"),
    );
    expect(yaml).toContain('version: "1.2.3"');
    expect(yaml).toContain('path: "Opensteer-win-x64-setup.exe"');
    expect(() => desktopUpdateFeedYaml("1.2.3", [])).toThrow(/at least one installer/u);
  });
});
