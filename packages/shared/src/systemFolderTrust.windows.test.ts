import { execFileSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SystemFolder } from "./systemFolder.js";
import { systemFolderPlace, systemFolderProblem } from "./systemFolderTrust.js";
import { windowsSystem32Path } from "./windowsSystem.js";

afterEach(() => vi.unstubAllEnvs());
const entry = async (path: string) => ({ path, info: await lstat(path, { bigint: true }) });
const access = async (path: string) =>
  systemFolderPlace().access(await entry(dirname(path)), await entry(path));

it("finds Windows and ProgramData whatever the environment says", async () => {
  const windows = process.env["SystemRoot"]!;
  const expected = join(process.env["ProgramData"]!, "Opensteer", "system");
  vi.stubEnv("ProgramData", tmpdir());
  vi.stubEnv("SystemDrive", "Q:");
  vi.stubEnv("SystemRoot", tmpdir());
  vi.stubEnv("windir", tmpdir());
  const place = systemFolderPlace();
  expect((await place.directory()).toLowerCase()).toBe(expected.toLowerCase());
  const { info } = await entry(windows);
  expect(await place.access({ path: windows, info }, { path: windows, info })).toEqual({
    controlled: true,
    strangers: false,
  });
});

it("reads a folder an administrator controls, and none this user can change", async () => {
  const product = await mkdtemp(join(tmpdir(), "system-folder-"));
  const directory = join(product, "system");
  const icacls = (...args: string[]) =>
    execFileSync(windowsSystem32Path(process.env, "icacls.exe"), args, { stdio: "pipe" });
  const read = () =>
    new SystemFolder({ ...systemFolderPlace(), directory: async () => directory }).read();
  try {
    await mkdir(directory);
    const made = await access(directory);
    expect(made.controlled).toBe(false);
    // Unless the tests themselves run as an administrator, whose folders are the group's.
    const problem = systemFolderProblem.changeable;
    expect(await read()).toEqual({
      kind: "unusable",
      problem,
      ...(made.strangers && { strangers: true }),
    });
    if (made.strangers) return;
    const [administrators, system, users] = ["*S-1-5-32-544", "*S-1-5-18", "*S-1-5-32-545"];
    icacls(product, "/inheritance:r", "/grant", `${administrators}:(OI)(CI)F`);
    icacls(product, "/grant", `${system}:(OI)(CI)F`, "/grant", `${users}:(OI)(CI)RX`);
    expect(await access(directory)).toEqual({ controlled: true, strangers: false });
    expect(await read()).toEqual({ kind: "none" });

    // Copied in, a file takes over the folder's list. Moved in, it keeps the one that it had.
    const settings = join(directory, "settings.json");
    const mine = join(product, "mine.json");
    await writeFile(mine, "{}");
    icacls(mine, "/grant", `${users}:F`);
    await copyFile(mine, settings);
    expect(await read()).toMatchObject({ kind: "files", files: { "settings.json": "{}" } });
    await rename(mine, settings);
    expect(await read()).toEqual({ kind: "unusable", problem });
    icacls(settings, "/reset");
    expect(await read()).toMatchObject({ kind: "files" });
  } finally {
    await rm(product, { recursive: true });
  }
});

it("judges a link by who made it, and not by what it leads to", async () => {
  const product = await mkdtemp(join(tmpdir(), "system-folder-"));
  try {
    const linked = join(product, "system");
    await symlink(process.env["SystemRoot"]!, linked, "junction");
    const [link, directory] = [await access(linked), await access(product)];
    expect(link).toEqual({ controlled: false, strangers: directory.strangers });
  } finally {
    await rm(product, { recursive: true });
  }
});
