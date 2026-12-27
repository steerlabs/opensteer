import { assertIntegrationTestConfig } from "./integration-config.test-support.js";
import { rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { lockOrderMode } from "@opensteer/shared/lockOrderMode";
import type { TestProject } from "vitest/node";
import setupLockOrder from "./lock-order-global-setup.test-support.js";
import { recordTeardown } from "./run-record.test-support.js";
import {
  createTestDatabaseRun,
  ownedDatabases,
  testDatabaseRunSchema,
  type TestDatabaseRun,
} from "./test-database-admin.test-support.js";

export interface IntegrationDatabasePair {
  readonly host: string;
  readonly controlPlane: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    integrationDatabases: readonly IntegrationDatabasePair[];
  }
}

export default async function setup(
  project: TestProject,
  options: Parameters<typeof createTestDatabaseRun>[1] = {},
) {
  assertIntegrationTestConfig(project.config);
  const host = process.env.OPENSTEER_TEST_DATABASE_URL;
  const controlPlane = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
  if (!host || !controlPlane)
    throw new Error(
      "Integration tests require both Host and Control Plane database URLs. " +
        "Run through `pnpm test:integration <file>` (never bare Vitest; uses Docker or caller-owned " +
        "OPENSTEER_TEST_DATABASE_URL + OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL).",
    );
  const urls = { host, controlPlane };
  const requestedTrace = process.env.OPENSTEER_LOCK_ORDER_TRACE;
  const teardownLocks = setupLockOrder(project);
  const evidence = process.env.OPENSTEER_LOCK_ORDER_TRACE! + ".databases.json";
  let templates: TestDatabaseRun | undefined;
  let databases: Awaited<ReturnType<typeof createTestDatabaseRun>> | undefined;

  function writeEvidence(cleaned: boolean): void {
    writeFileSync(
      evidence,
      JSON.stringify(
        {
          run: templates?.run,
          databases: templates
            ? ownedDatabases(templates).map(({ name, authority }) => ({
                name,
                authority,
                server: new URL(urls[authority]).host,
              }))
            : [],
          cleaned,
        },
        null,
        2,
      ) + "\n",
    );
  }
  // A Vitest run started by a test copies its parent run's templates: migrating them again
  // spent most of a containment test's time budget on work it does not test.
  const parent = process.env.OPENSTEER_TEST_DATABASE_TEMPLATES;
  try {
    databases = await createTestDatabaseRun(urls, {
      ...(parent && !options.migrate
        ? { copyOf: testDatabaseRunSchema.parse(JSON.parse(parent)) }
        : {}),
      ...options,
      recorded: (run) => {
        templates = run;
        writeEvidence(false);
      },
      cleaned: writeEvidence,
    });
    // Passed through the environment so real child processes use this run's
    // templates too; a nested Vitest invocation provisions its own run from copies.
    process.env.OPENSTEER_TEST_DATABASE_TEMPLATES = JSON.stringify(databases.templates);
    const pairs: IntegrationDatabasePair[] = [];
    for (let slot = 1; slot <= project.config.maxWorkers; slot++) {
      const pair = {} as { host: string; controlPlane: string };
      for (const authority of ["host", "controlPlane"] as const) {
        const name = `opensteer_it_${databases.templates.run}_${authority === "host" ? "host" : "control"}_${slot}`;
        pair[authority] = await databases.create(
          authority,
          name,
          new URL(databases.templates[authority]).pathname.slice(1),
        );
      }
      pairs.push(pair);
    }
    project.provide("integrationDatabases", pairs);
  } catch (error) {
    try {
      await databases?.cleanup();
    } catch (cleanupError) {
      writeEvidence(false);
      throw new AggregateError(
        [error, cleanupError],
        "Integration database setup and cleanup failed",
      );
    }
    throw error;
  }
  return () =>
    recordTeardown(async () => {
      const failures: unknown[] = [];
      try {
        await teardownLocks();
      } catch (error) {
        failures.push(error);
      }
      try {
        await databases!.cleanup();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length) {
        process.exitCode = 1;
        if (failures.length === 1) throw failures[0];
        throw new AggregateError(failures, "Integration teardown failed");
      }
      // A passing run nobody asked for evidence leaves nothing in the temporary folder.
      // Only now: the database cleanup above still writes there.
      if (!requestedTrace && !process.exitCode && lockOrderMode() !== "record") {
        rmSync(dirname(evidence), { force: true, recursive: true });
        console.info(
          "Lock graph removed; set OPENSTEER_LOCK_ORDER_TRACE to a file path to keep it",
        );
      }
    });
}
