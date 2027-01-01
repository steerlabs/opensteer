import { generateKeyPairSync } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { Header } from "tar";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ArchiveFormatError,
  packArchive,
  packTree,
  unpackArchive,
  unpackTree,
  type ArchiveManifest,
  type ArchiveTreeRoot,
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
  trees: ["host/plugins", "agent-home"],
  database: { postgresMajor: 18, latestMigration: "0154_deployment_epoch" },
};

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "deployment-archive-tree-"));
  await mkdir(join(root, "spool"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function sourceHome(): Promise<string> {
  const home = join(root, "home");
  await mkdir(join(home, "memory", "deep"), { recursive: true });
  await writeFile(join(home, "AGENTS.md"), "be kind\n");
  await chmod(join(home, "AGENTS.md"), 0o640);
  await writeFile(join(home, "memory", "deep", "MEMORY.md"), "remember\n");
  await writeFile(join(home, "big.bin"), Buffer.alloc(5 * 1024 * 1024, 3));
  await mkdir(join(home, "empty"));
  await symlink("/etc/passwd", join(home, "link"));
  return home;
}

async function packed(home: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of packTree("agent-home", home, join(root, "spool"))) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function entry(path: string, type: "File" | "Directory", body = Buffer.alloc(0)): Buffer {
  const block = Buffer.alloc(512);
  new Header({ path, type, mode: 0o600, size: body.byteLength }).encode(block, 0);
  const pad = Buffer.alloc((512 - (body.byteLength % 512)) % 512);
  return Buffer.concat([block, body, pad]);
}
function link(path: string, linkpath: string): Buffer {
  const block = Buffer.alloc(512);
  new Header({ path, type: "SymbolicLink", mode: 0o777, size: 0, linkpath }).encode(block, 0);
  return block;
}
const end = Buffer.alloc(1024);

describe("a single tree", () => {
  it("round-trips one tree through packTree and unpackTree with modes and bytes kept", async () => {
    const home = await sourceHome();
    const tree = await packed(home);
    const staging = join(root, "staging");
    const unpacked = await unpackTree(Readable.from([tree]), "agent-home", staging);
    await unpacked.applyDirectoryModes();
    expect(unpacked.files).toBe(3);
    expect(await readFile(join(staging, "AGENTS.md"), "utf8")).toBe("be kind\n");
    expect((await stat(join(staging, "AGENTS.md"))).mode & 0o777).toBe(0o640);
    expect(await readFile(join(staging, "memory", "deep", "MEMORY.md"), "utf8")).toBe("remember\n");
    expect(
      (await readFile(join(staging, "big.bin"))).equals(Buffer.alloc(5 * 1024 * 1024, 3)),
    ).toBe(true);
    expect((await readdir(join(staging, "empty"))).length).toBe(0);
    expect(await readlink(join(staging, "link"))).toBe("/etc/passwd");
    expect(await readdir(join(root, "spool"))).toEqual([]);
  });

  it("carries links as they are, and never what an outside one points at", async () => {
    const home = await sourceHome();
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "private.txt"), "PRIVATE");
    const far = `../${"ordner-für-später/".repeat(12)}ziel`;
    const links = {
      "CLAUDE.md": "AGENTS.md",
      "memory/up": "../empty",
      "memory/deep/outside": outside,
      dangling: "never/was",
      far,
    };
    for (const [name, target] of Object.entries(links)) await symlink(target, join(home, name));
    const tree = await packed(home);
    expect(tree.includes("PRIVATE")).toBe(false);
    const staging = join(root, "staging");
    const unpacked = await unpackTree(Readable.from([tree]), "agent-home", staging);
    expect(unpacked.files).toBe(3);
    for (const [name, target] of Object.entries(links))
      expect(await readlink(join(staging, name))).toBe(target);
    expect(await readFile(join(staging, "CLAUDE.md"), "utf8")).toBe("be kind\n");
    expect(await readdir(outside)).toEqual(["private.txt"]);
  });

  it("puts names and paths of any length and script where they were, and nothing anywhere else", async () => {
    const home = join(root, "home");
    const paths = [
      `projects/${"n".repeat(120)}/inside.md`,
      `projects/${"f".repeat(130)}.md`,
      `projects/${"deep/".repeat(18)}übung.md`,
      `projects/${"tief/".repeat(40)}${"ü".repeat(90)}.md`,
      "short/ü.md",
    ];
    for (const path of paths) {
      await mkdir(join(home, path, ".."), { recursive: true });
      await writeFile(join(home, path), path);
    }
    const staging = join(root, "staging");
    await unpackTree(Readable.from([await packed(home)]), "agent-home", staging);
    const every = async (directory: string) =>
      (await readdir(directory, { recursive: true })).sort();
    expect(await every(staging)).toEqual(await every(home));
    for (const path of paths) expect(await readFile(join(staging, path), "utf8")).toBe(path);
  });

  it("reads a non-ASCII filename with a legacy signed-byte tar checksum", async () => {
    const file = entry("agent-home/ü.md", "File", Buffer.from("notes"));
    // Older tar writers counted each header byte as a signed char, with spaces for the checksum.
    const header = file.subarray(0, 512);
    header.fill(0x20, 148, 156);
    const sum = new Int8Array(header).reduce((total, byte) => total + byte, 0);
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");

    const staging = join(root, "staging");
    await unpackTree(
      Readable.from([entry("agent-home", "Directory"), file, end]),
      "agent-home",
      staging,
    );
    expect(await readFile(join(staging, "ü.md"), "utf8")).toBe("notes");
  });

  it("carries a link by its own name only, however many point at one folder or at themselves", async () => {
    const home = await sourceHome();
    await symlink(".", join(home, "self"));
    await symlink("loop-b", join(home, "loop-a"));
    await symlink("loop-a", join(home, "loop-b"));
    const staging = join(root, "staging");
    await unpackTree(Readable.from([await packed(home)]), "agent-home", staging);
    expect(await readlink(join(staging, "self"))).toBe(".");
    expect(await readlink(join(staging, "loop-a"))).toBe("loop-b");
  });

  // Whatever the order, nothing is ever written through a link the tree itself brought.
  describe("never writes through a link", () => {
    const x = Buffer.from("x");
    it.each([
      [
        "a file under a link",
        (out: string) => [link("agent-home/a", out), entry("agent-home/a/planted", "File", x)],
      ],
      [
        "a folder in a link's place, then a file in it",
        (out: string) => [
          link("agent-home/a", out),
          entry("agent-home/a", "Directory"),
          entry("agent-home/a/planted", "File", x),
        ],
      ],
      [
        "a link in a folder's place",
        (out: string) => [
          entry("agent-home/a", "Directory"),
          link("agent-home/a", out),
          entry("agent-home/a/planted", "File", x),
        ],
      ],
      [
        "a link inside a link",
        (out: string) => [link("agent-home/a", out), link("agent-home/a/planted", "/etc/passwd")],
      ],
      [
        "a file in a link's place",
        (out: string) => [
          link("agent-home/a", join(out, "planted")),
          entry("agent-home/a", "File", x),
        ],
      ],
      [
        "two links of one name",
        (out: string) => [link("agent-home/a", out), link("agent-home/a", "b")],
      ],
    ] as const)("%s", async (_label, entries) => {
      const outside = join(root, "outside");
      await mkdir(outside);
      await expect(
        unpackTree(
          Readable.from([
            Buffer.concat([entry("agent-home", "Directory"), ...entries(outside), end]),
          ]),
          "agent-home",
          join(root, "staging"),
        ),
      ).rejects.toBeInstanceOf(ArchiveFormatError);
      expect(await readdir(outside)).toEqual([]);
    });
  });

  it.each([
    ["a link as the tree itself", "agent-home", [link("agent-home", "/tmp")]],
    [
      "a link to nothing",
      "agent-home",
      [entry("agent-home", "Directory"), link("agent-home/a", "")],
    ],
    [
      "a link in a folder of the Home's own",
      "host/plugins",
      [entry("host/plugins", "Directory"), link("host/plugins/a", "b")],
    ],
  ] as const)("refuses %s", async (_label, name, entries) => {
    await expect(
      unpackTree(Readable.from([Buffer.concat([...entries, end])]), name, join(root, "staging")),
    ).rejects.toBeInstanceOf(ArchiveFormatError);
  });

  it("never unpacks into a staging folder that already exists", async () => {
    const tree = await packed(await sourceHome());
    await mkdir(join(root, "staging"));
    await expect(
      unpackTree(Readable.from([tree]), "agent-home", join(root, "staging")),
    ).rejects.toThrow();
  });

  it.each([
    ["another tree's entries", [entry("host/plugins", "Directory")]],
    ["a file as the root", [entry("agent-home", "File", Buffer.from("x"))]],
    [
      "a path leaving the tree",
      [entry("agent-home", "Directory"), entry("agent-home/../escape", "File", Buffer.from("x"))],
    ],
    ["a repeated root", [entry("agent-home", "Directory"), entry("agent-home", "Directory")]],
  ] as const)("refuses %s", async (_label, entries) => {
    await expect(
      unpackTree(
        Readable.from([Buffer.concat([...entries, end])]),
        "agent-home",
        join(root, "staging"),
      ),
    ).rejects.toBeInstanceOf(ArchiveFormatError);
  });

  it("refuses a tree cut short or carrying anything after its end", async () => {
    const tree = await packed(await sourceHome());
    await expect(
      unpackTree(
        Readable.from([tree.subarray(0, tree.length - 700)]),
        "agent-home",
        join(root, "a"),
      ),
    ).rejects.toBeInstanceOf(ArchiveFormatError);
    await expect(
      unpackTree(
        Readable.from([Buffer.concat([tree, Buffer.from("more")])]),
        "agent-home",
        join(root, "b"),
      ),
    ).rejects.toBeInstanceOf(ArchiveFormatError);
    await expect(
      unpackTree(Readable.from([end]), "agent-home", join(root, "c")),
    ).rejects.toBeInstanceOf(ArchiveFormatError);
  });

  it("goes into an archive from a stream as if it had been read from a folder here", async () => {
    const home = await sourceHome();
    await mkdir(join(root, "plugins"));
    await writeFile(join(root, "dump"), Buffer.from("PGDMP-fake"));
    const write = async (
      agentHome: { directory: string } | { tree: AsyncIterable<Uint8Array> },
    ) => {
      const output = new PassThrough();
      const archived = buffer(output);
      const report = await packArchive(
        {
          manifest,
          databaseDumpPath: join(root, "dump"),
          trees: [
            { root: "host/plugins", directory: join(root, "plugins") },
            { root: "agent-home", ...agentHome },
          ],
          credentialKey: Buffer.alloc(32, 9),
          spoolDirectory: join(root, "spool"),
        },
        output,
      );
      return { archive: await archived, report };
    };
    const local = await write({ directory: home });
    // Split into odd-sized pieces, as a network would.
    const tree = await packed(home);
    const pieces = [tree.subarray(0, 7), tree.subarray(7, 70_001), tree.subarray(70_001)];
    const relayed = await write({ tree: Readable.from(pieces) });
    expect(relayed.report.files).toBe(local.report.files);
    expect(relayed.report.bytes).toBe(local.report.bytes);
    const out = join(root, "out");
    await unpackArchive({ unauthenticatedPlain: Readable.from([relayed.archive]) }, async () => {
      await mkdir(out);
      return {
        databaseDumpPath: join(out, "database.dump"),
        trees: {
          "host/plugins": join(out, "plugins"),
          "agent-home": join(out, "home"),
        } as Record<ArchiveTreeRoot, string>,
      };
    });
    expect(await readFile(join(out, "home", "memory", "deep", "MEMORY.md"), "utf8")).toBe(
      "remember\n",
    );
    expect((await stat(join(out, "home", "AGENTS.md"))).mode & 0o777).toBe(0o640);
    expect(await readlink(join(out, "home", "link"))).toBe("/etc/passwd");
  });

  it("fails the archive when a streamed tree is not one", async () => {
    await mkdir(join(root, "plugins"));
    await writeFile(join(root, "dump"), Buffer.from("PGDMP-fake"));
    const output = new PassThrough();
    output.resume();
    await expect(
      packArchive(
        {
          manifest,
          databaseDumpPath: join(root, "dump"),
          trees: [
            { root: "host/plugins", directory: join(root, "plugins") },
            {
              root: "agent-home",
              tree: Readable.from([
                Buffer.concat([entry("agent-home", "Directory"), entry("host/plugins/x", "File")]),
              ]),
            },
          ],
          credentialKey: Buffer.alloc(32, 9),
          spoolDirectory: join(root, "spool"),
        },
        output,
      ),
    ).rejects.toBeInstanceOf(ArchiveFormatError);
  });
});
