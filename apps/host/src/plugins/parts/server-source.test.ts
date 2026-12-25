import { generateKeyPairSync } from "node:crypto";
import { SignedTokenService } from "../../identity/host-keys.js";
import { createId } from "@opensteer/core";
import { RunnerConnectionIdSchema } from "@opensteer/protocol";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  localServerRegistrationFile,
  packageRegisteredServer,
  pluginSnapshotDigest,
  readPluginSnapshot,
  storePluginSnapshot,
} from "@opensteer/agent-plugins";
import { RunnerIdSchema } from "@opensteer/core";
import { createAppArchive, extractAppArchive } from "@opensteer/shared/appArchive";
import { describe, expect, it } from "vitest";
import {
  serverFolderRelativeSegments,
  collectAppSources,
  ServerSources,
  type ServerSnapshotInput,
} from "./server-source.js";
const syncIdentity = {
  runnerId: createId("runner"),
  bootId: "test-boot",
  connectionId: RunnerConnectionIdSchema.parse("rcn_00000000-0000-4000-8000-000000000000"),
};
const syncSigner = new SignedTokenService(generateKeyPairSync("ed25519"), {
  deploymentId: createId("deployment"),
  hostInstanceId: createId("hostInstance"),
});
const syncSnapshot = (sources: ServerSources, digest: string) =>
  sources.syncSnapshot(sources.issueRunnerSyncToken(syncIdentity).token, digest);

function fakeHomeFiles(
  tree: Record<string, string>,
  executables: ReadonlySet<string> = new Set(),
  executableMode = 0o755,
): ServerSnapshotInput["files"] {
  const dirs = new Map<string, Map<string, "file" | "directory">>();
  const ensureDir = (dir: string) => {
    let map = dirs.get(dir);
    if (!map) {
      map = new Map();
      dirs.set(dir, map);
    }
    return map;
  };
  ensureDir("");
  for (const fullPath of Object.keys(tree)) {
    const parts = fullPath.split("/");
    let cur = "";
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]!;
      const isFile = index === parts.length - 1;
      ensureDir(cur).set(part, isFile ? "file" : "directory");
      cur = cur ? `${cur}/${part}` : part;
      if (!isFile) ensureDir(cur);
    }
  }

  return {
    async list(input) {
      const children = dirs.get(input.parentKey);
      if (!children) throw new Error(`Missing dir ${input.parentKey}`);
      return {
        parentKey: input.parentKey,
        rootScope: "scope_1",
        revision: "rev_1",
        cursor: null,
        entries: [...children.entries()].map(([name, kind]) => {
          const key = input.parentKey ? `${input.parentKey}/${name}` : name;
          const isExec = kind === "file" && executables.has(key);
          return {
            key,
            name,
            kind,
            executable: isExec,
            hidden: name.startsWith("."),
            mode: kind === "file" ? (isExec ? executableMode : 0o644) : 0o755,
            revision: `scope_1:rev_${key}`,
            sizeBytes: kind === "file" ? Buffer.byteLength(tree[key]!, "utf8") : 0,
            modifiedAt: "2026-12-03T00:00:00.000Z",
          };
        }),
      };
    },
    async download(key) {
      const content = tree[key];
      if (content === undefined) return new Response("not found", { status: 404 });
      return new Response(content, { status: 200 });
    },
  };
}

describe("app-snapshot", () => {
  const computerId = RunnerIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111");

  it("resolves app folders inside Agent home and rejects traversal", () => {
    expect(
      serverFolderRelativeSegments(
        { computerId, path: "/Users/me/Opensteer/Workspaces/main" },
        { computerId, path: "/Users/me/Opensteer/Workspaces/main/erdos-617-explorer" },
      ),
    ).toEqual(["erdos-617-explorer"]);

    expect(() =>
      serverFolderRelativeSegments(
        { computerId, path: "/Users/me/Opensteer/Workspaces/main" },
        { computerId, path: "/Users/me/Secret" },
      ),
    ).toThrow(/Agent home/u);
  });

  it("packages server files while excluding .env secrets and local dependency folders", async () => {
    const files = fakeHomeFiles({
      "erdos-617-explorer/server.py": "print('ok')\n",
      "erdos-617-explorer/index.html": "<h1>Proof</h1>",
      "erdos-617-explorer/data/seed.json": '{"ready":true}',
      "erdos-617-explorer/.env": "SECRET_KEY=should_never_upload",
      "erdos-617-explorer/.env.local": "LOCAL_SECRET=nope",
      "erdos-617-explorer/.env.example": "WEBHOOK_URL=",
      "erdos-617-explorer/.venv/bin/python": "binary",
      "erdos-617-explorer/__pycache__/server.cpython-312.pyc": "bytecode",
      "erdos-617-explorer/node_modules/pkg/index.js": "dep",
      "erdos-617-explorer/.git/HEAD": "ref: refs/heads/main",
    });

    const snapshot = await archiveFolder({
      files,
      agentHome: { computerId, path: "/Users/me/Opensteer/Workspaces/main" },
      folder: { computerId, path: "/Users/me/Opensteer/Workspaces/main/erdos-617-explorer" },
    });

    const extracted = extractAppArchive(snapshot.archive);
    expect(extracted.map((entry) => entry.path)).toEqual([
      ".env.example",
      "data/seed.json",
      "index.html",
      "server.py",
    ]);
  });

  it("preserves executable mode on extensionless launchers and scripts", async () => {
    const files = fakeHomeFiles(
      {
        "launcher-app/bin/start": "#!/usr/bin/env python3\nprint('ok')\n",
        "launcher-app/README.md": "docs\n",
      },
      new Set(["launcher-app/bin/start"]),
    );

    const snapshot = await archiveFolder({
      files,
      agentHome: { computerId, path: "/Users/me/Opensteer/Workspaces/main" },
      folder: { computerId, path: "/Users/me/Opensteer/Workspaces/main/launcher-app" },
    });

    const extracted = extractAppArchive(snapshot.archive);
    expect(extracted.find((entry) => entry.path === "bin/start")?.mode).toBe(0o755);
    expect(extracted.find((entry) => entry.path === "README.md")?.mode).toBe(0o644);
  });

  it("synthesizes missing launch bits only for Windows sources", async () => {
    const files = fakeHomeFiles({ start: "launch" }, new Set(["start"]), 0o644);
    for (const [path, mode] of [
      ["/Users/me/work", 0o644],
      ["C:\\work", 0o744],
    ] as const) {
      const folder = { computerId, path };
      const entries = await collectAppSources({ agentHome: folder, folder, files, launch: true });
      expect(entries[0]?.mode).toBe(mode);
    }
  });
});

describe("Run package authorization", () => {
  /** The Run's side of the package store, for a Run whose token pins `pluginDigests`. */
  const pinned = (snapshotDirectory: string, pluginDigests: readonly string[]) =>
    new ServerSources({
      snapshotDirectory,
      runner: { tokens: syncSigner },
      canFetchSnapshot: async () => false,
      sync: {
        isCurrent: (identity) => identity.connectionId === syncIdentity.connectionId,
        versions: async () => pluginDigests.map((digest) => ({ digest })),
      },
    });

  it("refuses any digest outside the frozen pinned set, including an empty set", async () => {
    const digest = "a".repeat(64);
    for (const pluginDigests of [[], ["b".repeat(64)]])
      await expect(syncSnapshot(pinned("/unused", pluginDigests), digest)).rejects.toMatchObject({
        code: "not_found",
      });
  });

  it.skipIf(process.platform === "win32")(
    "publishes a new Mac launch package that a package/2 Runner can verify",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "server-source-"));
      try {
        const home = { computerId: syncIdentity.runnerId, path: "/Users/me/work" };
        const digest = await pinned(root, []).snapshot(
          {
            files: fakeHomeFiles({ "server/aux.txt": "text", "server/data:1": "data" }),
            agentHome: home,
            folder: { ...home, path: home.path + "/server" },
          },
          { name: "server", launch: { command: "node" } },
        );
        // Calculated with the package/2 implementation in 14064d1b82.
        expect(digest).toBe("1c120f2f214a24a80395794c5146721671edc92910faecfdf70d6d2b70c1020f");
        const delivered = await syncSnapshot(pinned(root, [digest]), digest);
        expect(delivered).toHaveLength(3);
        expect(delivered).toEqual(
          expect.arrayContaining([
            { path: "aux.txt", mode: 0o644, content: Buffer.from("text").toString("base64") },
            { path: "data:1", mode: 0o644, content: Buffer.from("data").toString("base64") },
            expect.objectContaining({ path: "local-server-registration.json", mode: 0o600 }),
          ]),
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("serves the pinned immutable whole package, retaining sibling files and file modes", async () => {
    const root = await mkdtemp(join(tmpdir(), "server-source-"));
    try {
      const source = join(root, "source");
      await mkdir(source);
      await writeFile(join(source, "sibling.sh"), "echo sibling", { mode: 0o700 });
      const digest = pluginSnapshotDigest(await readPluginSnapshot(source));
      await rename(source, join(root, digest));
      const service = pinned(root, [digest]);
      const previous = service.issueRunnerSyncToken({
        ...syncIdentity,
        connectionId: RunnerConnectionIdSchema.parse("rcn_00000000-0000-4000-8000-000000000001"),
      });
      await expect(service.syncSnapshot(previous.token, digest)).rejects.toMatchObject({
        code: "not_found",
      });
      expect(await syncSnapshot(service, digest)).toEqual([
        {
          path: "sibling.sh",
          mode: 0o700,
          content: Buffer.from("echo sibling").toString("base64"),
        },
      ]);
      // A package altered after it was stored is never delivered as the digest it no longer is.
      await writeFile(join(root, digest, "sibling.sh"), "echo altered", { mode: 0o700 });
      await expect(syncSnapshot(service, digest)).rejects.toThrow("That item is unavailable.");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("writes local-server-registration.json for legacy launch packages missing it on upgradePackages()", async () => {
    const root = await mkdtemp(join(tmpdir(), "server-source-legacy-"));
    try {
      // A legacy launch plugin package (e.g., Apple TV installed before the server change):
      // it holds server.js and mcp.json, already under the current digest format, with no
      // local-server-registration.json.
      const stored = await storePluginSnapshot(root, [
        { path: "server.js", mode: 0o644, bytes: Buffer.from("process.stdin.resume()") },
        { path: "mcp.json", mode: 0o644, bytes: Buffer.from("{}") },
      ]);
      const from = stored.split("/").at(-1)!;
      // Without repair, the Runner's packageRegisteredServer fails with ENOENT.
      await expect(packageRegisteredServer(stored, join(root, "plugin-data"))).rejects.toThrow(
        localServerRegistrationFile,
      );

      let currentDigest = from;
      const launch = {
        type: "stdio" as const,
        command: "node",
        args: ["server.js"],
        cwd: "${PLUGIN_ROOT}",
        env: { PATH: "/usr/bin:/bin" },
        packageDigest: from,
      };
      const renamed: Array<{ pluginId: string; version: number; from: string; to: string }> = [];
      const sources = new ServerSources({
        snapshotDirectory: root,
        runner: { tokens: syncSigner },
        canFetchSnapshot: async () => false,
        packages: {
          packagesWithoutFormat: async () => [],
          renamePackage: async () => {},
          launchServerPackages: async () => [
            { pluginId: "app_tv", version: 1, digest: currentDigest, launch },
          ],
          renameLaunchPackage: async (input) => {
            renamed.push({
              pluginId: input.pluginId,
              version: input.version,
              from: input.from,
              to: input.to,
            });
            currentDigest = input.to;
          },
        } as never,
      });

      await sources.upgradePackages();
      expect(renamed).toHaveLength(1);
      expect(renamed[0]).toMatchObject({ pluginId: "app_tv", version: 1, from });
      expect(currentDigest).not.toBe(from);

      // The repaired package passes the Runner's exact packageRegisteredServer check.
      const registered = await packageRegisteredServer(
        join(root, currentDigest),
        join(root, "plugin-data"),
      );
      expect(registered).toMatchObject({
        type: "stdio",
        command: "node",
        args: ["server.js"],
        env: { PATH: "/usr/bin:/bin" },
      });

      // Running upgradePackages() a second time is a no-op once the registration exists.
      await sources.upgradePackages();
      expect(renamed).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function archiveFolder(input: ServerSnapshotInput) {
  return createAppArchive(await collectAppSources(input));
}
