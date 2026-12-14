import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  desktopEntryExecArgument,
  linuxApplicationsDirectory,
  renderAppImageDesktopEntry,
  writeAppImageDesktopEntry,
} from "./desktop-entry.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("desktopEntryExecArgument", () => {
  it("quotes a path, escaping what a launcher would read", () => {
    expect(desktopEntryExecArgument("/opt/Open Steer/opensteer")).toBe(
      '"/opt/Open Steer/opensteer"',
    );
    expect(desktopEntryExecArgument('/a/$HOME`x`"q"/100%')).toBe(
      String.raw`"/a/\\$HOME\\` + "`x" + String.raw`\\` + "`" + String.raw`\\"q\\"/100%%"`,
    );
    expect(desktopEntryExecArgument(String.raw`/a\b`)).toBe(String.raw`"/a\\\\b"`);
  });
});

describe("linuxApplicationsDirectory", () => {
  it("is XDG_DATA_HOME's when absolute, else ~/.local/share's", () => {
    expect(linuxApplicationsDirectory({ XDG_DATA_HOME: "/data" }, "/home/ada")).toBe(
      "/data/applications",
    );
    expect(linuxApplicationsDirectory({ XDG_DATA_HOME: "relative" }, "/home/ada")).toBe(
      "/home/ada/.local/share/applications",
    );
    expect(linuxApplicationsDirectory({}, "/home/ada")).toBe("/home/ada/.local/share/applications");
  });
});

describe("the AppImage's link handler", () => {
  const input = {
    name: "Opensteer",
    appImage: "/home/ada/Apps/Opensteer.AppImage",
    schemes: ["opensteer", "opensteer-dev"],
  };

  it("opens Opensteer's own links in the AppImage, hidden from menus", () => {
    expect(renderAppImageDesktopEntry(input)).toBe(
      [
        "[Desktop Entry]",
        "Type=Application",
        "Name=Opensteer",
        'Exec="/home/ada/Apps/Opensteer.AppImage" %U',
        "Terminal=false",
        "NoDisplay=true",
        "MimeType=x-scheme-handler/opensteer;x-scheme-handler/opensteer-dev;",
        "",
      ].join("\n"),
    );
  });

  it("writes the entry only when it says something new", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "opensteer-desktop-entry-"));
    directories.push(home);
    const applicationsDirectory = path.join(home, "applications");
    const file = path.join(applicationsDirectory, "opensteer.desktop");
    const write = (appImage: string) =>
      writeAppImageDesktopEntry({
        ...input,
        appImage,
        applicationsDirectory,
        entryName: "opensteer",
      });

    expect(write(input.appImage)).toBe(true);
    expect(await readFile(file, "utf8")).toBe(renderAppImageDesktopEntry(input));
    expect((await stat(file)).mode & 0o777).toBe(0o644);
    expect(write(input.appImage)).toBe(false);

    // The person moved the AppImage.
    expect(write("/home/ada/Opensteer.AppImage")).toBe(true);
    await expect(readFile(file, "utf8")).resolves.toContain('Exec="/home/ada/Opensteer.AppImage"');

    await writeFile(file, "[Desktop Entry]\n");
    expect(write(input.appImage)).toBe(true);
  });
});
