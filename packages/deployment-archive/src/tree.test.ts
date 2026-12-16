import { generateKeyPairSync } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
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
    await expect(stat(join(staging, "link"))).rejects.toThrow();
    expect(await readdir(join(root, "spool"))).toEqual([]);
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
