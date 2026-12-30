import { generateKeyPairSync } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { Header } from "tar";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EntryCount, FolderModes, padding } from "./container.js";
import {
  archiveTreeRoots,
  DiskTooFullError,
  RoomLeft,
  unpackArchive,
  type ArchiveManifest,
  type ArchiveTreeRoot,
  type DiskRoom,
} from "./index.js";

const MiB = 1024 * 1024;
/** What stays free on every disk. */
const kept = 256 * MiB;
/** How often the disk is looked at here. */
const everyBytes = 64 * 1024;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "archive-room-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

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
  trees: ["agent-home"],
  database: { postgresMajor: 18, latestMigration: "0154_deployment_transfer" },
};

interface Entry {
  readonly path: string;
  readonly type?: "Directory" | "SymbolicLink";
  /** So many zeros. */
  readonly size?: number;
}

function* entry(path: string, body: Buffer | number, type: "File" | "Directory" | "SymbolicLink") {
  const size = typeof body === "number" ? body : body.byteLength;
  const header = Buffer.alloc(512);
  const link = type === "SymbolicLink" ? { linkpath: "elsewhere" } : {};
  new Header({ path, type, mode: 0o700, size, ...link }).encode(header, 0);
  yield header;
  if (typeof body === "number") {
    const zeros = Buffer.alloc(MiB);
    for (let left = body; left > 0; left -= MiB) yield zeros.subarray(0, Math.min(left, MiB));
  } else yield body;
  yield padding(size);
}

/** An archive written entry by entry, with a database of so many zeros. */
async function packed(database: number, home: Iterable<Entry>): Promise<string> {
  const path = join(root, "archive");
  await pipeline(
    function* () {
      yield* entry("manifest.json", Buffer.from(JSON.stringify(manifest)), "File");
      yield* entry("database.dump", database, "File");
      yield* entry("agent-home", 0, "Directory");
      for (const { path: name, size = 0, type = "File" } of home)
        yield* entry(`agent-home/${name}`, size, type);
      yield* entry("keys/credential-key", Buffer.alloc(32, 9), "File");
      yield Buffer.alloc(1024);
    },
    createGzip(),
    createWriteStream(path),
  );
  return path;
}

/** Unpacks onto a disk with this much left at first, where every entry takes a block of its own. */
async function unpack(path: string, left: DiskRoom, rememberedBytes?: number) {
  const into = join(root, "into");
  await mkdir(into);
  const trees = Object.fromEntries(
    archiveTreeRoots.map((name) => [name, join(into, name.replace("/", "-"))]),
  ) as Record<ArchiveTreeRoot, string>;
  const written = async () => {
    const names = await readdir(into, { recursive: true });
    let bytes = names.length * 4_096;
    for (const name of ["database.dump", "agent-home/large"])
      if (names.includes(name)) bytes += (await stat(join(into, name))).size;
    return { bytes, entries: names.length };
  };
  const unpacking = unpackArchive(
    { unauthenticatedPlain: createReadStream(path) },
    async () => ({ databaseDumpPath: join(into, "database.dump"), trees }),
    {
      room: {
        everyBytes,
        free: async () => {
          const { bytes, entries } = await written();
          return { bytes: left.bytes - bytes, entries: left.entries - entries };
        },
      },
      ...(rememberedBytes ? { rememberedBytes } : {}),
    },
  );
  return { unpacking, written };
}

const plenty = Number.POSITIVE_INFINITY;
function* many(count: number, one: (at: number) => Entry): Generator<Entry> {
  for (let at = 0; at < count; at += 1) yield one(at);
}
const deep = (at: number): Entry => ({ path: `${at}/${"a/".repeat(40)}f` });

it.each([
  ["a large database", 40 * MiB, () => [], { bytes: kept + 8 * MiB, entries: plenty }],
  [
    "one large file",
    1,
    () => [{ path: "large", size: 40 * MiB }],
    { bytes: kept + 8 * MiB, entries: plenty },
  ],
  [
    "many empty files",
    1,
    () => many(200, (at) => ({ path: `${at}` })),
    { bytes: kept + 256 * 1024, entries: plenty },
  ],
  [
    "many folders",
    1,
    () => many(200, (at) => ({ path: `${at}`, type: "Directory" as const })),
    { bytes: kept + 256 * 1024, entries: plenty },
  ],
  [
    "files that each bring many folders",
    1,
    () => many(10, deep),
    { bytes: kept + 256 * 1024, entries: plenty },
  ],
  [
    "many links",
    1,
    () => many(200, (at) => ({ path: `${at}`, type: "SymbolicLink" as const })),
    { bytes: kept + 256 * 1024, entries: plenty },
  ],
  [
    "more files than the disk can count",
    1,
    () => many(200, (at) => ({ path: `${at}` })),
    { bytes: plenty, entries: 10_050 },
  ],
] as const)("ends before the disk is full with %s", async (_what, database, home, left) => {
  const path = await packed(database, home());
  const { unpacking, written } = await unpack(path, left);
  await expect(unpacking).rejects.toThrow(DiskTooFullError);
  const taken = await written();
  expect(left.bytes - taken.bytes).toBeGreaterThanOrEqual(kept - 2 * everyBytes);
  expect(left.entries - taken.entries).toBeGreaterThan(9_900);
});

it("unpacks what fits", async () => {
  const path = await packed(10 * MiB, [
    ...many(50, (at) => ({ path: `${at}` })),
    { path: "large", size: 10 * MiB },
  ]);
  const { unpacking, written } = await unpack(path, { bytes: kept + 22 * MiB, entries: 10_100 });
  await unpacking;
  // The database, Agent home itself, and what is in it.
  expect((await written()).entries).toBe(53);
});

it("remembers only so much of an archive's names", async () => {
  const path = await packed(1, many(100, deep));
  const { unpacking } = await unpack(path, { bytes: plenty, entries: plenty }, 100_000);
  await expect(unpacking).rejects.toThrow("too many files and folders");
});

it("remembers the folders of a large home, and no more than there is memory for", () => {
  const home = new EntryCount();
  const usual =
    "/var/lib/opensteer/agent-home/projects/one-of-many/node_modules/a-package/dist/lib";
  for (let at = 0; at < 500_000; at += 1) home.remember(usual, usual);
  const long = new EntryCount();
  const longest = "a".repeat(4_096);
  expect(() => {
    for (let at = 0; at < 100_000; at += 1) long.remember(longest);
  }).toThrow("too many files and folders");
});

it("counts the names of files that are written down, over all of them", async () => {
  // Files may take twice as much as is remembered of folders and links.
  const names = new EntryCount(undefined, 100_000);
  const add = (count: number) => {
    for (let at = 0; at < count; at += 1) names.file(`/a/folder/of/a/home/file-${1_000 + at}`);
  };
  add(1_000);
  expect(() => add(1_000)).toThrow("too many files and folders");

  const path = await packed(
    1,
    many(60, (at) => ({ path: `${at}${"n".repeat(80)}` })),
  );
  const [file, remember] = [
    vi.spyOn(EntryCount.prototype, "file"),
    vi.spyOn(EntryCount.prototype, "remember"),
  ];
  try {
    const { unpacking } = await unpack(path, { bytes: plenty, entries: plenty }, 5_000);
    await expect(unpacking).rejects.toThrow("too many files and folders");
    // It is the files that are too many: the one folder they are in is not.
    expect(file.mock.results.at(-1)?.type).toBe("throw");
    expect(remember.mock.results.map(({ type }) => type)).not.toContain("throw");
  } finally {
    file.mockRestore();
    remember.mockRestore();
  }
});

it("gives each folder's mode with its path taken apart, the deepest first", () => {
  const modes = new FolderModes();
  modes.set("agent-home", [], 0o755);
  modes.set("host/plugins", ["a", "b"], 0o500);
  modes.set("agent-home", ["c"], 0o700);
  modes.set("agent-home", ["c"], 0o750);
  expect(modes.list()).toEqual([
    { root: "host/plugins", segments: ["a", "b"], mode: 0o500 },
    { root: "agent-home", segments: ["c"], mode: 0o750 },
    { root: "agent-home", segments: [], mode: 0o755 },
  ]);
  expect(JSON.parse(JSON.stringify(modes.list()[0]))).toEqual({
    root: "host/plugins",
    segments: ["a", "b"],
    mode: 0o500,
  });
});

it("ends the work of others before the disk is full, and leaves it alone otherwise", async () => {
  let bytes = plenty;
  const room = new RoomLeft({ free: async () => ({ bytes, entries: plenty }) });
  await expect(room.during(root, async () => "done")).resolves.toBe("done");
  const ended = room.during(
    root,
    (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
      }),
  );
  bytes = kept - 1;
  await expect(ended).rejects.toThrow(DiskTooFullError);
});
