import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { createGunzip, gzipSync } from "node:zlib";
import { Header } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlockReader, padding, readEntry } from "./container.js";
import { restAfterLook } from "./copying.js";
import {
  ArchiveFormatError,
  CopyLostError,
  DiskTooFullError,
  SameNameError,
  SealedArchiveError,
  TreeCopyReceiver,
  TreeCopySender,
  arrivedCopy,
  openArchive,
  sealArchive,
} from "./index.js";

const key = randomBytes(32);
const ids = {
  archiveId: "arc_00000000-0000-4000-8000-000000000002",
  deploymentId: "dep_00000000-0000-4000-8000-000000000001",
  name: "agent-home",
};

let root: string;
let home: string;
let there: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tree-copy-"));
  home = join(root, "home");
  there = join(root, "there", "agent-home");
  await mkdir(join(home, "memory"), { recursive: true });
  await writeFile(join(home, "AGENTS.md"), "be kind\n");
  await writeFile(join(home, "memory", "MEMORY.md"), "remember\n");
  await mkdir(join(root, "there"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const sender = (partBytes = 1024 * 1024) =>
  TreeCopySender.open({
    ...ids,
    dataKey: key,
    trees: [{ root: "agent-home", directory: home, withoutInstalled: true }],
    stateDirectory: join(root, "sender"),
    partBytes,
    restMs: () => 0,
  });
const receiver = (dataKey = key) =>
  TreeCopyReceiver.open({
    ...ids,
    dataKey,
    directories: { "agent-home": there },
    stateDirectory: join(root, "receiver"),
  });

/** As a part arrives over the line. */
async function arrive(to: TreeCopyReceiver, bytes: Buffer): Promise<void> {
  const digest = createHash("sha256").update(bytes).digest("hex");
  await writeFile(to.arriving(digest), bytes);
  expect(await to.hold(digest)).toBe(true);
}
async function take(to: TreeCopyReceiver, bytes: Buffer): Promise<void> {
  await arrive(to, bytes);
  await to.apply();
}

/** Every part there is now, applied; how many there were. */
async function pass(
  from: TreeCopySender,
  to: TreeCopyReceiver,
  sealed: boolean | string = false,
): Promise<number> {
  const seal = sealed === true ? "first" : sealed || null;
  for (let parts = 0; ;) {
    const next = await from.next(to.position, { seal });
    if (next.kind !== "part") return parts;
    await take(to, await readFile(next.file));
    parts += 1;
    if (parts > 200) throw new Error("The copy never ends");
  }
}

/** The names in a part in their order, and what it says is gone. */
async function inside(file: string): Promise<string[]> {
  const opened = createReadStream(file).pipe(openArchive(key, { onHeader: () => undefined }));
  const reader = new BlockReader(opened.pipe(createGunzip()));
  const names: string[] = [];
  for (let entry = await readEntry(reader); entry; entry = await readEntry(reader)) {
    const body = (await reader.read(entry.size)).toString();
    await reader.skip(padding(entry.size).byteLength);
    if (entry.path !== "part/end.json")
      names.push(entry.path === "part/removed.json" ? `gone: ${body}` : entry.path);
  }
  return names;
}

/** The next part for `to`, made by hand: a file with its text, a folder, or a link. */
async function sealedPart(
  to: TreeCopyReceiver,
  entries: readonly { path: string; text?: string; link?: string }[],
): Promise<Buffer> {
  const plain = [...entries, { path: "part/end.json", text: '{"final":false}' }].flatMap(
    ({ path, text, link }: { path: string; text?: string; link?: string }) => {
      const header = Buffer.alloc(512);
      const type = text !== undefined ? "File" : link ? "SymbolicLink" : "Directory";
      const size = text?.length ?? 0;
      const linkpath = link ? { linkpath: link } : {};
      new Header({ path, type, mode: 0o700, size, ...linkpath }).encode(header, 0);
      return [header, Buffer.from(text ?? ""), padding(size)];
    },
  );
  const sealed = sealArchive(key, {
    archiveId: `${ids.archiveId}/${ids.name}/${to.position.part + 1}/${to.position.chain}`,
    deploymentId: ids.deploymentId,
  });
  const written = buffer(sealed);
  sealed.end(gzipSync(Buffer.concat([...plain, Buffer.alloc(1024)])));
  return written;
}

it("applies no part that would fill the disk, and goes on with it once there is room", async () => {
  let full = true;
  const to = await TreeCopyReceiver.open({
    ...ids,
    dataKey: key,
    directories: { "agent-home": there },
    stateDirectory: join(root, "receiver"),
    room: {
      everyBytes: 64 * 1024,
      free: async () => ({
        bytes: full ? 0 : Number.POSITIVE_INFINITY,
        entries: Number.POSITIVE_INFINITY,
      }),
    },
  });
  // Nothing is in these files, but each takes room.
  const files = Array.from({ length: 40 }, (_, at) => ({ path: `agent-home/${at}`, text: "" }));
  const part = await sealedPart(to, [{ path: "agent-home" }, ...files]);
  expect(part.byteLength).toBeLessThan(64 * 1024);
  await arrive(to, part);
  await expect(to.apply()).rejects.toThrow(DiskTooFullError);
  expect(to.waiting).toBe(1);
  full = false;
  await to.apply();
  expect(await readdir(there)).toHaveLength(40);
});

it("counts the folders of all parts together, each of them once", async () => {
  const to = await TreeCopyReceiver.open({
    ...ids,
    dataKey: key,
    directories: { "agent-home": there },
    stateDirectory: join(root, "receiver"),
    // Enough for the folders of either part, not of both.
    rememberedBytes: 30_000,
    tidiedBytes: 1,
  });
  const folders = (letter: string) =>
    Array.from({ length: 60 }, (_, at) => ({ path: `agent-home/${letter}${at}` }));
  const modes = join(root, "receiver", "modes.jsonl");
  await take(to, await sealedPart(to, [{ path: "agent-home" }, ...folders("a")]));
  const once = (await stat(modes)).size;
  // The same folders again, as a copy that goes on for days brings them.
  for (let again = 0; again < 5; again += 1) await take(to, await sealedPart(to, folders("a")));
  expect((await stat(modes)).size).toBeLessThanOrEqual(3 * once);
  const others = async () => {
    for (let again = 0; again < 2; again += 1) await take(to, await sealedPart(to, folders("b")));
  };
  await expect(others()).rejects.toThrow("too many files and folders");
  // Asked for again it is refused again, and nothing stays of any try.
  const { size } = await stat(modes);
  for (let again = 0; again < 3; again += 1) {
    await expect(others()).rejects.toThrow("too many files and folders");
    expect(to.waiting).toBe(0);
  }
  expect((await stat(modes)).size).toBe(size);
});

/** Whether the disk these tests run on tells `a` from `A`, as Linux does and most Macs don't. */
const tellsApart = await (async () => {
  const folder = await mkdtemp(join(tmpdir(), "tree-copy-names-"));
  await writeFile(join(folder, "a"), "");
  const apart = await stat(join(folder, "A")).then(
    () => false,
    () => true,
  );
  await rm(folder, { recursive: true });
  return apart;
})();

const arrivedModes = async () =>
  (
    await arrivedCopy({
      directories: { "agent-home": there },
      stateDirectory: join(root, "receiver"),
    })
  )?.directoryModes;

/** Every path with what it is, as `find` would say it. */
async function listing(directory: string, prefix = ""): Promise<Record<string, string>> {
  const seen: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const name = `${prefix}${entry.name}`;
    if (entry.isSymbolicLink()) seen[name] = `-> ${await readlink(path)}`;
    else if (entry.isDirectory())
      Object.assign(seen, { [name]: "folder" }, await listing(path, `${name}/`));
    else
      seen[name] =
        `${((await stat(path)).mode & 0o777).toString(8)} ${await readFile(path, "utf8")}`;
  }
  return seen;
}

describe("a tree copied while it is in use", () => {
  it("sends everything once, then only what changed, was added or went away", async () => {
    await symlink("AGENTS.md", join(home, "CLAUDE.md"));
    await mkdir(join(home, "old", "deep"), { recursive: true });
    await writeFile(join(home, "old", "deep", "x"), "x");
    const from = await sender();
    const to = await receiver();
    expect(await pass(from, to)).toBe(1);
    expect(await listing(there)).toEqual(await listing(home));
    // Nothing changed: nothing is sent.
    expect(await pass(from, to)).toBe(0);

    await writeFile(join(home, "AGENTS.md"), "be kinder\n");
    await writeFile(join(home, "new.md"), "new\n", { mode: 0o600 });
    await chmod(join(home, "memory", "MEMORY.md"), 0o600);
    await rm(join(home, "old"), { recursive: true });
    await rm(join(home, "CLAUDE.md"));
    await symlink("new.md", join(home, "CLAUDE.md"));
    const next = await from.next(to.position, { seal: null });
    expect(next).toMatchObject({ kind: "part", files: 3 });
    expect(await pass(from, to)).toBe(1);
    expect(await listing(there)).toEqual(await listing(home));
  });

  it("follows a name that becomes another kind of thing, and never writes through a link", async () => {
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "x"), "theirs");
    await mkdir(join(home, "a"));
    await writeFile(join(home, "a", "x"), "1");
    await writeFile(join(home, "b"), "file");
    await symlink(outside, join(home, "c"));
    const from = await sender();
    const to = await receiver();
    await pass(from, to);
    // Folder to link, file to folder, link to folder with a file of the same name in it.
    await rm(join(home, "a"), { recursive: true });
    await symlink(outside, join(home, "a"));
    await rm(join(home, "b"));
    await mkdir(join(home, "b"));
    await writeFile(join(home, "b", "x"), "2");
    await rm(join(home, "c"));
    await mkdir(join(home, "c"));
    await writeFile(join(home, "c", "x"), "3");
    await pass(from, to);
    expect(await listing(there)).toEqual(await listing(home));
    // And back again.
    await rm(join(home, "a"));
    await mkdir(join(home, "a"));
    await writeFile(join(home, "a", "x"), "4");
    await rm(join(home, "b"), { recursive: true });
    await writeFile(join(home, "b"), "file again");
    await pass(from, to);
    expect(await listing(there)).toEqual(await listing(home));
    expect(await listing(outside)).toEqual({ x: expect.stringContaining("theirs") });
  });

  it("ends only with a look that began after the seal, and says so on both sides", async () => {
    const from = await sender();
    const to = await receiver();
    await pass(from, to);
    expect(to.complete).toBe(false);
    expect(await arrivedModes()).toBeUndefined();
    // Written while the last look before the seal was already over.
    await writeFile(join(home, "last.md"), "the last word\n");
    await pass(from, to, true);
    expect(to.complete).toBe(true);
    expect(from.completed).toBe("first");
    expect(await listing(there)).toEqual(await listing(home));
    expect(await from.next(to.position, { seal: "first" })).toEqual({ kind: "complete" });
  });

  it("leaves the disk alone for a while after a look, but not once the source is sealed", async () => {
    const from = await TreeCopySender.open({
      ...ids,
      dataKey: key,
      trees: [{ root: "agent-home", directory: home }],
      stateDirectory: join(root, "sender"),
      restMs: () => 60_000,
    });
    const to = await receiver();
    expect(await pass(from, to)).toBe(1);
    await writeFile(join(home, "new.md"), "new\n");
    expect(await pass(from, to)).toBe(0);
    expect(await pass(from, to, true)).toBe(1);
    expect(await listing(there)).toEqual(await listing(home));
  });

  it.each([true, false])(
    "waits at most five seconds after Switch, even when copying ahead was %s",
    async (ahead) => {
      const from = await TreeCopySender.open({
        ...ids,
        dataKey: key,
        trees: [{ root: "agent-home", directory: home }],
        stateDirectory: join(root, "sender"),
        restMs: () => 60_000,
      });
      const to = await receiver();
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        const preparing = { seal: null, ...(ahead ? { ahead: true as const } : {}) };
        const first = await from.next(to.position, preparing);
        if (first.kind !== "part") throw new Error("Expected the first part");
        await take(to, await readFile(first.file));
        await writeFile(join(home, "new.md"), "changed while copying\n");
        clock.mockReturnValue(now + 4_999);
        expect(await from.next(to.position, preparing)).toEqual({ kind: "unchanged" });
        clock.mockReturnValue(now + 5_000);
        if (ahead) expect(await from.next(to.position, preparing)).toEqual({ kind: "unchanged" });
        expect(await pass(from, to)).toBe(1);
        expect(await listing(there)).toEqual(await listing(home));
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("looks again soon, however long the first look took", () => {
    expect([100, 10_000, 15 * 60_000].map(restAfterLook)).toEqual([5_000, 40_000, 60_000]);
  });

  it("follows a whole folder of the Home's own that comes and goes", async () => {
    const interfaces = join(root, "ui-builds");
    const from = await TreeCopySender.open({
      ...ids,
      dataKey: key,
      trees: [
        { root: "agent-home", directory: home },
        { root: "host/ui-builds", directory: interfaces, optional: true },
      ],
      stateDirectory: join(root, "sender"),
      restMs: () => 0,
    });
    const arrived = join(root, "there", "ui-builds");
    const to = await TreeCopyReceiver.open({
      ...ids,
      dataKey: key,
      directories: { "agent-home": there, "host/ui-builds": arrived },
      stateDirectory: join(root, "receiver"),
    });
    await pass(from, to);
    await mkdir(interfaces);
    await writeFile(join(interfaces, "mine"), "<title>");
    await pass(from, to);
    expect(await readdir(arrived)).toEqual(["mine"]);
    await rm(interfaces, { recursive: true });
    await pass(from, to, true);
    await expect(readdir(arrived)).rejects.toMatchObject({ code: "ENOENT" });
    expect(to.complete).toBe(true);
  });

  it("goes on when the seal is lifted, and ends anew under the next one", async () => {
    let from = await sender();
    const to = await receiver();
    await pass(from, to, "first");
    expect(from.completed).toBe("first");
    // Work went on in between, and nobody looked before the next seal.
    await writeFile(join(home, "later.md"), "work went on\n");
    await from.close();
    from = await sender();
    expect(from.completed).toBe("first");
    expect(await pass(from, to, "second")).toBe(1);
    expect(from.completed).toBe("second");
    expect(to.complete).toBe(true);
    expect(await listing(there)).toEqual(await listing(home));
    // And a look between the seals leaves the target open again.
    await writeFile(join(home, "more.md"), "more\n");
    await pass(from, to);
    expect(to.complete).toBe(false);
    expect(from.completed).toBe(null);
    await pass(from, to, "third");
    expect(to.complete).toBe(true);
  });

  it("knows how much the target has, and when little is left", async () => {
    await writeFile(join(home, "large"), Buffer.alloc(3_000));
    const from = await sender(1_000);
    const to = await receiver();
    const small = Buffer.byteLength("be kind\n" + "remember\n");
    await pass(from, to);
    expect(from.sentBytes).toBe(3_000 + small);
    // That look sent more than a part, and so did the time it took: one more has to say so.
    expect(from.lastLook!.bytes).toBe(0);
    expect(from.caughtUp).toBe(true);
    await rm(join(home, "large"));
    await pass(from, to);
    expect(from.sentBytes).toBe(small);
    await from.close();
    expect((await sender()).sentBytes).toBe(small);
  });

  it("counts as there only what the target said it holds, also after a restart", async () => {
    await writeFile(join(home, "one"), Buffer.alloc(3_000));
    await writeFile(join(home, "two"), Buffer.alloc(3_000));
    let from = await sender(1_000);
    const to = await receiver();
    const first = await from.next(to.position, { seal: null });
    if (first.kind !== "part") throw new Error("Nothing to send");
    // Made and handed out, the next one made ahead: the target has said nothing yet.
    expect(from.heldBytes).toBe(0);
    await from.close();
    expect(from.sentBytes).toBeGreaterThan(0);
    from = await sender(1_000);
    expect(from.heldBytes).toBe(0);
    await pass(from, to);
    expect(from.heldBytes).toBe(from.sentBytes);
    expect(from.heldBytes).toBeGreaterThan(6_000);
    await from.close();
    expect((await sender(1_000)).heldBytes).toBe(from.heldBytes);
  });

  it("cuts a large tree into parts and goes on where it stopped after either side restarts", async () => {
    for (let i = 0; i < 40; i += 1)
      await writeFile(join(home, `f${i}`), randomBytes(8 * 1024).toString("base64"));
    let from = await sender(32 * 1024);
    let to = await receiver();
    for (let part = 0; part < 4; part += 1) {
      const next = await from.next(to.position, { seal: null });
      if (next.kind !== "part") throw new Error("There is more");
      await take(to, await readFile(next.file));
    }
    // The source restarts not knowing whether its last part arrived, the target half through one.
    const next = await from.next(to.position, { seal: null });
    if (next.kind !== "part") throw new Error("There is more");
    await arrive(to, await readFile(next.file));
    await from.close();
    from = await sender(32 * 1024);
    to = await receiver();
    // The fifth part is here whole, and not applied yet.
    expect(to.position.part).toBe(5);
    expect(to.waiting).toBe(1);
    await to.apply();
    const before = to.position.part;
    const parts = await pass(from, to, true);
    expect(await listing(there)).toEqual(await listing(home));
    // 40 files of 11 kB make 11 or more parts; those that had arrived were not sent again.
    expect(to.position.part).toBe(before + parts);
    expect(parts).toBeLessThan(14);
    expect(parts).toBeGreaterThan(6);
  });

  it("starts over when the target lost what it had, and refuses a place it never was at", async () => {
    const from = await sender();
    await pass(from, await receiver());
    await rm(join(root, "receiver"), { recursive: true });
    const to = await receiver();
    expect(to.position.part).toBe(0);
    expect(await pass(from, to)).toBe(1);
    expect(await listing(there)).toEqual(await listing(home));
    await expect(
      from.next({ part: 7, chain: "0".repeat(64) }, { seal: null }),
    ).rejects.toBeInstanceOf(CopyLostError);
  });

  it("leaves a file that keeps changing for the next look, but never ends without it", async () => {
    const busy = join(home, "busy.log");
    await writeFile(busy, "start\n");
    const from = await sender();
    const to = await receiver();
    let writing = true;
    const writer = (async () => {
      while (writing) {
        await appendFile(busy, "more\n");
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    try {
      await pass(from, to);
      expect(await readFile(join(there, "AGENTS.md"), "utf8")).toBe("be kind\n");
    } finally {
      writing = false;
      await writer;
    }
    await pass(from, to, true);
    expect(await listing(there)).toEqual(await listing(home));
  });

  it("sends a file again that was written in the same moment it was read", async () => {
    const from = await sender();
    const to = await receiver();
    const file = join(home, "same");
    await writeFile(file, "aaaa");
    const at = new Date();
    await utimes(file, at, at);
    await pass(from, to);
    // The same size and the same time, as a coarse clock leaves it: only the content differs.
    await writeFile(file, "bbbb");
    await utimes(file, at, at);
    await pass(from, to, true);
    expect(await readFile(join(there, "same"), "utf8")).toBe("bbbb");
  });

  it("keeps when a file was last changed, and gives folders their modes at the end", async () => {
    await utimes(join(home, "AGENTS.md"), 1_700_000_000, 1_700_000_000);
    await chmod(join(home, "memory"), 0o500);
    const from = await sender();
    const to = await receiver();
    try {
      await pass(from, to);
      await chmod(join(home, "memory"), 0o700);
      await writeFile(join(home, "memory", "second.md"), "2");
      await chmod(join(home, "memory"), 0o500);
      await pass(from, to, true);
      expect((await stat(join(there, "AGENTS.md"))).mtimeMs).toBe(1_700_000_000_000);
      expect(await arrivedModes()).toContainEqual({
        root: "agent-home",
        segments: ["memory"],
        mode: 0o500,
      });
      expect(await listing(there)).toEqual(await listing(home));
    } finally {
      await chmod(join(home, "memory"), 0o700);
    }
  });

  it("gives no mode through a link that took a folder's place", async () => {
    await mkdir(join(home, "memory", "deep"));
    const from = await sender();
    const to = await receiver();
    await pass(from, to);
    await rm(join(home, "memory"), { recursive: true });
    await symlink(join(root, "outside"), join(home, "memory"));
    await mkdir(join(root, "outside", "deep"), { recursive: true });
    await pass(from, to, true);
    expect((await arrivedModes())?.map((mode) => mode.segments)).toEqual([[]]);
  });

  it("moves a large folder that was only renamed, without losing or keeping anything", async () => {
    const from = await sender();
    const to = await receiver();
    await pass(from, to);
    await rename(join(home, "memory"), join(home, "mind"));
    await pass(from, to);
    expect(await listing(there)).toEqual(await listing(home));
  });
});

describe("names that are one name on some computers' disks", () => {
  it("keeps what was only renamed in its capitals or its accents, also a whole folder", async () => {
    await mkdir(join(home, "Docs", "Deep"), { recursive: true });
    await writeFile(join(home, "Docs", "Deep", "x"), "x");
    await writeFile(join(home, "Docs", "y"), "y");
    await writeFile(join(home, "Notes.md"), "notes\n");
    await writeFile(join(home, "caf\u00e9.md"), "coffee\n");
    const from = await sender();
    const to = await receiver();
    await pass(from, to);
    await rename(join(home, "Docs"), join(home, "docs"));
    await rename(join(home, "Notes.md"), join(home, "notes.md"));
    await rename(join(home, "caf\u00e9.md"), join(home, "cafe\u0301.md"));
    await pass(from, to);
    expect(await listing(there)).toEqual(await listing(home));
    // And back again, with one file in it changed, up to the end.
    await rename(join(home, "docs"), join(home, "Docs"));
    await writeFile(join(home, "Docs", "y"), "changed");
    await pass(from, to, true);
    expect(await listing(there)).toEqual(await listing(home));
    expect(await listing(there)).toMatchObject({ "Docs/Deep/x": "644 x", "Docs/y": "644 changed" });
  });

  it("says that the old spelling is gone before the new one comes, and only then", async () => {
    await mkdir(join(home, "Docs"));
    await writeFile(join(home, "Docs", "x"), "x");
    await writeFile(join(home, "away.md"), "away");
    const from = await sender();
    const to = await receiver();
    await pass(from, to);
    await rename(join(home, "Docs"), join(home, "docs"));
    await rm(join(home, "away.md"));
    await writeFile(join(home, "new.md"), "new");
    const next = await from.next(to.position, { seal: null });
    if (next.kind !== "part") throw new Error("There is more");
    expect(await inside(next.file)).toEqual([
      'gone: ["agent-home/Docs"]',
      "agent-home/docs",
      "agent-home/docs/x",
      "agent-home/new.md",
      'gone: ["agent-home/away.md"]',
    ]);
    await take(to, await readFile(next.file));
    expect(await pass(from, to)).toBe(0);
    expect(await listing(there)).toEqual(await listing(home));
  });

  it("follows what is renamed after it went ahead in the very first look", async () => {
    for (const name of ["Docs", "Docs/Deep", "Back", "Away", "z1", "z2", "z3", "z4", "z5"])
      await mkdir(join(home, name));
    await writeFile(join(home, "Docs", "Deep", "x"), "x");
    await writeFile(join(home, "Docs", "y"), "y");
    await writeFile(join(home, "Back", "b"), "b");
    await writeFile(join(home, "Notes.md"), "notes");
    // One entry a part: the folders go one by one, and the files only after the last of them.
    const from = await sender(1);
    const to = await receiver();
    const sent: string[] = [];
    const next = async () => {
      const part = await from.next(to.position, { seal: null });
      if (part.kind !== "part") return false;
      sent.push(...(await inside(part.file)));
      await take(to, await readFile(part.file));
      return true;
    };
    while (!sent.includes("agent-home/Docs/Deep")) await next();
    await rename(join(home, "Docs"), join(home, "docs"));
    await rename(join(home, "Notes.md"), join(home, "notes.md"));
    await rename(join(home, "Back"), join(home, "back"));
    await rename(join(home, "back"), join(home, "Back"));
    await rm(join(home, "Away"), { recursive: true });
    while (await next());
    expect(await listing(there)).toEqual(await listing(home));
    expect(sent.indexOf('gone: ["agent-home/Docs"]')).toBeGreaterThan(-1);
    expect(sent.indexOf("agent-home/docs")).toBeGreaterThan(
      sent.indexOf('gone: ["agent-home/Docs"]'),
    );
    expect(sent.filter((name) => /Notes|Back$/iu.test(name))).toEqual([
      "agent-home/Back",
      "agent-home/notes.md",
    ]);
    // And back again, up to the end.
    await rename(join(home, "docs"), join(home, "Docs"));
    await pass(from, to, true);
    expect(await listing(there)).toEqual(await listing(home));
  });

  it.runIf(tellsApart)("sends two that are alike ahead of all other files, and once", async () => {
    for (let i = 0; i < 4; i += 1) await writeFile(join(home, `a${i}`), randomBytes(200_000));
    await mkdir(join(home, "z", "deep"), { recursive: true });
    await writeFile(join(home, "z", "deep", "Notes.md"), "one");
    await writeFile(join(home, "z", "deep", "notes.md"), "other");
    const from = await sender(100_000);
    const to = await receiver();
    const next = await from.next(to.position, { seal: null });
    if (next.kind !== "part") throw new Error("There is more");
    const ahead = await inside(next.file);
    expect(ahead).toContain("agent-home/z/deep/Notes.md");
    expect(ahead).toContain("agent-home/z/deep/notes.md");
    expect(ahead).not.toContain("agent-home/a3");
    expect(from.totalBytes).toBe(800_000 + 8 + 9 + 8);
    await pass(from, to);
    expect(await listing(there)).toEqual(await listing(home));
    expect([from.sentBytes, from.heldBytes]).toEqual([from.totalBytes, from.totalBytes]);
  });

  describe.skipIf(tellsApart)("on a disk that takes them for one", () => {
    const [first, second] = ["agent-home/Notes", "agent-home/notes"];
    it.each([
      ["files", { path: first, text: "one" }, { path: second, text: "other" }],
      ["folders", { path: first }, { path: second }],
      ["links", { path: first, link: "one" }, { path: second, link: "other" }],
      ["a file and a folder", { path: first, text: "one" }, { path: second }],
      ["a folder and a link", { path: first }, { path: second, link: "other" }],
      [
        "two ways to write é",
        { path: "agent-home/e\u0301", text: "one" },
        { path: "agent-home/\u00e9", text: "other" },
      ],
    ])("refuses to put one in the other's place: %s", async (_label, one, other) => {
      const to = await receiver();
      await take(to, await sealedPart(to, [{ path: "agent-home" }, one]));
      const before = await listing(there);
      await arrive(to, await sealedPart(to, [other]));
      const paths = [other.path, one.path].map((path) => path.slice("agent-home/".length));
      // However often it is tried: the first one stays as it is.
      for (const again of [to, await receiver()]) {
        const refused = await again.apply().then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(refused).toBeInstanceOf(SameNameError);
        expect((refused as SameNameError).paths).toEqual(paths);
        expect(await listing(there)).toEqual(before);
      }
    });

    it("lets what has the very same name take its place, also a second time", async () => {
      const to = await receiver();
      const names = [
        { path: "agent-home" },
        { path: "agent-home/Docs" },
        { path: "agent-home/\u00e9", text: "one" },
        { path: "agent-home/Link", link: "one" },
      ];
      await take(to, await sealedPart(to, names));
      await take(to, await sealedPart(to, [...names.slice(0, 2), { ...names[2]!, text: "two" }]));
      await take(to, await sealedPart(to, [{ path: "agent-home/Link", link: "two" }]));
      expect(await listing(there)).toEqual({ Docs: "folder", "\u00e9": "700 two", Link: "-> two" });
    });
  });
});

describe("what a package manager installed", () => {
  const install = async (project: string, record?: string) => {
    await mkdir(join(home, project, "node_modules", "left-pad"), { recursive: true });
    await writeFile(join(home, project, "node_modules", "left-pad", "index.js"), "pad");
    if (record) await writeFile(join(home, project, "node_modules", record), "{}");
    await writeFile(join(home, project, "package.json"), "{}");
  };
  const installed = async (project: string) =>
    (await stat(join(there, project, "node_modules", "left-pad", "index.js")).catch(() => null)) !==
    null;

  it("stays behind where a lockfile says how to install it again, and nowhere else", async () => {
    await install("locked", ".package-lock.json");
    await writeFile(join(home, "locked", "package-lock.json"), "{}");
    await install("unlocked", ".package-lock.json");
    // A workspace: one install at its top, whose packages have folders of their own.
    await install("workspace", ".modules.yaml");
    await writeFile(join(home, "workspace", "pnpm-lock.yaml"), "");
    await install("workspace/packages/app");
    // A project of its own below a lockfile that says nothing of it.
    await install("workspace/tools/own", ".package-lock.json");
    const from = await sender();
    const to = await receiver();
    await pass(from, to, true);
    expect(await installed("locked")).toBe(false);
    expect(await installed("unlocked")).toBe(true);
    expect(await installed("workspace")).toBe(false);
    expect(await installed("workspace/packages/app")).toBe(false);
    expect(await installed("workspace/tools/own")).toBe(true);
    // What says how to install it, and everything else, is there.
    expect(await readFile(join(there, "locked", "package-lock.json"), "utf8")).toBe("{}");
    expect(await readFile(join(there, "workspace/packages/app/package.json"), "utf8")).toBe("{}");
  });

  it("comes along after all once its lockfile is gone", async () => {
    await install("app", ".package-lock.json");
    await writeFile(join(home, "app", "package-lock.json"), "{}");
    const from = await sender();
    const to = await receiver();
    await pass(from, to);
    expect(await installed("app")).toBe(false);
    await rm(join(home, "app", "package-lock.json"));
    await pass(from, to, true);
    expect(await installed("app")).toBe(true);
  });
});

describe("what a target takes", () => {
  it.each([
    ["a file under a link of an earlier part", "agent-home/out/planted"],
    ["a file outside the tree", "agent-home/../planted"],
    ["a file in another tree", "host/plugins/planted"],
    ["a file in a folder nobody sent", "agent-home/never/planted"],
  ])("refuses %s, though sealed with its key", async (_label, path) => {
    const outside = join(root, "outside");
    await mkdir(outside);
    await symlink(outside, join(home, "out"));
    const to = await receiver();
    await pass(await sender(), to);
    const part = await sealedPart(to, [{ path, text: "x" }]);
    await expect(take(to, part)).rejects.toThrow(ArchiveFormatError);
    expect(await readdir(outside)).toEqual([]);
    expect(await readdir(join(root, "there"))).toEqual(["agent-home"]);
  });

  it("only parts sealed with its key, whole, unaltered and in their order", async () => {
    const from = await sender();
    let to = await receiver();
    const first = await from.next(to.position, { seal: null });
    if (first.kind !== "part") throw new Error("There is more");
    const bytes = await readFile(first.file);
    await expect(take(await receiver(randomBytes(32)), bytes)).rejects.toThrow(SealedArchiveError);
    const altered = Buffer.from(bytes);
    altered[altered.length - 20]! ^= 1;
    await expect(take(await receiver(), altered)).rejects.toThrow(SealedArchiveError);
    await expect(take(await receiver(), bytes.subarray(0, -30))).rejects.toThrow(
      SealedArchiveError,
    );
    // A refused part leaves nothing behind that stands in the way of the right one.
    to = await receiver();
    expect(to.waiting).toBe(0);
    expect(to.position.part).toBe(0);
    await take(to, bytes);
    await writeFile(join(home, "second.md"), "2");
    const second = await from.next(to.position, { seal: null });
    if (second.kind !== "part") throw new Error("There is more");
    const next = await readFile(second.file);
    // The same part again is no longer the next one.
    await expect(take(to, bytes)).rejects.toThrow(ArchiveFormatError);
    // Nor can the second be taken by a target that never had the first.
    await (await receiver()).startOver();
    await expect(take(await receiver(), next)).rejects.toThrow(ArchiveFormatError);
    expect((await receiver()).complete).toBe(false);
  });
});
