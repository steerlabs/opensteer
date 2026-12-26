import { EventEmitter } from "node:events";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { VerifiedPersonalRuntimeRelease } from "../releases/personal-runtime-release.js";
import {
  PersonalFilesystemError,
  type PersonalRuntimeIdentity,
} from "../secrets/personal-deployment-store.js";
import {
  assertPersonalSnapshotReady,
  PersonalSnapshotRestorePendingError,
  retainedDatabaseSnapshots,
  snapshotDatabase,
} from "./personal-database-snapshot.js";
import {
  finalizeInterruptedPostgresUpgrade,
  PersonalDatabaseUpgradeError,
  postgresUpgradeJournalPath,
  readPostgresUpgradeJournal,
  removePostgresUpgradeJournal,
  upgradePersonalPostgres,
  type PostgresUpgradeStep,
} from "./personal-postgres-upgrade.js";
import type {
  PersonalChildProcess,
  PersonalProcessPort,
  PersonalProcessResult,
  PersonalProcessSpec,
} from "./personal-process-port.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("upgradePersonalPostgres", () => {
  it("upgrades all non-template databases from 17 to 18 and preserves 17 as a fenced snapshot", async () => {
    const fixture = await createFixture({
      databases: ["postgres", "analytics", 'quoted"db'],
    });

    const result = await upgradePersonalPostgres(fixture.input());

    expect(result.databases).toEqual(["postgres", "analytics", 'quoted"db']);
    expect(await readFile(path.join(fixture.postgresDir, "PG_VERSION"), "utf8")).toBe("18\n");
    expect(
      JSON.parse(await readFile(path.join(fixture.postgresDir, "restored.json"), "utf8")),
    ).toEqual({
      created: ["analytics", 'quoted"db'],
      restored: ["postgres", "analytics", 'quoted"db'],
    });
    // Live upgraded PG 18 directory must NOT carry the OAuth restore fence.
    await expect(assertPersonalSnapshotReady(fixture.postgresDir)).resolves.toBeUndefined();

    // Archived PG 17 snapshot MUST carry the OAuth restore fence and snapshot metadata.
    const snapshotDir = path.join(fixture.deploymentRoot, "snapshots", result.snapshotName);
    const archivedPg17 = path.join(snapshotDir, "postgres");
    expect(await readFile(path.join(archivedPg17, "PG_VERSION"), "utf8")).toBe("17\n");
    expect(await readFile(path.join(archivedPg17, "sentinel.txt"), "utf8")).toBe("pg17-data");
    await expect(assertPersonalSnapshotReady(archivedPg17)).rejects.toBeInstanceOf(
      PersonalSnapshotRestorePendingError,
    );
    const metadata = JSON.parse(await readFile(path.join(snapshotDir, "snapshot.json"), "utf8"));
    expect(metadata).toMatchObject({
      fromRelease: fixture.fromRelease,
      toRelease: fixture.release.identity,
    });
    // Work directory is cleaned up; journal remains at `swapped` until manifest commit.
    expect(await readdir(fixture.deploymentRoot)).not.toContain("postgres-upgrade-work");
    expect((await readPostgresUpgradeJournal(fixture.deploymentRoot))?.step).toBe("swapped");
    // Secrets never appear in process argv or plain environment.
    for (const spec of fixture.processes.specs) {
      expect(spec.arguments.join(" ")).not.toContain(fixture.databasePassword);
      expect(JSON.stringify(spec.environment)).not.toContain(fixture.databasePassword);
    }
    expect(fixture.discardedPasswordCount()).toBe(1);
    expect(fixture.processes.liveChildren).toBe(0);

    await removePostgresUpgradeJournal(fixture.deploymentRoot);
    expect(await readPostgresUpgradeJournal(fixture.deploymentRoot)).toBeNull();
  });

  it.each<PostgresUpgradeStep>([
    "started",
    "dumped",
    "initialized",
    "restored",
    "swapping",
    "swapped",
  ])("resumes deterministically after a crash at step %s", async (crashStep) => {
    const fixture = await createFixture({ databases: ["postgres", "extra"] });
    const simulatedCrash = new Error(`simulated crash at ${crashStep}`);

    await expect(
      upgradePersonalPostgres({
        ...fixture.input(),
        onStep: (step) => {
          if (step === crashStep) throw simulatedCrash;
        },
      }),
    ).rejects.toBe(simulatedCrash);

    expect(fixture.processes.liveChildren).toBe(0);
    expect((await readPostgresUpgradeJournal(fixture.deploymentRoot))?.step).toBe(crashStep);

    if (crashStep !== "swapped") {
      // Before `swapped`, live `postgres/` is still PG 17 and untouched.
      expect(await readFile(path.join(fixture.postgresDir, "PG_VERSION"), "utf8")).toBe("17\n");
      expect(await readFile(path.join(fixture.postgresDir, "sentinel.txt"), "utf8")).toBe(
        "pg17-data",
      );
    } else {
      // At `swapped`, live `postgres/` is already complete PG 18.
      expect(await readFile(path.join(fixture.postgresDir, "PG_VERSION"), "utf8")).toBe("18\n");
    }

    // If crashed at `initialized`, plant a half-restored marker to prove recovery wipes it.
    if (crashStep === "initialized") {
      await writeFile(
        path.join(
          fixture.deploymentRoot,
          "postgres-upgrade-work",
          "postgres-next",
          "half-restored-marker",
        ),
        "partial",
      );
    }

    fixture.processes.specs.length = 0;
    const resumed = await upgradePersonalPostgres(fixture.input());

    expect(await readFile(path.join(fixture.postgresDir, "PG_VERSION"), "utf8")).toBe("18\n");
    expect(await readdir(fixture.postgresDir)).not.toContain("half-restored-marker");
    await expect(assertPersonalSnapshotReady(fixture.postgresDir)).resolves.toBeUndefined();
    const archivedPg17 = path.join(
      fixture.deploymentRoot,
      "snapshots",
      resumed.snapshotName,
      "postgres",
    );
    expect(await readFile(path.join(archivedPg17, "PG_VERSION"), "utf8")).toBe("17\n");
    await expect(assertPersonalSnapshotReady(archivedPg17)).rejects.toBeInstanceOf(
      PersonalSnapshotRestorePendingError,
    );

    const ran = fixture.processes.specs.map((spec) => path.basename(spec.executable));
    if (crashStep === "dumped" || crashStep === "initialized") {
      // Does NOT re-dump PG 17 when dump files are intact.
      expect(ran).not.toContain("pg_dump");
      expect(ran).toContain("initdb");
      expect(ran).toContain("pg_restore");
    } else if (crashStep === "restored" || crashStep === "swapping" || crashStep === "swapped") {
      // Does NOT re-dump or re-restore once PG 18 restore completed.
      expect(ran).toEqual([]);
    }
  });

  it("recovers from a crash between moving PG 17 aside and moving PG 18 into place (even if prepare recreates an empty postgres dir)", async () => {
    const fixture = await createFixture({ databases: ["postgres"] });
    const midSwapCrash = new Error("power loss between renames");

    await expect(
      upgradePersonalPostgres({
        ...fixture.input(),
        onAfterSnapshotRename: () => {
          throw midSwapCrash;
        },
      }),
    ).rejects.toBe(midSwapCrash);

    // Simulate `prepare()` recreating an empty `<deploymentRoot>/postgres` before recovery.
    await mkdir(fixture.postgresDir, { recursive: true });
    expect(await readdir(fixture.postgresDir)).toEqual([]);

    fixture.processes.specs.length = 0;
    const resumed = await upgradePersonalPostgres(fixture.input());

    expect(fixture.processes.specs).toEqual([]);
    expect(await readFile(path.join(fixture.postgresDir, "PG_VERSION"), "utf8")).toBe("18\n");
    await expect(assertPersonalSnapshotReady(fixture.postgresDir)).resolves.toBeUndefined();
    const archivedPg17 = path.join(
      fixture.deploymentRoot,
      "snapshots",
      resumed.snapshotName,
      "postgres",
    );
    expect(await readFile(path.join(archivedPg17, "PG_VERSION"), "utf8")).toBe("17\n");
  });

  it("makes both renames durable in every affected directory before the journal says swapped", async () => {
    const fixture = await createFixture({ databases: ["postgres"] });
    const events: string[] = [];
    const snapshotsDir = path.join(fixture.deploymentRoot, "snapshots");
    const workDir = path.join(fixture.deploymentRoot, "postgres-upgrade-work");

    const result = await upgradePersonalPostgres({
      ...fixture.input(),
      onStep: (step) => {
        events.push(`step:${step}`);
      },
      syncDirectory: async (directory) => {
        events.push(`sync:${directory}`);
      },
    });

    const swappedAt = events.indexOf("step:swapped");
    const syncedBeforeSwapped = events
      .slice(events.indexOf("step:swapping"), swappedAt)
      .filter((event) => event.startsWith("sync:"))
      .map((event) => event.slice("sync:".length));
    expect(syncedBeforeSwapped).toEqual(
      expect.arrayContaining([
        fixture.deploymentRoot,
        path.join(snapshotsDir, result.snapshotName),
        workDir,
      ]),
    );
  });

  it("stops at swapped recovery with everything untouched when the disk lost the swap", async () => {
    const fixture = await createFixture({ databases: ["postgres"] });
    let snapshotName = "";
    await expect(
      upgradePersonalPostgres({
        ...fixture.input(),
        onStep: async (step) => {
          if (step !== "swapped") return;
          snapshotName = (await readPostgresUpgradeJournal(fixture.deploymentRoot))!.snapshotName;
          throw new Error("power loss");
        },
      }),
    ).rejects.toThrow("power loss");
    // Simulate the renames never reaching the disk: PG 17 back live, PG 18 back in staging.
    const snapshotPostgres = path.join(
      fixture.deploymentRoot,
      "snapshots",
      snapshotName,
      "postgres",
    );
    const staged = path.join(fixture.deploymentRoot, "postgres-upgrade-work", "postgres-next");
    await rename(fixture.postgresDir, staged);
    await rename(snapshotPostgres, fixture.postgresDir);

    await expect(finalizeInterruptedPostgresUpgrade(fixture.deploymentRoot)).rejects.toBeInstanceOf(
      PersonalDatabaseUpgradeError,
    );
    await expect(upgradePersonalPostgres(fixture.input())).rejects.toBeInstanceOf(
      PersonalDatabaseUpgradeError,
    );

    expect(await readFile(path.join(fixture.postgresDir, "PG_VERSION"), "utf8")).toBe("17\n");
    expect(await readFile(path.join(fixture.postgresDir, "sentinel.txt"), "utf8")).toBe(
      "pg17-data",
    );
    await expect(assertPersonalSnapshotReady(fixture.postgresDir)).resolves.toBeUndefined();
    expect(await readFile(path.join(staged, "PG_VERSION"), "utf8")).toBe("18\n");
    expect((await readPostgresUpgradeJournal(fixture.deploymentRoot))?.step).toBe("swapped");
  });

  // Why the restore guide (docs/security/casa-key-custody-and-verification.md) moves nothing while
  // an upgrade is unfinished: what the next start makes of a copy put back by hand beside one.
  it.each([
    { left: "restored", next: "puts its own database in place of the copy" },
    { left: "swapped", next: "refuses to start, and changes nothing" },
  ])("beside an upgrade left at $left, the next start $next", async ({ left }) => {
    const fixture = await createFixture({ databases: ["postgres"] });
    await expect(
      upgradePersonalPostgres({
        ...fixture.input(),
        onStep: (step) => {
          if (step === left) throw new Error("power loss");
        },
      }),
    ).rejects.toThrow("power loss");
    const { snapshotName } = (await readPostgresUpgradeJournal(fixture.deploymentRoot))!;
    const live = path.join(fixture.postgresDir, "PG_VERSION");
    const copy = path.join(fixture.postgresDir, "restored-by-hand");
    await rename(fixture.postgresDir, `${fixture.postgresDir}.before-restore`);
    await mkdir(fixture.postgresDir);
    await writeFile(live, "17\n");
    await writeFile(copy, "yes");

    const archived = path.join(fixture.deploymentRoot, "snapshots", snapshotName, "postgres");
    if (left === "restored") {
      await upgradePersonalPostgres(fixture.input());
      expect(await readFile(live, "utf8")).toBe("18\n");
      expect(await readdir(archived)).toContain("restored-by-hand");
    } else {
      await expect(upgradePersonalPostgres(fixture.input())).rejects.toThrow("Nothing was changed");
      expect(await readFile(live, "utf8")).toBe("17\n");
      expect(await readFile(path.join(archived, "PG_VERSION"), "utf8")).toBe("17\n");
    }
    expect(await readdir(fixture.postgresDir)).toEqual(
      left === "restored"
        ? expect.not.arrayContaining(["restored-by-hand"])
        : expect.arrayContaining(["restored-by-hand"]),
    );
  });

  it.each(["restored", "swapped"])(
    "deletes the oldest of three snapshots when it finishes an upgrade left at %s, never a copy outside",
    async (left) => {
      const fixture = await createFixture({ databases: ["postgres"] });
      const snapshots = path.join(fixture.deploymentRoot, "snapshots");
      const names = ["01", "02", "03"].map((day) => `202611${day}T000000Z-1.2.${Number(day)}`);
      for (const name of names) {
        await mkdir(path.join(snapshots, name, "postgres"), { recursive: true });
        await writeFile(path.join(snapshots, name, "postgres", "PG_VERSION"), "17\n");
        await writeFile(path.join(snapshots, name, "postgres", "contents"), name);
        await writeFile(
          path.join(snapshots, name, "snapshot.json"),
          JSON.stringify({
            createdAt: "2026-11-01T00:00:00.000Z",
            fromRelease: fixture.fromRelease,
          }),
        );
      }
      await expect(
        upgradePersonalPostgres({
          ...fixture.input(),
          onStep: (step) => {
            if (step === left) throw new Error("power loss");
          },
        }),
      ).rejects.toThrow("power loss");
      // Steps 2 and 3 of the restore guide: the copy first, and only then the app once more.
      const chosen = path.join(fixture.deploymentRoot, "chosen");
      await cp(path.join(snapshots, names[0]!), chosen, { recursive: true });
      await upgradePersonalPostgres(fixture.input());
      await finalizeInterruptedPostgresUpgrade(fixture.deploymentRoot);

      const kept = await readdir(snapshots);
      expect(kept).not.toContain(names[0]);
      expect(kept).toEqual(expect.arrayContaining(names.slice(1)));
      const rest = await readdir(fixture.deploymentRoot);
      expect(rest.filter((name) => name.startsWith("postgres-upgrade"))).toEqual([]);
      expect(await readFile(path.join(chosen, "postgres", "contents"), "utf8")).toBe(names[0]);
      expect(JSON.parse(await readFile(path.join(chosen, "snapshot.json"), "utf8"))).toMatchObject({
        fromRelease: { postgresMajor: 17 },
      });
    },
  );

  it("finalizes an interrupted journal left after manifest commit", async () => {
    const fixture = await createFixture({ databases: ["postgres"] });
    await expect(
      upgradePersonalPostgres({
        ...fixture.input(),
        onStep: (step) => {
          if (step === "swapped") throw new Error("crashed before finalize");
        },
      }),
    ).rejects.toThrow("crashed before finalize");

    expect(await finalizeInterruptedPostgresUpgrade(fixture.deploymentRoot)).toBe(true);
    expect(await readPostgresUpgradeJournal(fixture.deploymentRoot)).toBeNull();
    expect(await readdir(fixture.deploymentRoot)).not.toContain("postgres-upgrade-work");
    expect(await finalizeInterruptedPostgresUpgrade(fixture.deploymentRoot)).toBe(false);
  });

  it("rolls back cleanly on pg_restore failure, leaves PG 17 intact, and succeeds on retry", async () => {
    const fixture = await createFixture({
      databases: ["postgres", "second"],
      failRestoreOnce: true,
    });

    await expect(upgradePersonalPostgres(fixture.input())).rejects.toBeInstanceOf(
      PersonalDatabaseUpgradeError,
    );

    expect(fixture.processes.liveChildren).toBe(0);
    // Live PG 17 data is untouched, half-restored cluster and journal are removed.
    expect(await readFile(path.join(fixture.postgresDir, "PG_VERSION"), "utf8")).toBe("17\n");
    expect(await readFile(path.join(fixture.postgresDir, "sentinel.txt"), "utf8")).toBe(
      "pg17-data",
    );
    expect(await readdir(fixture.deploymentRoot)).not.toContain("postgres-upgrade-work");
    expect(await readPostgresUpgradeJournal(fixture.deploymentRoot)).toBeNull();

    // Retry succeeds cleanly.
    const retried = await upgradePersonalPostgres(fixture.input());
    expect(await readFile(path.join(fixture.postgresDir, "PG_VERSION"), "utf8")).toBe("18\n");
    expect(retried.databases).toEqual(["postgres", "second"]);
  });

  it("keeps database names exactly, whitespace and all, without reading the diagnostic log", async () => {
    const names = ["postgres", " leading", "trailing ", "tab\tinside", "line\nbreak", "ünïcode"];
    const fixture = await createFixture({ databases: names });

    const result = await upgradePersonalPostgres(fixture.input());

    expect(result.databases).toEqual(names);
    const restored = JSON.parse(
      await readFile(path.join(fixture.postgresDir, "restored.json"), "utf8"),
    ) as { restored: string[] };
    expect(restored.restored).toEqual(names);
  });

  it.each([{ loseDatabaseOnRestore: "second" }, { loseTableOnRestore: "second" }])(
    "refuses the swap when the restored cluster differs from PostgreSQL 17 (%o)",
    async (loss) => {
      const fixture = await createFixture({ databases: ["postgres", "second"], ...loss });

      await expect(upgradePersonalPostgres(fixture.input())).rejects.toBeInstanceOf(
        PersonalDatabaseUpgradeError,
      );

      expect(fixture.processes.liveChildren).toBe(0);
      expect(await readFile(path.join(fixture.postgresDir, "PG_VERSION"), "utf8")).toBe("17\n");
      expect(await readFile(path.join(fixture.postgresDir, "sentinel.txt"), "utf8")).toBe(
        "pg17-data",
      );
      expect(await readPostgresUpgradeJournal(fixture.deploymentRoot)).toBeNull();
      expect(await readdir(fixture.deploymentRoot)).not.toContain("postgres-upgrade-work");
    },
  );

  it("refuses to start when free disk space is lower than the data directory size", async () => {
    const fixture = await createFixture({
      availableBytes: 10,
      databases: ["postgres"],
    });

    await expect(upgradePersonalPostgres(fixture.input())).rejects.toMatchObject({
      code: "disk-space-insufficient",
    });
    expect(
      await upgradePersonalPostgres(fixture.input()).catch((error: unknown) => error),
    ).toBeInstanceOf(PersonalFilesystemError);
    expect(fixture.processes.specs).toHaveLength(0);
    expect(await readPostgresUpgradeJournal(fixture.deploymentRoot)).toBeNull();
    expect(await readdir(fixture.deploymentRoot)).not.toContain("postgres-upgrade-work");
    expect(await readFile(path.join(fixture.postgresDir, "PG_VERSION"), "utf8")).toBe("17\n");
  });

  it("applies snapshot retention, strips misplaced key files, and preserves pinned snapshots", async () => {
    const fixture = await createFixture({ databases: ["postgres"] });
    await writeFile(path.join(fixture.postgresDir, "credentials.key"), "misplaced");
    const pinned = await snapshotDatabase({
      createdAt: new Date("2026-10-01T00:00:00Z"),
      deploymentRoot: fixture.deploymentRoot,
      fromRelease: { ...fixture.fromRelease, hostVersion: "0.1.700" },
      pinned: true,
      toRelease: { ...fixture.fromRelease, hostVersion: "0.1.701" },
    });
    for (let index = 1; index <= 3; index += 1) {
      await snapshotDatabase({
        createdAt: new Date(`2026-10-0${index + 1}T00:00:00Z`),
        deploymentRoot: fixture.deploymentRoot,
        fromRelease: { ...fixture.fromRelease, hostVersion: `0.1.70${index}` },
        toRelease: { ...fixture.fromRelease, hostVersion: `0.1.70${index + 1}` },
      });
    }

    const result = await upgradePersonalPostgres(fixture.input());
    const snapshots = (await readdir(path.join(fixture.deploymentRoot, "snapshots"))).sort();
    expect(snapshots).toContain(pinned);
    expect(snapshots).toContain(result.snapshotName);
    // Pinned snapshot + retainedDatabaseSnapshots (3) newest unpinned snapshots.
    expect(snapshots).toHaveLength(retainedDatabaseSnapshots + 1);
    const archivedEntries = await readdir(
      path.join(fixture.deploymentRoot, "snapshots", result.snapshotName, "postgres"),
    );
    expect(archivedEntries).not.toContain("credentials.key");
  });

  it("fails closed if the journal file is corrupted", async () => {
    const fixture = await createFixture({ databases: ["postgres"] });
    await writeFile(postgresUpgradeJournalPath(fixture.deploymentRoot), "{not json");
    await expect(upgradePersonalPostgres(fixture.input())).rejects.toThrow(/corrupted/u);
    expect(await readFile(path.join(fixture.postgresDir, "PG_VERSION"), "utf8")).toBe("17\n");
  });
});

async function createFixture(options: {
  readonly availableBytes?: number;
  readonly databases: readonly string[];
  readonly failRestoreOnce?: boolean;
  readonly loseDatabaseOnRestore?: string;
  readonly loseTableOnRestore?: string;
}) {
  const deploymentRoot = await mkdtemp(path.join(tmpdir(), "opensteer-pg-upgrade-test-"));
  roots.push(deploymentRoot);
  const postgresDir = path.join(deploymentRoot, "postgres");
  const tempDir = path.join(deploymentRoot, "tmp");
  await mkdir(postgresDir, { recursive: true });
  await mkdir(tempDir, { recursive: true });
  await writeFile(path.join(postgresDir, "PG_VERSION"), "17\n");
  await writeFile(path.join(postgresDir, "sentinel.txt"), "pg17-data");
  await writeFile(path.join(postgresDir, "payload.bin"), Buffer.alloc(4_096, 7));

  const fromRelease: PersonalRuntimeIdentity = {
    architecture: "arm64",
    hostVersion: "1.2.3",
    manifestSha256: "a".repeat(64),
    operatingSystem: "darwin",
    postgresMajor: 17,
    postgresVersion: "17.11.0",
    runnerVersion: "1.2.3",
  };
  const release: VerifiedPersonalRuntimeRelease = {
    assets: {
      agentSkills: "/release/agent-skills",
      webDistribution: {
        directory: "/release/web",
        hostVersion: "1.3.0",
        manifestPath: "/release/web/opensteer-web.json",
      },
    },
    directory: "/release",
    entrypoints: {
      browserHarness: "/release/bin/browser-harness",
      channelRuntime: "/release/bin/opensteer-channel-runtime",
      host: "/release/bin/opensteer-host",
      initdb: "/release/postgres/bin/initdb",
      nativeFsHelper: "/release/bin/opensteer-native-fs",
      node: "/release/node/bin/node",
      pgDump: "/release/postgres/bin/pg_dump",
      pgIsReady: "/release/postgres/bin/pg_isready",
      pgRestore: "/release/postgres/bin/pg_restore",
      postgres: "/release/postgres/bin/postgres",
      psql: "/release/postgres/bin/psql",
      runner: "/release/bin/opensteer-runner",
    },
    harnesses: {
      codex: "/release/codex/bin/codex",
      opencode: "/release/bin/opencode",
      pi: "/release/pi/cli.js",
    },
    identity: {
      architecture: "arm64",
      hostVersion: "1.3.0",
      manifestSha256: "b".repeat(64),
      operatingSystem: "darwin",
      postgresMajor: 18,
      postgresVersion: "18.7.0",
      runnerVersion: "1.3.0",
    },
    legacyPostgres: {
      major: 17,
      postgres: "/release/postgres-legacy-17/bin/postgres",
      version: "17.11.0",
    },
    manifest: {} as VerifiedPersonalRuntimeRelease["manifest"],
  };

  const processes = new FakeUpgradeProcessPort({
    databases: options.databases,
    failRestoreOnce: options.failRestoreOnce ?? false,
    loseDatabaseOnRestore: options.loseDatabaseOnRestore,
    loseTableOnRestore: options.loseTableOnRestore,
  });
  let nextPort = 55_100;
  let discardedPasswords = 0;
  const databasePassword = "super-secret-pg-password";

  return {
    databasePassword,
    deploymentRoot,
    discardedPasswordCount: () => discardedPasswords,
    fromRelease,
    input: () => ({
      allocatePort: async () => nextPort++,
      availableBytes: async () => options.availableBytes ?? 100 * 1_024 * 1_024,
      databasePassword,
      deploymentRoot,
      discardInitPassword: async () => {
        discardedPasswords += 1;
        await rm(path.join(tempDir, "initdb-password"), { force: true });
      },
      fromRelease,
      now: () => new Date("2026-12-07T12:00:00.000Z"),
      pinned: false,
      postgresDataDirectory: postgresDir,
      processes,
      release,
      signal: new AbortController().signal,
      stageInitPassword: async (password: string) => {
        const file = path.join(tempDir, "initdb-password");
        await writeFile(file, `${password}\n`, { mode: 0o600 });
        return file;
      },
    }),
    postgresDir,
    processes,
    release,
  };
}

class FakeUpgradeProcessPort implements PersonalProcessPort {
  readonly specs: PersonalProcessSpec[] = [];
  liveChildren = 0;
  readonly #databases: readonly string[];
  #failRestoreOnce: boolean;
  readonly #serversByPort = new Map<
    number,
    { readonly dataDir: string; readonly major: 17 | 18 }
  >();
  readonly #createdByDir = new Map<string, string[]>();
  readonly #restoredByDir = new Map<string, string[]>();
  readonly #tablesByDir = new Map<string, Map<string, number>>();
  readonly #tablesPerDatabase = 3;
  readonly #loseDatabaseOnRestore: string | undefined;
  readonly #loseTableOnRestore: string | undefined;

  constructor(options: {
    readonly databases: readonly string[];
    readonly failRestoreOnce: boolean;
    readonly loseDatabaseOnRestore?: string | undefined;
    readonly loseTableOnRestore?: string | undefined;
  }) {
    this.#databases = options.databases;
    this.#failRestoreOnce = options.failRestoreOnce;
    this.#loseDatabaseOnRestore = options.loseDatabaseOnRestore;
    this.#loseTableOnRestore = options.loseTableOnRestore;
  }

  async run(spec: PersonalProcessSpec): Promise<PersonalProcessResult> {
    this.specs.push(spec);
    const bin = path.basename(spec.executable);
    if (bin === "pg_isready") {
      return { code: 0, signal: null, stderr: "", stdout: "" };
    }
    if (bin === "psql") {
      const dbnameIndex = spec.arguments.indexOf("--dbname");
      const uri = dbnameIndex === -1 ? null : new URL(spec.arguments[dbnameIndex + 1]!);
      const portArg = spec.arguments.find((arg) => arg.startsWith("--port="));
      const port = uri ? Number(uri.port) : Number(portArg?.slice("--port=".length));
      const server = this.#serversByPort.get(port);
      if (!server) {
        return { code: 2, signal: null, stderr: "connection refused", stdout: "" };
      }
      const commandArg = spec.arguments.find((arg) => arg.startsWith("--command=")) ?? "";
      const outputArg = spec.arguments.find((arg) => arg.startsWith("--output="));
      if (outputArg && (commandArg.includes("pg_database") || commandArg.includes("pg_class"))) {
        const tables =
          server.major === 17
            ? new Map(this.#databases.map((name) => [name, this.#tablesPerDatabase]))
            : new Map([
                ["postgres", 0],
                ...(this.#tablesByDir.get(server.dataDir) ?? new Map<string, number>()),
              ]);
        const value = commandArg.includes("pg_database")
          ? {
              count: tables.size,
              names: [...tables.keys()].map((name) => Buffer.from(name, "utf8").toString("hex")),
            }
          : { tables: tables.get(decodeURIComponent(uri!.pathname.slice(1))) ?? 0 };
        await writeFile(outputArg.slice("--output=".length), `${JSON.stringify(value)}\n`);
        // stdout is a redacted, bounded diagnostic log; the inventory must never come from it.
        return { code: 0, signal: null, stderr: "", stdout: "[truncated]" };
      }
      const match = /CREATE DATABASE "((?:[^"]|"")+)"/u.exec(commandArg);
      if (match) {
        const name = match[1]!.replaceAll('""', '"');
        const created = this.#createdByDir.get(server.dataDir) ?? [];
        created.push(name);
        this.#createdByDir.set(server.dataDir, created);
        return { code: 0, signal: null, stderr: "", stdout: "CREATE DATABASE\n" };
      }
      return { code: 1, signal: null, stderr: `unexpected psql: ${commandArg}`, stdout: "" };
    }
    if (bin === "pg_dump") {
      const fileIndex = spec.arguments.indexOf("--file");
      const dbnameIndex = spec.arguments.indexOf("--dbname");
      const dumpFile = spec.arguments[fileIndex + 1]!;
      const uri = new URL(spec.arguments[dbnameIndex + 1]!);
      const dbName = decodeURIComponent(uri.pathname.slice(1));
      await writeFile(dumpFile, JSON.stringify({ dbName, format: "custom" }));
      return { code: 0, signal: null, stderr: "", stdout: "" };
    }
    if (bin === "initdb") {
      const pgdataIndex = spec.arguments.indexOf("--pgdata");
      const pgdata = spec.arguments[pgdataIndex + 1]!;
      await mkdir(pgdata, { recursive: true });
      await writeFile(path.join(pgdata, "PG_VERSION"), "18\n");
      return { code: 0, signal: null, stderr: "", stdout: "" };
    }
    if (bin === "pg_restore") {
      if (this.#failRestoreOnce) {
        this.#failRestoreOnce = false;
        return {
          code: 1,
          signal: null,
          stderr: "pg_restore: error: simulated failure",
          stdout: "",
        };
      }
      const dbnameIndex = spec.arguments.indexOf("--dbname");
      const dumpFile = spec.arguments.at(-1)!;
      const uri = new URL(spec.arguments[dbnameIndex + 1]!);
      const port = Number(uri.port);
      const dbName = decodeURIComponent(uri.pathname.slice(1));
      const server = this.#serversByPort.get(port);
      if (!server) {
        return { code: 2, signal: null, stderr: "connection refused", stdout: "" };
      }
      const payload = JSON.parse(await readFile(dumpFile, "utf8")) as { dbName: string };
      expect(payload.dbName).toBe(dbName);
      const tables = this.#tablesByDir.get(server.dataDir) ?? new Map<string, number>();
      if (dbName !== this.#loseDatabaseOnRestore) {
        tables.set(dbName, this.#tablesPerDatabase - (dbName === this.#loseTableOnRestore ? 1 : 0));
      }
      this.#tablesByDir.set(server.dataDir, tables);
      const restored = this.#restoredByDir.get(server.dataDir) ?? [];
      restored.push(dbName);
      this.#restoredByDir.set(server.dataDir, restored);
      await writeFile(
        path.join(server.dataDir, "restored.json"),
        JSON.stringify({
          created: this.#createdByDir.get(server.dataDir) ?? [],
          restored,
        }),
      );
      return { code: 0, signal: null, stderr: "", stdout: "" };
    }
    throw new Error(`Unexpected fake executable: ${spec.executable}`);
  }

  spawn(spec: PersonalProcessSpec): PersonalChildProcess {
    this.specs.push(spec);
    const dataIndex = spec.arguments.indexOf("-D");
    const portIndex = spec.arguments.indexOf("-p");
    const dataDir = spec.arguments[dataIndex + 1]!;
    const port = Number(spec.arguments[portIndex + 1]!);
    const major: 17 | 18 = spec.executable.includes("legacy-17") ? 17 : 18;
    this.#serversByPort.set(port, { dataDir, major });
    this.liveChildren += 1;
    return new FakeServerChild(() => {
      this.#serversByPort.delete(port);
      this.liveChildren -= 1;
    });
  }
}

class FakeServerChild extends EventEmitter implements PersonalChildProcess {
  readonly stderr = new PassThrough();
  readonly stdout = new PassThrough();
  #stopped = false;
  readonly #onStop: () => void;

  constructor(onStop: () => void) {
    super();
    this.#onStop = onStop;
  }

  async terminate(mode: "force" | "graceful"): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#onStop();
    this.stderr.end();
    this.stdout.end();
    queueMicrotask(() =>
      this.emit("exit", mode === "graceful" ? 0 : null, mode === "graceful" ? null : "SIGKILL"),
    );
  }
}
