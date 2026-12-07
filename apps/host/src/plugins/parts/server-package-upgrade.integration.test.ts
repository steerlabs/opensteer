import {
  pluginPackageFormat,
  pluginSnapshotDigest,
  readPluginSnapshot,
  readVerifiedPluginSnapshot,
} from "@opensteer/agent-plugins";
import { PluginStore, serverSnapshotDigest } from "@opensteer/database";
import { sql } from "kysely";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tabDatabaseFixture } from "../../tabs/tab-service.integration.test-support.js";
import { ServerSources, type ServerSourceOptions } from "./server-source.js";

const integration = describe.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL);
integration("a package stored before its version recorded the format of its digest", () => {
  it("is stored again once under the digest its files make today, and what named it names that", async () => {
    const f = await tabDatabaseFixture();
    const packages = await mkdtemp(join(tmpdir(), "package-upgrade-"));
    /** A package's files, stored under `name(files)`: the digest a release gave them. */
    const stored = async (
      files: Record<string, string>,
      name: (files: Awaited<ReturnType<typeof readPluginSnapshot>>) => string,
    ) => {
      const source = await mkdtemp(join(packages, "source-"));
      for (const [path, text] of Object.entries(files)) {
        await mkdir(join(source, path, ".."), { recursive: true });
        await writeFile(join(source, path), text, { mode: path.endsWith(".sh") ? 0o700 : 0o600 });
      }
      const read = await readPluginSnapshot(source);
      const digest = name(read);
      await rename(source, join(packages, digest));
      return { digest, today: pluginSnapshotDigest(read) };
    };
    // As the last Stable (0.1.685, schema 0035) named a package: paths, modes and bytes run
    // together. No reader accepts that digest now.
    const earlier = (files: Awaited<ReturnType<typeof readPluginSnapshot>>) => {
      const hash = createHash("sha256");
      for (const file of files.toSorted((left, right) => left.path.localeCompare(right.path)))
        hash
          .update(file.path)
          .update("\0")
          .update(String(file.mode))
          .update("\0")
          .update(file.bytes);
      return hash.digest("hex");
    };
    const skills = await stored(
      { "skills/sample/SKILL.md": "# Sample", "run.sh": "echo" },
      earlier,
    );
    const server = await stored({ "server.js": "process.stdin.resume()" }, earlier);
    const current = await stored({ "skills/now/SKILL.md": "# Now" }, pluginSnapshotDigest);
    const lost = "f".repeat(64);
    expect(new Set([skills.digest, skills.today, server.digest, server.today]).size).toBe(4);
    const launch = (packageDigest: string) => ({
      kind: "launch",
      dataKey: "tv-data",
      launch: { type: "stdio", command: "node", args: ["server.js"], env: {}, packageDigest },
      snapshotDigest: packageDigest,
    });
    const plugin = async (
      id: string,
      version: { digest: string; format: string | null; server?: object },
    ) => {
      await f.database.transaction().execute(async (tx) => {
        await sql`insert into plugins
          (id, owner_id, name, source, latest_version, active_version, created_at, updated_at)
          values (${id}, ${f.ownerId}, ${id}, '{"origin":"package"}', 1, 1, now(), now())`.execute(
          tx,
        );
        await sql`insert into plugin_versions
          (plugin_id, version, package_digest, package_format, package_manifest, server, created_at)
          values (${id}, 1, ${version.digest}, ${version.format},
            ${JSON.stringify({ name: id, skills: ["sample"] })}::jsonb,
            ${version.server ? JSON.stringify(version.server) : null}::jsonb, now())`.execute(tx);
      });
    };
    await plugin("skills", { digest: skills.digest, format: null });
    await plugin("tv", { digest: server.digest, format: null, server: launch(server.digest) });
    await plugin("current", { digest: current.digest, format: pluginPackageFormat });
    await plugin("lost", { digest: lost, format: null });
    await sql`insert into plugin_servers
      (plugin_id, computer_id, version, generation, desired_state, launch_digest)
      values ('tv', ${f.runnerId}, 1, 3, 'running', ${server.digest})`.execute(f.database);
    const store = new PluginStore(f.database);
    const rows = () =>
      f.database
        .selectFrom("pluginVersions")
        .select(["pluginId", "version", "packageDigest", "packageFormat", "server"])
        .orderBy("pluginId")
        .execute();
    const before = await rows();
    /** What a Run with these packages pinned is given. */
    const sources = (pluginDigests: readonly string[]) =>
      new ServerSources({
        snapshotDirectory: packages,
        runner: {} as ServerSourceOptions["runner"],
        canFetchSnapshot: async () => false,
        runs: {
          tokens: { authenticate: async () => ({ pluginDigests }) } as unknown as NonNullable<
            ServerSourceOptions["runs"]
          >["tokens"],
          stillGranted: async () => true,
        },
        packages: store,
      });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // What the update leaves: the Run that pins the package cannot read it.
      await expect(sources([skills.digest]).snapshotForRun("run", skills.digest)).rejects.toThrow(
        "do not match its digest",
      );
      expect(await store.packagesWithoutFormat()).toEqual(
        [lost, server.digest, skills.digest].toSorted(),
      );

      // What the Host does as it starts, and again at its next start.
      await sources([]).upgradePackages();
      expect(warn).toHaveBeenCalledTimes(1);
      await sources([]).upgradePackages();

      // The same versions, under today's digest: nothing new was published or activated.
      expect(await rows()).toEqual([
        before.find(({ pluginId }) => pluginId === "current"),
        before.find(({ pluginId }) => pluginId === "lost"),
        {
          pluginId: "skills",
          version: 1,
          packageDigest: skills.today,
          packageFormat: pluginPackageFormat,
          server: null,
        },
        {
          pluginId: "tv",
          version: 1,
          packageDigest: server.today,
          packageFormat: pluginPackageFormat,
          server: launch(server.today),
        },
      ]);
      // Files that are gone stay named as they were, and are tried again at each start.
      expect(await store.packagesWithoutFormat()).toEqual([lost]);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(
        await f.database
          .selectFrom("plugins")
          .select(["id", "activeVersion", "latestVersion"])
          .where("id", "in", ["skills", "tv"])
          .orderBy("id")
          .execute(),
      ).toEqual([
        { id: "skills", activeVersion: 1, latestVersion: 1 },
        { id: "tv", activeVersion: 1, latestVersion: 1 },
      ]);
      // The server's placement and its launch name the package the Host can now deliver.
      const tv = await store.get(f.ownerId, "tv");
      expect(serverSnapshotDigest(tv!.version!.server!)).toBe(server.today);
      expect(tv?.placement).toMatchObject({
        version: 1,
        generation: 3,
        launchDigest: server.today,
      });
      // A Run is given the packages by the digests it now pins: the same files and modes.
      const installed = await store.packages(f.ownerId);
      expect(installed).toEqual([
        { id: "current", name: "current", digest: current.digest },
        { id: "lost", name: "lost", digest: lost },
        { id: "skills", name: "skills", digest: skills.today },
        { id: "tv", name: "tv", digest: server.today },
      ]);
      expect(
        await sources(installed.map(({ digest }) => digest)).snapshotForRun("run", skills.today),
      ).toEqual([
        { path: "run.sh", mode: 0o700, content: Buffer.from("echo").toString("base64") },
        {
          path: "skills/sample/SKILL.md",
          mode: 0o600,
          content: Buffer.from("# Sample").toString("base64"),
        },
      ]);
      expect(
        (await readVerifiedPluginSnapshot(join(packages, server.today), server.today)).map(
          ({ path }) => path,
        ),
      ).toEqual(["server.js"]);
    } finally {
      warn.mockRestore();
      await rm(packages, { recursive: true, force: true });
    }
  });
});
