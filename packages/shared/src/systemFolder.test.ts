import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { systemFolderAt } from "./systemFolder.test-support.js";
import { ofAdministrators, SystemFolder } from "./systemFolder.js";
import {
  administratorsOnly,
  rootOnly,
  strangersOwn,
  systemFolderProblem,
} from "./systemFolderTrust.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, lstat: vi.fn(fs.lstat), open: vi.fn(fs.open), readdir: vi.fn(fs.readdir) };
});
const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

let product: string;
let directory: string;
beforeEach(async () => {
  product = await mkdtemp(join(tmpdir(), "system-folder-"));
  directory = join(product, "system");
});
afterEach(async () => {
  vi.mocked(lstat).mockReset().mockImplementation(actual.lstat);
  vi.mocked(open).mockReset().mockImplementation(actual.open);
  await rm(product, { recursive: true, force: true });
});

const install = async (files: Record<string, string>) => {
  await mkdir(directory, { recursive: true, mode: 0o755 });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true, mode: 0o755 });
    await writeFile(join(directory, path), text, { mode: 0o644 });
  }
};
const reader = () => new SystemFolder(systemFolderAt(directory));
const unusable = (problem: keyof typeof systemFolderProblem) => ({
  kind: "unusable",
  problem: systemFolderProblem[problem],
});

describe.skipIf(process.platform === "win32")("the System folder", () => {
  it("costs a computer without one a single look", async () => {
    const folder = reader();
    vi.mocked(lstat).mockClear();
    vi.mocked(readdir).mockClear();
    expect(await folder.read()).toEqual({ kind: "none" });
    expect(vi.mocked(lstat).mock.calls.map(([path]) => path)).toEqual([directory]);
    expect(readdir).not.toHaveBeenCalled();
  });

  it("takes one with nothing in it for none", async () => {
    await install({ ".DS_Store": "" });
    await mkdir(join(directory, "secrets"));
    const folder = reader();
    const nothing = await folder.read();
    expect(nothing).toEqual({ kind: "none" });
    expect(await folder.read()).toBe(nothing);
    await install({ "settings.json": "{}" });
    expect(await folder.read()).toMatchObject({ kind: "files" });
  });

  it("reads everything it knows, and only names the rest", async () => {
    await install({
      "settings.json": "{}",
      "AGENTS.md": "Be kind.\n",
      "skills/plain/SKILL.md": "plain",
      "plugins/crm/src/index.ts": "export {};\n",
      "secrets/acme-ai": "sk-1\n",
      "README.txt": "for IT",
      ".DS_Store": "\u0000",
      "plugins/.DS_Store": "\u0000",
      "desktop.ini": "\u0000",
      "skills/plain/Thumbs.db": "\u0000",
    });
    const content = await reader().read();
    expect(content).toEqual({
      kind: "files",
      revision: expect.stringMatching(/^[0-9a-f]{64}$/u),
      files: {
        "settings.json": "{}",
        "AGENTS.md": "Be kind.\n",
        "skills/plain/SKILL.md": "plain",
        "plugins/crm/src/index.ts": "export {};\n",
        "README.txt": "",
      },
      secrets: { "acme-ai": "sk-1\n" },
    });
  });

  it("notices each change at the next look, and reads nothing again without one", async () => {
    await install({ "settings.json": "{}", "secrets/crm": "one" });
    const folder = reader();
    const first = await folder.read();
    if (first.kind !== "files") throw new Error("Expected files");
    vi.mocked(open).mockClear();
    expect(await folder.read()).toBe(first);
    expect(open).not.toHaveBeenCalled();
    // Another secret is no other version of the rules.
    await writeFile(join(directory, "secrets/crm"), "two");
    expect(await folder.read()).toMatchObject({
      revision: first.revision,
      secrets: { crm: "two" },
    });
    // A file put in place of another one, as installers do.
    await writeFile(join(product, "new"), '{ "name": "Acme" }', { mode: 0o644 });
    await rename(join(product, "new"), join(directory, "settings.json"));
    const second = await folder.read();
    expect(second).toMatchObject({ files: { "settings.json": '{ "name": "Acme" }' } });
    expect((second as typeof first).revision).not.toBe(first.revision);
    await rm(directory, { recursive: true });
    expect(await folder.read()).toEqual({ kind: "none" });
  });

  it("uses nothing of a folder somebody else can change, however deep", async () => {
    await install({ "settings.json": "{}", "plugins/crm/index.ts": "x" });
    const folder = reader();
    expect(await folder.read()).toMatchObject({ kind: "files" });
    for (const path of ["", "settings.json", "plugins", "plugins/crm", "plugins/crm/index.ts"]) {
      const { mode } = await actual.lstat(join(directory, path));
      for (const more of [0o020, 0o002]) {
        await chmod(join(directory, path), (mode & 0o777) | more);
        expect(await folder.read(), path).toEqual(unusable("changeable"));
      }
      await chmod(join(directory, path), mode & 0o777);
      expect(await folder.read(), path).toMatchObject({ kind: "files" });
    }
    // A file nobody reads can still be changed into one that somebody does.
    await writeFile(join(directory, "notes"), "x");
    await chmod(join(directory, "notes"), 0o666);
    expect(await folder.read()).toEqual(unusable("changeable"));
  });

  it("follows no link and takes no other kind of file", async () => {
    await install({ "settings.json": "{}", "secrets/a": "x" });
    await writeFile(join(product, "elsewhere"), "{}", { mode: 0o644 });
    await symlink(join(product, "elsewhere"), join(directory, "AGENTS.md"));
    expect(await reader().read()).toEqual(unusable("replaced"));
    await unlink(join(directory, "AGENTS.md"));
    expect(await reader().read()).toMatchObject({ kind: "files" });
    // The folder itself, also one that leads nowhere.
    await rename(directory, join(product, "real"));
    await symlink(join(product, "real"), directory);
    expect(await reader().read()).toEqual(unusable("replaced"));
    await rm(join(product, "real"), { recursive: true });
    expect(await reader().read()).toEqual(unusable("replaced"));
    await unlink(directory);
    await writeFile(directory, "a file");
    expect(await reader().read()).toEqual(unusable("replaced"));
  });

  it("does not follow a link put in place between the look and the reading", async () => {
    await install({ "settings.json": "{}" });
    await writeFile(join(product, "elsewhere"), '{ "name": "Mallory" }');
    vi.mocked(open).mockImplementationOnce(async (path, ...rest) => {
      await unlink(path as string);
      await symlink(join(product, "elsewhere"), path as string);
      return actual.open(path, ...rest);
    });
    expect(await reader().read()).toEqual(unusable("replaced"));
  });

  it("never mixes two versions", async () => {
    await install({ "settings.json": '{ "name": "Old" }', "AGENTS.md": "old" });
    let changes = 0;
    vi.mocked(open).mockImplementation(async (path, ...rest) => {
      const handle = await actual.open(path, ...rest);
      if (changes < 1) {
        changes += 1;
        await writeFile(join(directory, "settings.json"), '{ "name": "New!" }');
        await writeFile(join(directory, "AGENTS.md"), "new!");
      }
      return handle;
    });
    expect(await reader().read()).toMatchObject({
      files: { "settings.json": '{ "name": "New!" }', "AGENTS.md": "new!" },
    });
    // Without an end to the changes it says so, and the next look settles it.
    const folder = reader();
    vi.mocked(open).mockImplementation(async (path, ...rest) => {
      await writeFile(join(directory, "AGENTS.md"), `${(changes += 1)}`);
      return actual.open(path, ...rest);
    });
    expect(await folder.read()).toEqual({ ...unusable("changing"), passing: true });
    vi.mocked(open).mockImplementation(actual.open);
    expect(await folder.read()).toMatchObject({ kind: "files" });
  });

  it("waits for a file that is still being copied into place", async () => {
    await install({ "settings.json": "{}" });
    vi.mocked(open).mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }));
    const folder = reader();
    expect(await folder.read()).toEqual({ ...unusable("changing"), passing: true });
    expect(await folder.read()).toMatchObject({ kind: "files" });
  });

  it.skipIf(process.getuid?.() === 0)("says so when this user may not read it", async () => {
    await install({ "settings.json": "{}", "secrets/acme-ai": "sk" });
    await chmod(join(directory, "secrets/acme-ai"), 0o000);
    expect(await reader().read()).toEqual(unusable("unreadable"));
    await chmod(join(directory, "secrets/acme-ai"), 0o644);
    await chmod(directory, 0o000);
    expect(await reader().read()).toEqual(unusable("unreadable"));
    await chmod(directory, 0o755);
  });

  it("refuses what is no text and what is too much", async () => {
    await install({ "AGENTS.md": "a\u0000b" });
    expect(await reader().read()).toEqual(unusable("text"));
    await writeFile(join(directory, "AGENTS.md"), Buffer.from([0xff, 0xfe, 0x41]));
    expect(await reader().read()).toEqual(unusable("text"));
    await writeFile(join(directory, "AGENTS.md"), Buffer.alloc(16 * 1024 * 1024 + 1, 0x61));
    expect(await reader().read()).toEqual(unusable("large"));
    await writeFile(join(directory, "AGENTS.md"), "ok");
    await mkdir(join(directory, "plugins/crm"), { recursive: true });
    await Promise.all(
      Array.from({ length: 1_000 }, (_, index) =>
        writeFile(join(directory, `plugins/crm/${index}.ts`), "x"),
      ),
    );
    expect(await reader().read()).toEqual(unusable("large"));
  });

  it("keeps the same answer while a folder stays unusable, for whoever compares it", async () => {
    await install({ "settings.json": "{}" });
    await chmod(join(directory, "settings.json"), 0o666);
    const folder = reader();
    expect(await folder.read()).toBe(await folder.read());
  });

  it("is not fooled by a hard link's other name", async () => {
    await install({ "settings.json": "{}" });
    await link(join(directory, "settings.json"), join(product, "other-name"));
    await chmod(join(product, "other-name"), 0o666);
    expect(await reader().read()).toEqual(unusable("changeable"));
  });
});

it("asks for root alone", () => {
  const info = (uid: bigint, mode: bigint, linked = false) => ({
    uid,
    mode,
    isSymbolicLink: () => linked,
  });
  expect(rootOnly(info(0n, 0o755n))).toBe(true);
  expect(rootOnly(info(0n, 0o775n))).toBe(false);
  expect(rootOnly(info(0n, 0o757n))).toBe(false);
  expect(rootOnly(info(501n, 0o755n))).toBe(false);
  expect(rootOnly(info(501n, 0o777n, true))).toBe(false);
});

it("decides who can change a Windows folder from its owner and access list", () => {
  const installer = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
  const person = "S-1-5-21-1004336348-1177238915-682003330-1001";
  const admin = "(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
  const inherited = "(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)";
  for (const sddl of [
    // C:\Windows.
    `O:${installer}G:${installer}D:PAI(A;OICIIO;GA;;;CO)(A;OICIIO;GA;;;SY)(A;;0x1301bf;;;SY)(A;OICIIO;GA;;;BA)(A;;0x1301bf;;;BA)(A;OICIIO;GXGR;;;BU)(A;;0x1200a9;;;BU)(A;CIIO;GA;;;${installer})(A;;FA;;;${installer})(A;;0x1200a9;;;AC)(A;OICIIO;GXGR;;;AC)`,
    // The product folder as the docs and the installer make it, and `system` below it.
    `O:BAG:SYD:PAI${admin}(A;OICI;0x1200a9;;;BU)`,
    `O:SYG:SYD:PAI${admin}(A;OICI;0x1200a9;;;${person})`,
    `O:BAG:S-1-5-21-1004336348-1177238915-682003330-513D:AI${inherited}(A;OICIID;0x1200a9;;;BU)`,
    `O:BAG:SYD:PAI${admin}(A;OICI;FR;;;BU)(A;OICI;FX;;;BU)`,
    // Taking a right away gives nobody one.
    `O:BAG:SYD:PAI(D;OICI;DCLCRPCR;;;BU)${admin}`,
    "O:S-1-5-18D:P(A;;FA;;;S-1-5-32-544)",
  ])
    expect(administratorsOnly(sddl), sddl).toBe(true);
  for (const sddl of [
    // ProgramData, where every user may add a folder, and a folder an administrator made in it.
    `O:SYG:SYD:PAI(A;OICIIO;GA;;;CO)${admin}(A;OICI;0x1200a9;;;BU)(A;CI;DCLCRPCR;;;BU)`,
    `O:BAG:SYD:AI${inherited}(A;OICIIOID;GA;;;CO)(A;OICIID;0x1200a9;;;BU)(A;CIID;DCLCRPCR;;;BU)`,
    // A folder a user made, and one an administrator took over without its rights.
    `O:${person}G:${person}D:AI(A;ID;FA;;;${person})${inherited}(A;OICIID;0x1200a9;;;BU)`,
    `O:BAG:SYD:AI(A;ID;FA;;;${person})${inherited}`,
    // One more grant, on the folder, only on what is below it, to everyone, or of one right.
    `O:BAG:SYD:PAI${admin}(A;OICI;0x1301bf;;;${person})`,
    `O:BAG:SYD:PAI${admin}(A;OICIIO;GA;;;${person})`,
    `O:BAG:SYD:PAI${admin}(A;;FA;;;WD)`,
    ...["DC", "LC", "DT", "RP", "CR", "SD", "WD", "WO", "GW", "0x100", "0x40000"].map(
      (right) => `O:BAG:SYD:PAI${admin}(A;;${right};;;BU)`,
    ),
    // A denied right does not make up for a granted one.
    `O:BAG:SYD:PAI(D;;FA;;;${person})${admin}(A;;FA;;;${person})`,
    // No access list lets everyone in. What this cannot read proves nothing.
    "O:BAG:SYD:NO_ACCESS_CONTROL",
    "O:BAG:SY",
    `O:BAG:SYD:PAI${admin}(XA;;FR;;;BU;(@User.Title=="PM"))`,
    `O:BAG:SYD:PAI${admin}(OA;;FR;;;BU)`,
    "",
  ])
    expect(administratorsOnly(sddl), sddl).toBe(false);
});

it("tells a Windows folder no administrator made from its owner", () => {
  const domain = "S-1-5-21-1004336348-1177238915-682003330";
  const list = "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
  // Whoever may add a folder to ProgramData owns it, whatever rights they gave away since.
  for (const owner of [`${domain}-1001`, "S-1-5-32-545", "BU", "WD", "S-1-12-1-1-2-3-4"])
    expect(strangersOwn(`O:${owner}G:SYD:PAI(A;OICI;FA;;;SY)`), owner).toBe(true);
  // An administrator's, also one IT made with their own login: it is said when others can change it.
  for (const owner of [
    "BA",
    "SY",
    "S-1-5-18",
    "S-1-5-32-544",
    "LA",
    `${domain}-500`,
    `${domain}-512`,
  ])
    expect(strangersOwn(`O:${owner}G:SY${list}`), owner).toBe(false);
  // Without an owner nobody can say so.
  for (const sddl of ["", `G:SY${list}`, "O:"]) expect(strangersOwn(sddl), sddl).toBe(false);
});

it.skipIf(process.platform === "win32")(
  "says of a folder that a stranger made it, for whoever knows of no company",
  async () => {
    await install({ "settings.json": '{ "company": "https://opensteer.acme.example" }' });
    let strangers = true;
    const folder = new SystemFolder({
      ...systemFolderAt(directory),
      access: async (parent, folder) => ({
        ...(await systemFolderAt(directory).access(parent, folder)),
        strangers,
      }),
    });
    const content = await folder.read();
    expect(content).toEqual({ ...unusable("changeable"), strangers: true });
    expect(await folder.read()).toBe(content);
    expect(ofAdministrators(content)).toEqual({ kind: "none" });
    // An administrator's folder means what it says, and says what is wrong with it.
    strangers = false;
    const lock = await folder.read();
    expect(ofAdministrators(lock)).toBe(lock);
    await chmod(directory, 0o777);
    const changeable = await folder.read();
    expect(changeable).toEqual(unusable("changeable"));
    expect(ofAdministrators(changeable)).toBe(changeable);
  },
);
