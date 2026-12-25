import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  hostApiVersion,
  minimumHostApiVersion,
  interfaceEpoch,
} from "@opensteer/deployment-authority";
import { uiBuildStampPath } from "@opensteer/protocol";
import { it, expect, vi } from "vitest";
import type { PersonalRuntime } from "../runtime/personal-startup.test-support.js";
import { UiBuildService } from "./ui-build-service.js";
import { withHome, publish, activate } from "./ui-builds.test-support.js";

const base = "a".repeat(40),
  release = "b".repeat(40),
  custom = "c".repeat(40),
  merged = "d".repeat(40);
const original = { hostApiVersion, minimumHostApiVersion, interfaceEpoch, sourceRevision: base };
async function build(folder: string, sourceRevision: string, customRevision: string) {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "index.html"), "<title>Interface</title>");
  await writeFile(
    join(folder, uiBuildStampPath),
    JSON.stringify({ interfaceEpoch, hostApiVersion, sourceRevision, customRevision }),
  );
}
/** Where the test's Runner keeps what it built, which the Home reads and no task writes. */
const built = (host: PersonalRuntime) =>
  join(host.runnerDataDirectory, "interface-updates", "update1", "build");

it("resumes pending work after downtime, saves one result and skips an undone release", async () => {
  await withHome(
    async (host, home) => {
      const database = host.host.store.database;
      const { ownerId } = await database
        .selectFrom("personalSettings")
        .select("ownerId")
        .executeTakeFirstOrThrow();
      const rebuild = vi.fn(
        async () => null as null | { kind: "interface"; path: string; merged: string },
      );
      let restorePending = true;
      const service = () =>
        new UiBuildService({
          restorePending: () => restorePending,
          database,
          dataDirectory: host.config.dataDirectory,
          files: host.host.files,
          pages: { prepare: vi.fn() },
          ownerTools: { callTool: vi.fn() },
          release: { ...original, sourceRevision: release },
          rebuild,
        });
      const first = service();
      await first.wake();
      expect(rebuild).not.toHaveBeenCalled();
      await build(join(home, "before"), base, custom);
      const source = await publish(host, "before");
      // A restored Home rebuilds nothing before its owner's Resume, and notes no job either.
      await first.wake();
      expect(rebuild).not.toHaveBeenCalled();
      expect(await database.selectFrom("uiReleaseJobs").selectAll().execute()).toEqual([]);
      restorePending = false;
      await first.wake();
      expect(rebuild).toHaveBeenCalledWith(custom, release, expect.any(AbortSignal));
      await first.close();
      const jobs = () => database.selectFrom("uiReleaseJobs").selectAll().execute();
      expect(await jobs()).toMatchObject([{ outcome: "pending" }]);
      await build(built(host), release, merged);
      rebuild.mockResolvedValue({ kind: "interface", path: "update1/build", merged });
      const second = service();
      await Promise.all([second.wake(), second.wake()]);
      const state = await second.get(ownerId);
      const result = state.platforms.web.active!;
      expect(result.customRevision).toBe(merged);
      expect(state.update).toMatchObject({
        source: source.buildId,
        result: result.buildId,
        merged,
      });
      await second.command(
        { kind: "person", userId: ownerId } as never,
        {
          type: "ui.activate",
          platform: "web",
          buildId: source.buildId,
          expectedActiveBuildId: result.buildId,
          idempotencyKey: crypto.randomUUID(),
        },
        null,
      );
      await second.wake();
      expect(await jobs()).toMatchObject([{ outcome: "skipped" }]);
      expect((await second.get(ownerId)).platforms.web.active?.buildId).toBe(source.buildId);
      expect(rebuild).toHaveBeenCalledTimes(2);
      await second.close();
    },
    { uiRelease: { ...original, sourceRevision: null } },
  );
});

it.each(["selection", "release", "commit"])(
  "rejects a merge when the %s moves on",
  async (change) => {
    await withHome(
      async (host, home) => {
        const database = host.host.store.database;
        const current = { ...original, sourceRevision: release };
        await build(join(home, "before"), base, custom);
        await build(built(host), release, merged);
        const source = await publish(host, "before");
        const service = new UiBuildService({
          database,
          dataDirectory: host.config.dataDirectory,
          files: host.host.files,
          pages: { prepare: vi.fn() },
          ownerTools: { callTool: vi.fn() },
          release: current,
          rebuild: async () => {
            if (change === "release") current.sourceRevision = "f".repeat(40);
            if (change === "selection") await activate(host, null);
            // What was built says which commit it is of, and it is not the merge.
            if (change === "commit") await build(built(host), release, custom);
            return { kind: "interface", path: "update1/build", merged };
          },
        });
        await service.wake();
        expect(await database.selectFrom("uiReleaseJobs").select("outcome").execute()).toEqual([
          { outcome: change === "commit" ? "failed" : "superseded" },
        ]);
        expect(
          await database.selectFrom("uiBuilds").select(["buildId", "active"]).execute(),
        ).toEqual([{ buildId: source.buildId, active: change !== "selection" }]);
        await service.close();
      },
      { uiRelease: { ...original, sourceRevision: null } },
    );
  },
);
