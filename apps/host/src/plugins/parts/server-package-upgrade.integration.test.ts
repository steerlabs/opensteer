import { generateKeyPairSync } from "node:crypto";
import { SignedTokenService } from "../../identity/host-keys.js";
import { createId } from "@opensteer/core";
import { RunnerConnectionIdSchema } from "@opensteer/protocol";
import {
  localServerRegistrationFile,
  packageRegisteredServer,
  pluginPackageFormat,
  pluginSnapshotDigest,
  readPluginSnapshot,
  readVerifiedPluginSnapshot,
} from "@opensteer/agent-plugins";
import { PluginStore, serverSnapshotDigest } from "@opensteer/database";
import { sql } from "kysely";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tabDatabaseFixture } from "../../tabs/tab-service.integration.test-support.js";
import { ServerSources } from "./server-source.js";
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
    const server = await stored(
      { "server.js": "process.stdin.resume()", "bin/tv.sh": "node server.js" },
      earlier,
    );
    const current = await stored({ "skills/now/SKILL.md": "# Now" }, pluginSnapshotDigest);
    // Named by today's digest, without a registration, and one of its files is no longer that one.
    const altered = await stored(
      { "server.js": "process.stdin.resume()", "bin/tv.sh": "node server.js # altered" },
      pluginSnapshotDigest,
    );
    await writeFile(join(packages, altered.digest, "server.js"), "process.exit()");
    // Without a format, and one of its files was lost, as in a copy that was cut short.
    const cut = await stored(
      { "server.js": "process.stdin.resume()", "bin/tv.sh": "node server.js # cut" },
      earlier,
    );
    await rm(join(packages, cut.digest, "server.js"));
    const lost = "f".repeat(64);
    expect(new Set([skills.digest, skills.today, server.digest, server.today]).size).toBe(4);
    const launch = (packageDigest: string) => ({
      kind: "launch",
      dataKey: "tv-data",
      // As those releases recorded one: its own program and folders by their place in the package.
      launch: {
        type: "stdio",
        command: "${PLUGIN_ROOT}/bin/tv.sh",
        args: ["${PLUGIN_ROOT}/server.js"],
        cwd: "${PLUGIN_ROOT}",
        env: { ROOM: "bedroom", PLUGIN_ROOT: "${PLUGIN_ROOT}", PLUGIN_DATA: "${PLUGIN_DATA}" },
        pluginId: "tv",
        packageDigest,
      },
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
    await plugin("cut", { digest: cut.digest, format: null, server: launch(cut.digest) });
    await plugin("altered", {
      digest: altered.digest,
      format: pluginPackageFormat,
      server: launch(altered.digest),
    });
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
        runner: { tokens: syncSigner },
        canFetchSnapshot: async () => false,
        sync: {
          isCurrent: (identity) => identity.connectionId === syncIdentity.connectionId,
          versions: async () => pluginDigests.map((digest) => ({ digest })),
        },
        packages: store,
      });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // What the update leaves: the Run that pins the package cannot read it.
      await expect(syncSnapshot(sources([skills.digest]), skills.digest)).rejects.toThrow(
        "That item is unavailable.",
      );
      expect(await store.packagesWithoutFormat()).toEqual(
        [cut.digest, lost, server.digest, skills.digest].toSorted(),
      );

      // What the Host does as it starts, and again at its next start.
      await sources([]).upgradePackages();
      // Files that are not the ones a digest names get no new digest to be accepted under.
      expect((await store.get(f.ownerId, "altered"))!.version!.packageDigest).toBe(altered.digest);
      expect((await store.get(f.ownerId, "cut"))!.version!.packageDigest).toBe(cut.digest);
      expect(warn.mock.calls.map(([said]) => said)).toEqual([
        ...[cut.digest, lost]
          .toSorted()
          .map((digest) => `The plugin package ${digest} could not be stored again`),
        `The server package ${altered.digest} could not be registered`,
      ]);
      await sources([]).upgradePackages();

      // The same versions, under today's digest: nothing new was published or activated.
      // The one a server starts from also has the registration its computer checks the launch by.
      const tv = await store.get(f.ownerId, "tv");
      const tvDigest = tv!.version!.packageDigest!;
      expect(tvDigest).not.toBe(server.digest);
      expect(tvDigest).not.toBe(server.today);
      expect(await rows()).toEqual([
        before.find(({ pluginId }) => pluginId === "altered"),
        before.find(({ pluginId }) => pluginId === "current"),
        before.find(({ pluginId }) => pluginId === "cut"),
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
          packageDigest: tvDigest,
          packageFormat: pluginPackageFormat,
          server: launch(tvDigest),
        },
      ]);
      // Files that are gone or altered stay named as they were, and are tried again at each start.
      expect(await store.packagesWithoutFormat()).toEqual([cut.digest, lost].toSorted());
      expect(warn).toHaveBeenCalledTimes(6);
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
      // The server's launch names the package the Host can now deliver, whose registration is that
      // launch once its folders are filled in: what its computer asks before it starts a server.
      expect(serverSnapshotDigest(tv!.version!.server!)).toBe(tvDigest);
      const root = join(packages, tvDigest);
      const data = join(packages, "plugin-data");
      expect(await packageRegisteredServer(root, data)).toMatchObject({
        type: "stdio",
        command: join(await realpath(root), "bin/tv.sh"),
        args: [join(root, "server.js")],
        cwd: root,
        env: { ROOM: "bedroom", PLUGIN_ROOT: root, PLUGIN_DATA: data },
      });
      // A Run is given the packages by the digests it now pins: the same files and modes.
      const installed = await store.packages(f.ownerId);
      expect(installed).toEqual([
        { id: "altered", name: "altered", digest: altered.digest },
        { id: "current", name: "current", digest: current.digest },
        { id: "cut", name: "cut", digest: cut.digest },
        { id: "lost", name: "lost", digest: lost },
        { id: "skills", name: "skills", digest: skills.today },
        { id: "tv", name: "tv", digest: tvDigest },
      ]);
      // (The store reads a folder's entries together: their order is not part of a package.)
      expect(
        (await syncSnapshot(sources(installed.map(({ digest }) => digest)), skills.today)).toSorted(
          (left, right) => left.path.localeCompare(right.path),
        ),
      ).toEqual([
        { path: "run.sh", mode: 0o700, content: Buffer.from("echo").toString("base64") },
        {
          path: "skills/sample/SKILL.md",
          mode: 0o600,
          content: Buffer.from("# Sample").toString("base64"),
        },
      ]);
      expect(
        (await readVerifiedPluginSnapshot(join(packages, tvDigest), tvDigest))
          .map(({ path }) => path)
          .toSorted(),
      ).toEqual(["bin/tv.sh", localServerRegistrationFile, "server.js"]);
    } finally {
      warn.mockRestore();
      await rm(packages, { recursive: true, force: true });
    }
  });
});
