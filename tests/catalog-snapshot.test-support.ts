/** Snapshots held in memory, as tests change and read them, and a key that signs them. */
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DefaultPlugin } from "@opensteer/plugin-engine-catalog/defaults";
import { catalogBlobPath, catalogSignaturePath } from "@opensteer/plugin-engine-catalog/feed";
import {
  buildSnapshot,
  checkContent,
  serialize,
  setProblems,
  sha256,
  type LocalPlugin,
  type SnapshotInput,
} from "../scripts/catalog-snapshot/core.ts";
import { listTree, treeWriter } from "../scripts/catalog-snapshot/disk.ts";
import { publicKeyOf } from "../scripts/catalog-snapshot/sign.ts";

type Files = ReadonlyMap<string, Uint8Array>;

/** `buildSnapshot` with every file it writes; an app it copies is `archive`, or one of `shipped`. */
export async function buildFiles(
  input: Omit<SnapshotInput, "epoch" | "write" | "shipped"> & {
    epoch?: number;
    archive?: Uint8Array;
    shipped?: Files;
  },
) {
  const files = new Map<string, Uint8Array>();
  const { archive, shipped = new Map(), ...rest } = input;
  const result = await buildSnapshot({
    epoch: 1,
    write: async (path, bytes) => void files.set(path, bytes),
    ...(archive
      ? {
          copyApp: async (_id, path) => {
            files.set(path, archive);
            return { sha256: sha256(archive), bytes: archive.byteLength };
          },
        }
      : {}),
    shipped: [...shipped].map(([path, bytes]) => [
      path,
      async () => {
        files.set(path, bytes);
        return { sha256: sha256(bytes), bytes: bytes.byteLength };
      },
    ]),
    ...rest,
  });
  return { ...result, files };
}

export function snapshotProblems(files: Files) {
  return setProblems({
    manifest: files.get("manifest.json") ?? new Uint8Array(),
    index: files.get("index.json"),
    records: new Map(
      [...files]
        .filter(([path]) => path !== "manifest.json" && path !== catalogSignaturePath)
        .map(([path, bytes]) => [path, { sha256: sha256(bytes), bytes: bytes.byteLength }]),
    ),
    content: (path, entry) => checkContent(path, files.get(path)!, entry),
  });
}

export async function writeTree(directory: string, files: Files) {
  await mkdir(directory, { recursive: true });
  const write = treeWriter(directory);
  for (const [path, bytes] of files) await write(path, bytes);
}
export async function readTree(directory: string) {
  const files = new Map<string, Uint8Array>();
  for (const path of await listTree(directory))
    files.set(path, new Uint8Array(await readFile(join(directory, path))));
  return files;
}

/** A key only a test pins. */
export function testKey() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return {
    pem,
    keys: [publicKeyOf(pem)],
    sign: (files: Files) =>
      new Map(files).set(
        catalogSignaturePath,
        Buffer.from(sign(null, files.get("index.json")!, privateKey).toString("base64")),
      ),
  };
}

/** A Mac plugin whose app is `archive`, as the lock holds one. */
export function macPlugin(archive: Uint8Array, build = 1): LocalPlugin {
  const id = "demo-mac";
  const hash = sha256(archive);
  const document = {
    package: `@opensteer-plugins/${id}`,
    server: {
      kind: "app" as const,
      platforms: ["macos"] as ["macos"],
      launch: {
        type: "mac-app" as const,
        bundleId: `com.opensteer.plugin.${id}`,
        name: "Opensteer Demo",
        url: `https://catalog.opensteer.com/${catalogBlobPath(hash)}`,
        sha256: hash,
        size: archive.byteLength,
        build,
      },
    },
    tools: [
      {
        name: "export",
        description: "Export a file.",
        inputSchema: { type: "object" },
        _meta: { "opensteer/files": "receive" },
      },
    ],
  };
  const plugin: Extract<DefaultPlugin, { entry: { platforms: unknown } }> = {
    entry: {
      id,
      name: "Demo on a Mac",
      description: "Runs on a Mac",
      icons: [],
      platforms: ["macos"],
      minimumOS: "14.0",
      permissions: ["calendars"],
      size: archive.byteLength,
      sha256: sha256(serialize(document)),
    },
    document,
  };
  return { plugin, icon: { extension: "svg", bytes: new TextEncoder().encode("<svg/>") } };
}
