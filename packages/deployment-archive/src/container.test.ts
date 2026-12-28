import { generateKeyPairSync } from "node:crypto";
import {
  appendFile,
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { gunzipSync, gzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { Header, list } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ArchiveFormatError,
  SealedArchiveError,
  packArchive,
  sealArchive,
  unpackArchive,
  type ArchiveManifest,
  type ArchiveTreeRoot,
  type ArchiveStaging,
} from "./index.js";

const manifest: ArchiveManifest = {
  format: 1,
  deploymentId: "dep_00000000-0000-4000-8000-000000000001" as ArchiveManifest["deploymentId"],
  archiveId: "arc_00000000-0000-4000-8000-000000000002",
  createdAt: "2026-12-01T00:00:00.000Z",
  quiesced: true,
  source: {
    hostInstanceId:
      "hst_00000000-0000-4000-8000-000000000003" as ArchiveManifest["source"]["hostInstanceId"],
    epoch: 1,
    shape: { kind: "personal" },
    hostVersion: "1.2.3",
    verificationKeys: [
      {
        algorithm: "Ed25519",
        spki: generateKeyPairSync("ed25519")
          .publicKey.export({ format: "der", type: "spki" })
          .toString("base64url"),
      },
    ],
  },
  trees: ["host/plugins", "host/attachments", "agent-home"],
  database: { postgresMajor: 18, latestMigration: "0154_deployment_epoch" },
};

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "deployment-archive-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Unpacks a plain archive into `directory`, one staging folder per tree. */
async function unpackPlain(
  source: Readable,
  directory: string,
  seen: { manifest?: ArchiveManifest } = {},
): Promise<{ readonly manifest: ArchiveManifest; readonly credentialKey: Buffer }> {
  return unpackArchive({ unauthenticatedPlain: source }, async (value) =>
    stagingUnder(directory, seen, value),
  );
}

async function stagingUnder(
  directory: string,
  seen: { manifest?: ArchiveManifest },
  value: ArchiveManifest,
): Promise<ArchiveStaging> {
  seen.manifest = value;
  await mkdir(directory, { recursive: true });
  const trees = Object.fromEntries(
    (
      [
        "host/plugins",
        "host/attachments",
        "host/apps",
        "host/media-blobs",
        "host/output-images",
        "host/ui-builds",
        "agent-home",
      ] as const
    ).map((name) => [name, join(directory, name.replace("/", "-"))]),
  ) as Record<ArchiveTreeRoot, string>;
  return { databaseDumpPath: join(directory, "database.dump"), trees };
}

// The sender's umask can remove group and world bits at creation. Set the
// source permissions explicitly so each round trip exercises the archived mode.
async function fixtureFile(path: string, content: string, mode: number) {
  await writeFile(path, content, { mode: 0o600 });
  await chmod(path, mode);
}

async function sourceArchive(): Promise<Buffer> {
  const plugins = join(root, "source", "plugins");
  const home = join(root, "source", "home");
  await mkdir(join(plugins, "data", "packages"), { recursive: true });
  await writeFile(join(plugins, "data", "packages", "a.json"), "{}");
  await mkdir(join(home, "deep", "x".repeat(120)), { recursive: true });
  await fixtureFile(join(home, "deep", "x".repeat(120), "notes.md"), "hello", 0o640);
  await fixtureFile(join(home, "run.sh"), "#!/bin/sh\n", 0o755);
  await writeFile(join(home, "big.bin"), Buffer.alloc(5 * 1024 * 1024, 7));
  await symlink("/etc/passwd", join(home, "link"));
  await mkdir(join(root, "source", "empty"));
  await writeFile(join(root, "dump"), Buffer.from("PGDMP-fake"));
  await mkdir(join(root, "spool"));
  const output = new PassThrough();
  const archived = buffer(output);
  const report = await packArchive(
    {
      manifest,
      databaseDumpPath: join(root, "dump"),
      trees: [
        { root: "host/plugins", directory: plugins },
        { root: "host/attachments", directory: join(root, "source", "empty") },
        { root: "agent-home", directory: home },
      ],
      credentialKey: Buffer.alloc(32, 9),
      spoolDirectory: join(root, "spool"),
    },
    output,
  );
  const archive = await archived;
  expect(report.skipped).toEqual([]);
  expect(await readdir(join(root, "spool"))).toEqual([]);
  return archive;
}

describe("the plaintext container", () => {
  it("is a standard gzip tar in its fixed order and unpacks with modes kept", async () => {
    const archive = await sourceArchive();
    const listed: string[] = [];
    await list({
      input: archive,
      onEntry: (entry) => {
        listed.push(entry.path);
      },
    });
    expect(listed[0]).toBe("manifest.json");
    expect(listed[1]).toBe("database.dump");
    expect(listed.at(-1)).toBe("keys/credential-key");
    expect(listed).toContain(`agent-home/deep/${"x".repeat(120)}/notes.md`);

    const out = join(root, "out");
    const read = await unpackPlain(Readable.from([archive]), out);
    expect(read.manifest).toEqual(manifest);
    expect(await readFile(join(out, "database.dump"), "utf8")).toBe("PGDMP-fake");
    expect(read.credentialKey).toEqual(Buffer.alloc(32, 9));
    const home = join(out, "agent-home");
    expect(await readFile(join(home, "deep", "x".repeat(120), "notes.md"), "utf8")).toBe("hello");
    expect((await stat(join(home, "run.sh"))).mode & 0o777).toBe(0o755);
    expect((await stat(join(home, "deep", "x".repeat(120), "notes.md"))).mode & 0o777).toBe(0o640);
    expect((await readFile(join(home, "big.bin"))).equals(Buffer.alloc(5 * 1024 * 1024, 7))).toBe(
      true,
    );
    expect(await readFile(join(out, "host-plugins", "data", "packages", "a.json"), "utf8")).toBe(
      "{}",
    );
    expect(await readlink(join(home, "link"))).toBe("/etc/passwd");
  });

  it("refuses to export a tree whose folder is missing, naming it", async () => {
    await writeFile(join(root, "dump"), Buffer.from("PGDMP-fake"));
    await mkdir(join(root, "spool"));
    await expect(
      packArchive(
        {
          manifest: { ...manifest, trees: ["agent-home"] },
          databaseDumpPath: join(root, "dump"),
          trees: [{ root: "agent-home", directory: join(root, "gone") }],
          credentialKey: Buffer.alloc(32, 9),
          spoolDirectory: join(root, "spool"),
        },
        new PassThrough(),
      ),
    ).rejects.toThrow(`The agent-home folder ${join(root, "gone")} does not exist`);
  });

  it("never takes a tree whose disk was pulled out while it was read for one that was emptied", async () => {
    // As on a Mac, where a folder is read by its name.
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    vi.resetModules();
    try {
      const { treeEntries } = await import("./container.js");
      const tree = join(root, "disk");
      await mkdir(tree);
      await writeFile(join(tree, "notes.md"), "mine");
      const report = { skipped: [], left: [], files: 0, bytes: 0 };
      const entries = treeEntries({ root: "agent-home", directory: tree }, root, report);
      expect((await entries.next()).done).toBe(false);
      await rename(tree, `${tree}-away`);
      await expect(entries.next()).rejects.toThrow("agent-home moved while it was being archived");
    } finally {
      Object.defineProperty(process, "platform", platform);
      vi.resetModules();
    }
  });

  it("refuses trees the manifest does not list", async () => {
    await writeFile(join(root, "dump"), Buffer.from("PGDMP-fake"));
    await expect(
      packArchive(
        {
          manifest: { ...manifest, trees: [] },
          databaseDumpPath: join(root, "dump"),
          trees: [{ root: "agent-home", directory: root }],
          credentialKey: Buffer.alloc(32, 9),
          spoolDirectory: root,
        },
        new PassThrough(),
      ),
    ).rejects.toThrow(ArchiveFormatError);
  });

  it("fails, without crashing, when an entry cannot be read, naming the path", async () => {
    const home = join(root, "unreadable");
    await mkdir(home);
    await fixtureFile(join(home, "secret"), "x", 0o000);
    await writeFile(join(root, "dump"), Buffer.from("PGDMP-fake"));
    await mkdir(join(root, "spool"));
    const output = new Writable({ write: (_chunk, _encoding, callback) => callback() });
    await expect(
      packArchive(
        {
          manifest: { ...manifest, trees: ["agent-home"] },
          databaseDumpPath: join(root, "dump"),
          trees: [{ root: "agent-home", directory: home }],
          credentialKey: Buffer.alloc(32, 9),
          spoolDirectory: join(root, "spool"),
        },
        output,
      ),
    ).rejects.toThrow(/agent-home\/secret.*EACCES/u);
    expect(output.destroyed).toBe(true);
  });

  it("archives hard-linked regular files inside a tree under each name", async () => {
    const home = join(root, "hardlinks");
    await mkdir(join(home, "nested"), { recursive: true });
    await fixtureFile(join(home, "original.txt"), "shared-bytes", 0o640);
    await link(join(home, "original.txt"), join(home, "nested", "alias.txt"));
    await writeFile(join(root, "dump"), Buffer.from("PGDMP-fake"));
    await mkdir(join(root, "spool"));
    const output = new PassThrough();
    const archived = buffer(output);
    const report = await packArchive(
      {
        manifest: { ...manifest, trees: ["agent-home"] },
        databaseDumpPath: join(root, "dump"),
        trees: [{ root: "agent-home", directory: home }],
        credentialKey: Buffer.alloc(32, 9),
        spoolDirectory: join(root, "spool"),
      },
      output,
    );
    const archive = await archived;
    expect(report.skipped).toEqual([]);
    expect(report.files).toBe(2);

    const out = join(root, "out-hardlinks");
    await unpackPlain(Readable.from([archive]), out);
    expect(await readFile(join(out, "agent-home", "original.txt"), "utf8")).toBe("shared-bytes");
    expect(await readFile(join(out, "agent-home", "nested", "alias.txt"), "utf8")).toBe(
      "shared-bytes",
    );
    expect((await stat(join(out, "agent-home", "original.txt"))).mode & 0o777).toBe(0o640);
    expect((await stat(join(out, "agent-home", "nested", "alias.txt"))).mode & 0o777).toBe(0o640);
  });

  it("restores read-only directories and their contents, applying directory modes deepest-first", async () => {
    const home = join(root, "ro-source");
    const readonlyDir = join(home, "readonly");
    const nestedDir = join(readonlyDir, "nested");
    await mkdir(nestedDir, { recursive: true });
    await fixtureFile(join(readonlyDir, "top.txt"), "top", 0o444);
    await fixtureFile(join(nestedDir, "deep.txt"), "deep", 0o444);
    await chmod(nestedDir, 0o555);
    await chmod(readonlyDir, 0o555);
    const out = join(root, "ro-out");
    try {
      await writeFile(join(root, "dump"), Buffer.from("PGDMP-fake"));
      await mkdir(join(root, "spool"));
      const output = new PassThrough();
      const archived = buffer(output);
      await packArchive(
        {
          manifest: { ...manifest, trees: ["agent-home"] },
          databaseDumpPath: join(root, "dump"),
          trees: [{ root: "agent-home", directory: home }],
          credentialKey: Buffer.alloc(32, 9),
          spoolDirectory: join(root, "spool"),
        },
        output,
      );
      const archive = await archived;
      await unpackPlain(Readable.from([archive]), out);
      const restoredRo = join(out, "agent-home", "readonly");
      const restoredNested = join(restoredRo, "nested");
      expect(await readFile(join(restoredRo, "top.txt"), "utf8")).toBe("top");
      expect(await readFile(join(restoredNested, "deep.txt"), "utf8")).toBe("deep");
      expect((await stat(restoredRo)).mode & 0o777).toBe(0o555);
      expect((await stat(restoredNested)).mode & 0o777).toBe(0o555);
      expect((await stat(join(restoredNested, "deep.txt"))).mode & 0o777).toBe(0o444);
    } finally {
      for (const dir of [
        readonlyDir,
        nestedDir,
        join(out, "agent-home", "readonly"),
        join(out, "agent-home", "readonly", "nested"),
      ]) {
        await chmod(dir, 0o700).catch(() => undefined);
      }
    }
  });

  it("can keep staging directories writable for a read-only root and report modes deepest-first", async () => {
    const home = join(root, "ro-root-source");
    const nestedDir = join(home, "nested");
    await mkdir(nestedDir, { recursive: true });
    await fixtureFile(join(home, "root.txt"), "root", 0o444);
    await fixtureFile(join(nestedDir, "child.txt"), "child", 0o444);
    await chmod(nestedDir, 0o555);
    await chmod(home, 0o555);
    const out = join(root, "ro-root-deferred");
    try {
      await writeFile(join(root, "dump"), Buffer.from("PGDMP-fake"));
      await mkdir(join(root, "spool"));
      const output = new PassThrough();
      const archived = buffer(output);
      await packArchive(
        {
          manifest: { ...manifest, trees: ["agent-home"] },
          databaseDumpPath: join(root, "dump"),
          trees: [{ root: "agent-home", directory: home }],
          credentialKey: Buffer.alloc(32, 9),
          spoolDirectory: join(root, "spool"),
        },
        output,
      );
      const archive = await archived;
      const unpacked = await unpackArchive(
        { unauthenticatedPlain: Readable.from([archive]) },
        async (value) => stagingUnder(out, {}, value),
        { applyDirectoryModes: false },
      );
      // Staging root and nested directory remain owner-writable while deferred.
      expect((await stat(join(out, "agent-home"))).mode & 0o777).toBe(0o700);
      expect((await stat(join(out, "agent-home", "nested"))).mode & 0o777).toBe(0o700);
      expect(unpacked.directoryModes).toEqual([
        { root: "agent-home", segments: ["nested"], mode: 0o555 },
        { root: "agent-home", segments: [], mode: 0o555 },
      ]);
    } finally {
      for (const dir of [home, nestedDir]) {
        await chmod(dir, 0o700).catch(() => undefined);
      }
    }
  });

  it("carries a file that also has a name outside the tree, as a file of its own", async () => {
    const home = join(root, "home-ext-link");
    const outside = join(root, "outside-ext-link");
    await mkdir(home);
    await mkdir(outside);
    // As a local `git clone` shares its objects, or a package manager its store.
    await writeFile(join(outside, "object"), "shared", { mode: 0o444 });
    await link(join(outside, "object"), join(home, "object"));
    await link(join(outside, "object"), join(home, "again"));
    await writeFile(join(root, "dump"), Buffer.from("PGDMP-fake"));
    await mkdir(join(root, "spool"));
    const output = new PassThrough();
    const archived = buffer(output);
    const report = await packArchive(
      {
        manifest: { ...manifest, trees: ["agent-home"] },
        databaseDumpPath: join(root, "dump"),
        trees: [{ root: "agent-home", directory: home }],
        credentialKey: Buffer.alloc(32, 9),
        spoolDirectory: join(root, "spool"),
      },
      output,
    );
    expect(report).toMatchObject({ skipped: [], files: 2, bytes: 12 });
    const out = join(root, "out");
    await unpackPlain(Readable.from([await archived]), out);
    for (const name of ["object", "again"]) {
      expect(await readFile(join(out, "agent-home", name), "utf8")).toBe("shared");
      expect((await stat(join(out, "agent-home", name))).nlink).toBe(1);
    }
  });

  it("omits a file whose directory entry vanishes mid-walk without failing the backup", async () => {
    const home = join(root, "vanish-home");
    await mkdir(home);
    const keepPath = join(home, "a-keep.txt");
    const vanishPath = join(home, "b-vanish.txt");
    await writeFile(keepPath, "kept");
    await writeFile(vanishPath, "transient");
    await writeFile(join(root, "dump"), Buffer.from("PGDMP-fake"));
    await mkdir(join(root, "spool"));

    // Delete b-vanish.txt while a-keep.txt is being read (after readdir already listed both).
    const probe = await open(keepPath, "r");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const originalRead = prototype.read;
    let deleted = false;
    const spy = vi.spyOn(prototype, "read").mockImplementation(async function (
      this: FileHandle,
      ...args: unknown[]
    ) {
      const result = await (originalRead as (...values: unknown[]) => Promise<unknown>).apply(
        this,
        args,
      );
      if (!deleted) {
        deleted = true;
        await rm(vanishPath, { force: true });
      }
      return result as never;
    });
    try {
      const output = new PassThrough();
      const archived = buffer(output);
      const report = await packArchive(
        {
          manifest: { ...manifest, trees: ["agent-home"] },
          databaseDumpPath: join(root, "dump"),
          trees: [{ root: "agent-home", directory: home }],
          credentialKey: Buffer.alloc(32, 9),
          spoolDirectory: join(root, "spool"),
        },
        output,
      );
      const archive = await archived;
      expect(report.files).toBe(1);
      const out = join(root, "vanish-out");
      await unpackPlain(Readable.from([archive]), out);
      expect(await readFile(join(out, "agent-home", "a-keep.txt"), "utf8")).toBe("kept");
      await expect(stat(join(out, "agent-home", "b-vanish.txt"))).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
  });

  it("fails naming the path when a file shrinks or grows mid-read", async () => {
    for (const mode of ["shrink", "grow"] as const) {
      const home = join(root, `mutate-${mode}`);
      await mkdir(home);
      const target = join(home, "changing.txt");
      await writeFile(target, "0123456789");
      await writeFile(join(root, "dump"), Buffer.from("PGDMP-fake"));
      await mkdir(join(root, `spool-${mode}`));

      const probe = await open(target, "r");
      const prototype = Object.getPrototypeOf(probe) as FileHandle;
      await probe.close();
      const originalRead = prototype.read;
      let mutated = false;
      const spy = vi.spyOn(prototype, "read").mockImplementation(async function (
        this: FileHandle,
        ...args: unknown[]
      ) {
        const position = args[3] as number | null | undefined;
        // Mutate the target file on its first positioned read (inside readWhole).
        if (!mutated && position === 0) {
          mutated = true;
          if (mode === "shrink") await truncate(target, 3);
          else await appendFile(target, "extra-bytes");
        }
        return (originalRead as (...values: unknown[]) => Promise<unknown>).apply(
          this,
          args,
        ) as never;
      });
      try {
        const output = new Writable({ write: (_chunk, _encoding, callback) => callback() });
        await expect(
          packArchive(
            {
              manifest: { ...manifest, trees: ["agent-home"] },
              databaseDumpPath: join(root, "dump"),
              trees: [{ root: "agent-home", directory: home }],
              credentialKey: Buffer.alloc(32, 9),
              spoolDirectory: join(root, `spool-${mode}`),
            },
            output,
          ),
        ).rejects.toThrow(/agent-home\/changing\.txt changed size while it was being archived/u);
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("skips fifos, sockets and links in the Home's own folders, without archiving outside data", async () => {
    const home = join(root, "home");
    const plugins = join(root, "plugins");
    await mkdir(plugins);
    await symlink(join(root, "outside"), join(plugins, "elsewhere"));
    const outside = join(root, "outside");
    await mkdir(home);
    await mkdir(outside);
    await writeFile(join(outside, "host-private.pem"), "PRIVATE");
    await writeFile(join(home, "notes.md"), "mine");
    await symlink(outside, join(home, "elsewhere"));
    execFileSync("mkfifo", [join(home, "pipe")]);
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(join(home, "socket"), resolve));
    try {
      await writeFile(join(root, "dump"), Buffer.from("PGDMP-fake"));
      await mkdir(join(root, "spool"));
      const output = new PassThrough();
      const archived = buffer(output);
      const report = await packArchive(
        {
          manifest: { ...manifest, trees: ["host/plugins", "agent-home"] },
          databaseDumpPath: join(root, "dump"),
          trees: [
            { root: "host/plugins", directory: plugins },
            { root: "agent-home", directory: home },
          ],
          credentialKey: Buffer.alloc(32, 9),
          spoolDirectory: join(root, "spool"),
        },
        output,
      );
      const archive = await archived;
      expect(report.skipped.sort()).toEqual([
        "agent-home/pipe",
        "agent-home/socket",
        "host/plugins/elsewhere",
      ]);
      expect(report.files).toBe(1);
      expect(gunzipSync(archive).includes(Buffer.from("PRIVATE"))).toBe(false);
      await unpackPlain(Readable.from([archive]), join(root, "out"));
      expect(await readlink(join(root, "out", "agent-home", "elsewhere"))).toBe(outside);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("writes every byte and syncs every file before it returns", async () => {
    const archive = await sourceArchive();
    const probe = await open(join(root, "dump"), "r");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const write = prototype.write;
    // A write may take fewer bytes than it was given.
    const short = vi.spyOn(prototype, "write").mockImplementation(function (
      this: FileHandle,
      ...args: unknown[]
    ) {
      const [bytes, offset = 0, length] = args as [Buffer, number?, number?];
      const available = (length ?? bytes.byteLength - offset) as number;
      return (write as (...values: unknown[]) => Promise<unknown>).call(
        this,
        bytes,
        offset,
        Math.max(1, Math.floor(available / 2)),
      ) as never;
    });
    const sync = vi.spyOn(prototype, "sync");
    try {
      const out = join(root, "out");
      await unpackPlain(Readable.from([archive]), out);
      expect(
        (await readFile(join(out, "agent-home", "big.bin"))).equals(
          Buffer.alloc(5 * 1024 * 1024, 7),
        ),
      ).toBe(true);
      expect(await readFile(join(out, "database.dump"), "utf8")).toBe("PGDMP-fake");
      // Each restored file, then each directory holding one.
      expect(sync.mock.calls.length).toBeGreaterThanOrEqual(5 + 6);
    } finally {
      short.mockRestore();
      sync.mockRestore();
    }
  });

  it("doesn't pack a database again that travels alone, in the format every release reads", async () => {
    const dump = Buffer.alloc(1024 * 1024, "packed already ");
    await writeFile(join(root, "dump"), dump);
    const alone: ArchiveManifest = { ...manifest, copied: true, trees: [] };
    const output = new PassThrough();
    const archived = buffer(output);
    await packArchive(
      {
        manifest: alone,
        databaseDumpPath: join(root, "dump"),
        trees: [],
        credentialKey: Buffer.alloc(32, 9),
        spoolDirectory: root,
      },
      output,
    );
    const archive = await archived;
    expect(archive.length).toBeGreaterThan(dump.length);
    // Any gzip and tar open it, as they did before.
    const listed: string[] = [];
    await list({ input: archive, onEntry: ({ path }) => void listed.push(path) });
    expect(listed).toEqual(["manifest.json", "database.dump", "keys/credential-key"]);
    const read = await unpackPlain(Readable.from([archive]), join(root, "out"));
    expect(read).toMatchObject({ manifest: alone, credentialKey: Buffer.alloc(32, 9) });
    expect((await readFile(join(root, "out", "database.dump"))).equals(dump)).toBe(true);
  });

  it("never overwrites a file already in a target", async () => {
    const archive = await sourceArchive();
    const out = join(root, "out");
    await mkdir(join(out, "agent-home"), { recursive: true });
    await writeFile(join(out, "agent-home", "run.sh"), "mine");
    await expect(unpackPlain(Readable.from([archive]), out)).rejects.toThrow(/EEXIST/u);
    expect(await readFile(join(out, "agent-home", "run.sh"), "utf8")).toBe("mine");
  });

  it("refuses before writing anything when the manifest is refused", async () => {
    const archive = await sourceArchive();
    const out = join(root, "out");
    await expect(
      unpackArchive({ unauthenticatedPlain: Readable.from([archive]) }, async () => {
        throw new Error("Update Opensteer on this computer");
      }),
    ).rejects.toThrow("Update Opensteer");
    await expect(readdir(out)).rejects.toThrow(/ENOENT/u);
  });

  it("refuses an archive cut short", async () => {
    const archive = await sourceArchive();
    const raw = await buffer(
      Readable.from([archive]).pipe((await import("node:zlib")).createGunzip()),
    );
    const cut = gzipSync(raw.subarray(0, raw.length - 2048));
    await expect(unpackPlain(Readable.from([cut]), join(root, "out"))).rejects.toThrow(
      ArchiveFormatError,
    );
  });

  describe("a sealed archive", () => {
    const dataKey = Buffer.alloc(32, 3);
    const sealed = async (
      header = { archiveId: manifest.archiveId, deploymentId: manifest.deploymentId },
    ) =>
      buffer(
        Readable.from([await sourceArchive()]).pipe(
          sealArchive(dataKey, header, { chunkBytes: 4096 }),
        ),
      );

    it("unpacks with its data key", async () => {
      const out = join(root, "out");
      const read = await unpackArchive(
        { sealed: Readable.from([await sealed()]), dataKey },
        (value) => stagingUnder(out, {}, value),
      );
      expect(read.manifest).toEqual(manifest);
      expect(read.credentialKey).toEqual(Buffer.alloc(32, 9));
    });

    it("refuses a wrong key before anything is staged", async () => {
      const out = join(root, "out");
      await expect(
        unpackArchive(
          { sealed: Readable.from([await sealed()]), dataKey: Buffer.alloc(32, 4) },
          (value) => stagingUnder(out, {}, value),
        ),
      ).rejects.toThrow(SealedArchiveError);
      await expect(readdir(out)).rejects.toThrow(/ENOENT/u);
    });

    it("refuses a header that names another archive than its manifest", async () => {
      const other = await sealed({
        archiveId: "arc_00000000-0000-4000-8000-0000000000ff",
        deploymentId: manifest.deploymentId,
      });
      await expect(
        unpackArchive({ sealed: Readable.from([other]), dataKey }, (value) =>
          stagingUnder(join(root, "out"), {}, value),
        ),
      ).rejects.toThrow(/header does not match/u);
    });

    it("refuses an archive cut at a chunk boundary, after staging but before returning", async () => {
      const whole = await sealed();
      let offset = 8 + 1 + 4 + 32;
      for (let field = 0; field < 2; field += 1) offset += 2 + whole.readUInt16BE(offset);
      const ends: number[] = [];
      while (offset < whole.length) {
        offset += 5 + whole.readUInt32BE(offset + 1) + 16;
        ends.push(offset);
      }
      const cut = whole.subarray(0, ends.at(-2));
      await expect(
        unpackArchive({ sealed: Readable.from([cut]), dataKey }, (value) =>
          stagingUnder(join(root, "out"), {}, value),
        ),
      ).rejects.toThrow();
    });
  });

  describe("reads to a clean end of the compressed stream", () => {
    const plain = async () =>
      buffer(
        Readable.from([await sourceArchive()]).pipe((await import("node:zlib")).createGunzip()),
      );
    it.each([
      [
        "data after the end marker",
        async () => gzipSync(Buffer.concat([await plain(), Buffer.alloc(512, 1)])),
      ],
      [
        "zero padding after the end marker",
        async () => gzipSync(Buffer.concat([await plain(), Buffer.alloc(512)])),
      ],
      [
        "a second gzip member",
        async () => Buffer.concat([gzipSync(await plain()), gzipSync(Buffer.from("more"))]),
      ],
      [
        "bytes after the gzip stream",
        async () => Buffer.concat([gzipSync(await plain()), Buffer.from("trailing")]),
      ],
      ["a missing gzip footer", async () => gzipSync(await plain()).subarray(0, -8)],
    ])("refuses %s", async (_name, make) => {
      const archive = await make();
      await expect(unpackPlain(Readable.from([archive]), join(root, "out"))).rejects.toThrow();
    });

    it("fails when the source fails after the end marker", async () => {
      const archive = await sourceArchive();
      const failing = Readable.from(
        (async function* () {
          yield archive;
          throw new Error("the source broke");
        })(),
      );
      await expect(unpackPlain(failing, join(root, "out"))).rejects.toThrow("the source broke");
    });
  });

  describe("refuses unsafe entries", () => {
    const entry = (
      path: string,
      type: "File" | "Directory" | "SymbolicLink" | "Link" | "CharacterDevice" | "FIFO",
      body: Buffer = Buffer.alloc(0),
      linkpath?: string,
    ) => {
      const head = Buffer.alloc(512);
      new Header({
        path,
        type,
        mode: 0o644,
        size: type === "File" ? body.length : 0,
        ...(linkpath ? { linkpath } : {}),
      }).encode(head, 0);
      const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
      return Buffer.concat([
        head,
        type === "File" ? body : Buffer.alloc(0),
        type === "File" ? pad : Buffer.alloc(0),
      ]);
    };
    const prefix = () => {
      const json = Buffer.from(JSON.stringify(manifest));
      return Buffer.concat([
        entry("manifest.json", "File", json),
        entry("database.dump", "File", Buffer.from("x")),
      ]);
    };
    const archiveOf = (...entries: Buffer[]) =>
      gzipSync(Buffer.concat([prefix(), ...entries, Buffer.alloc(1024)]));

    it.each([
      ["an absolute path", entry("/etc/passwd", "File", Buffer.from("x"))],
      ["a parent segment", entry("agent-home/../../escape", "File", Buffer.from("x"))],
      ["a path outside the roots", entry("host/keys/host-private.pem", "File", Buffer.from("x"))],
      ["a symlink outside the roots", entry("keys/link", "SymbolicLink", undefined, "/etc/passwd")],
      ["a hard link", entry("agent-home/link", "Link", undefined, "agent-home/run.sh")],
      ["a device", entry("agent-home/tty", "CharacterDevice")],
      ["a fifo", entry("agent-home/pipe", "FIFO")],
      ["a second manifest", entry("manifest.json", "File", Buffer.from("{}"))],
    ])("%s", async (_name, bad) => {
      const out = join(root, "out");
      await expect(unpackPlain(Readable.from([archiveOf(bad)]), out)).rejects.toThrow(
        ArchiveFormatError,
      );
      await expect(stat(join(root, "escape"))).rejects.toThrow();
    });

    it("an archive that does not start with its manifest", async () => {
      const bad = gzipSync(
        Buffer.concat([entry("database.dump", "File", Buffer.from("x")), Buffer.alloc(1024)]),
      );
      await expect(unpackPlain(Readable.from([bad]), join(root, "out"))).rejects.toThrow(
        ArchiveFormatError,
      );
    });

    it("an archive missing a tree its manifest lists", async () => {
      const key = entry("keys/credential-key", "File", Buffer.alloc(32, 9));
      const archive = archiveOf(
        entry("host/plugins/", "Directory"),
        entry("agent-home/", "Directory"),
        key,
      );
      await expect(unpackPlain(Readable.from([archive]), join(root, "out"))).rejects.toThrow(
        /missing a tree/u,
      );
    });

    it("an entry in a tree the manifest does not list", async () => {
      const archive = archiveOf(entry("host/apps/", "Directory"));
      await expect(unpackPlain(Readable.from([archive]), join(root, "out"))).rejects.toThrow(
        /does not list/u,
      );
    });

    it("an entry before its tree's root", async () => {
      const archive = archiveOf(entry("agent-home/a", "File", Buffer.from("x")));
      await expect(unpackPlain(Readable.from([archive]), join(root, "out"))).rejects.toThrow(
        /before its tree's root/u,
      );
    });

    it.each([
      [
        "a symlink in a folder of the Home's own",
        [entry("host/plugins/a", "SymbolicLink", undefined, "/etc")],
      ],
      [
        "a file under a symlink of its own",
        [
          entry("agent-home/", "Directory"),
          entry("agent-home/a", "SymbolicLink", undefined, "/etc"),
          entry("agent-home/a/planted", "File", Buffer.from("x")),
        ],
      ],
    ])("%s", async (_name, bad) => {
      const archive = archiveOf(
        entry("host/plugins/", "Directory"),
        entry("host/attachments/", "Directory"),
        ...bad,
        ...(bad.length === 1 ? [entry("agent-home/", "Directory")] : []),
        entry("keys/credential-key", "File", Buffer.alloc(32, 9)),
      );
      await expect(unpackPlain(Readable.from([archive]), join(root, "out"))).rejects.toThrow(
        ArchiveFormatError,
      );
    });

    it("an archive with no credential key", async () => {
      await expect(unpackPlain(Readable.from([archiveOf()]), join(root, "out"))).rejects.toThrow(
        /credential key/u,
      );
    });
  });
});
