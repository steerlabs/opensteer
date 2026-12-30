import { randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { HostConfig } from "@opensteer/config";
import { databaseIsEmpty, type DatabaseSchema } from "@opensteer/database";
import { createDatabase } from "@opensteer/database/connection";
import { ofNoCompany } from "@opensteer/database/test-support/company";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import { createStoreFixture } from "@opensteer/database/test-support/store";
import {
  archiveTreeRoots,
  packArchive,
  sealArchive,
  unpackArchive,
  type ArchiveTreeRoot,
} from "@opensteer/deployment-archive";
import { createId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { afterEach, expect, it } from "vitest";
import { CredentialService, loadOrCreateCredentialKey } from "../identity/credential-service.js";
import { loadOrCreateHostKeys } from "../identity/host-keys.js";
import { privateMachineHostConfig } from "../runtime/private-machine-host.test-support.js";
import { ensureArchivedHostTrees } from "./archived-trees.js";
import { adoptDeployment, exportDeployment } from "./deployment-transfer.js";
import { postgresTools } from "./postgres-tools.test-support.js";

/** An archive's rows come into tables made here; what else its database has stays where it was. */
const wholeLoopMs = 180_000;
const dataKey = randomBytes(32);

const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close().catch(() => undefined);
});

async function computer(name: string, databaseUrl: string, bin: string): Promise<HostConfig> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), `opensteer-rows-${name}-`)));
  closing.push(() => rm(directory, { recursive: true, force: true }));
  const base = privateMachineHostConfig(4_000, join(directory, "data"), databaseUrl);
  return {
    ...base,
    canonicalOrigin: new URL(`http://${name}.example.invalid:4310`),
    postgresBinDirectory: bin,
    personal: {
      ...base.personal!,
      environmentId: createId("environment"),
      agentHome: join(directory, "agent-home"),
    },
  };
}

async function setup() {
  const work = await realpath(await mkdtemp(join(tmpdir(), "opensteer-rows-")));
  closing.push(() => rm(work, { recursive: true, force: true }));
  const bin = await postgresTools(work);
  const fixture = await createStoreFixture();
  const run = await fixture.startRunFixture("rows");
  const source = await computer("source", fixture.databaseUrl, bin);
  await mkdir(source.dataDirectory, { recursive: true });
  await writeFile(
    join(source.dataDirectory, "host-instance.json"),
    `${JSON.stringify({ hostInstanceId: run.hostInstanceId, schemaVersion: 1 })}\n`,
    { mode: 0o600 },
  );
  await ensureArchivedHostTrees(source.dataDirectory);
  await mkdir(source.personal!.agentHome, { recursive: true });
  const key = await loadOrCreateCredentialKey({ dataDirectory: source.dataDirectory });
  await new CredentialService({ key, store: fixture.store }).initialize();
  await loadOrCreateHostKeys({ dataDirectory: source.dataDirectory });
  await sql`insert into auth_rate_limits (id, key, count, last_request)
    values ('honest', 'honest', 1, 1)`.execute(fixture.database);

  const clone = await cloneTestDatabase("host");
  const { database: target } = await ownTestDatabaseProducer(clone.url, async () => {
    const database = ofNoCompany(
      createDatabase({
        connectionString: clone.url,
        applicationName: "opensteer-rows-test",
        maxConnections: 2,
      }),
    );
    return { database, close: () => database.destroy() };
  });
  await sql`drop schema public cascade; create schema public`.execute(target);
  expect(await databaseIsEmpty(target)).toBe(true);
  const destination = await computer("destination", clone.url, bin);

  /** Writes the source's archive, its dump as `change` leaves it. */
  const archive = async (change?: (dump: Buffer) => void) => {
    const path = join(work, "home.osarchive");
    const archiveId = `arc_${randomUUID()}` as const;
    const names = { archiveId, deploymentId: run.deploymentId };
    const sealing = sealArchive(dataKey, names);
    const written = pipeline(sealing, createWriteStream(path));
    await exportDeployment(source, sealing, {
      quiesced: true,
      agentHome: source.personal!.agentHome,
      archiveId,
    });
    await written;
    if (!change) return path;
    const open = join(work, "open");
    await mkdir(open);
    const databaseDumpPath = join(open, "database.dump");
    const trees = Object.fromEntries(
      archiveTreeRoots.map((root) => [root, join(open, root.replace("/", "-"))]),
    ) as Record<ArchiveTreeRoot, string>;
    const { credentialKey, manifest } = await unpackArchive(
      { sealed: createReadStream(path), dataKey },
      async () => ({ databaseDumpPath, trees }),
    );
    const dump = await readFile(databaseDumpPath);
    change(dump);
    await writeFile(databaseDumpPath, dump);
    const spoolDirectory = join(open, "spool");
    await mkdir(spoolDirectory);
    const changed = join(work, "changed.osarchive");
    const again = sealArchive(dataKey, names);
    const packed = pipeline(again, createWriteStream(changed));
    await packArchive(
      {
        manifest,
        databaseDumpPath,
        trees: manifest.trees.map((root) => ({ root, directory: trees[root] })),
        credentialKey,
        spoolDirectory,
      },
      again,
    );
    await packed;
    return changed;
  };
  const adopt = (path: string) =>
    adoptDeployment(destination, { sealed: createReadStream(path), dataKey }, {});
  const ask = async (database: Kysely<DatabaseSchema>, question: string) =>
    (await sql.raw<{ yes: boolean }>(`select (${question}) as yes`).execute(database)).rows[0]!.yes;
  const honest = () =>
    ask(target, "select exists (select from auth_rate_limits where id = 'honest')");
  return { source: fixture.database, target, archive, adopt, ask, honest, run };
}

it(
  "brings in every row of an archive",
  async () => {
    const { adopt, archive, honest, run, target } = await setup();
    const { adoption } = await adopt(await archive());
    expect(adoption).toMatchObject({ epoch: 2 });
    expect(await honest()).toBe(true);
    expect(
      await target.selectFrom("runs").select("id").where("id", "=", run.run.id).executeTakeFirst(),
    ).toEqual({ id: run.run.id });
  },
  wholeLoopMs,
);

it(
  "leaves definitions behind that are not Opensteer's",
  async () => {
    const { adopt, archive, ask, honest, source, target } = await setup();
    await sql
      .raw(
        "create function one_more() returns int language sql as 'select 1'; create type mood as enum ('fine')",
      )
      .execute(source);
    await adopt(await archive());
    expect(
      await ask(
        target,
        "select to_regproc('public.one_more') is null and to_regtype('public.mood') is null",
      ),
    ).toBe(true);
    expect(await honest()).toBe(true);
  },
  wholeLoopMs,
);

it(
  "refuses an archive that lists a table and does not hold its rows",
  async () => {
    const { adopt, archive } = await setup();
    const path = await archive((dump) => {
      const named = dump.indexOf("COPY public.auth_rate_limits (");
      expect(named).toBeGreaterThan(0);
      dump.write("COPY public.auth_rate_others (", named, "latin1");
    });
    await expect(adopt(path)).rejects.toThrow(
      "does not hold the rows of public.auth_rate_limits that it lists",
    );
  },
  wholeLoopMs,
);

it.each([
  ["a table", "create table others (id text primary key)", "others"],
  ["a materialized view", "create materialized view others as select 1 as one", "others"],
  ["a counter", "create sequence others", "others"],
  ["a column", "alter table auth_rate_limits add column others text", "auth_rate_limits.others"],
] as const)(
  "refuses %s that is not Opensteer's by its name, and takes nothing in",
  async (_what, make, name) => {
    const { adopt, archive, ask, source, target } = await setup();
    await sql.raw(make).execute(source);
    await expect(adopt(await archive())).rejects.toThrow(
      `its database has something Opensteer didn't make (public.${name}). It stays where it is and goes on working.`,
    );
    expect(
      await ask(
        target,
        "select to_regclass('public.others') is null and to_regclass('public.deployments') is null",
      ),
    ).toBe(true);
    // Where it came from it is as it was.
    expect(await ask(source, "select count(*) = 1 from deployments")).toBe(true);
  },
  wholeLoopMs,
);
