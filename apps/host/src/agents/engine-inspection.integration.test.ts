import {
  readTestResource,
  testResourceData,
  testRpcData,
} from "../server/test-host-api-request.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { threadPlacementOptions, unwrapRpcResult } from "@opensteer/client/host";
import { HarnessRegistry } from "@opensteer/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CursorHarnessDriver } from "@opensteer/harness-cursor";
import { RunnerRegistry } from "@opensteer/orchestration";
import { reconcileHarnessCatalogs, type HarnessCatalogInspector } from "./harness-catalogs.js";
import { startVerticalStack, type VerticalStack } from "./vertical-stack.test-support.js";
import {
  createScenarioCursorCatalogClient,
  startEngineInspectionStack,
} from "./engine-inspection.test-support.js";

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

integration("engine inspection sign-in lifecycle", () => {
  let stack: VerticalStack | undefined;
  let scratch: string | undefined;
  afterEach(async () => {
    await stack?.close();
    stack = undefined;
    if (scratch)
      await rm(scratch, {
        recursive: true,
        force: true,
      });
  }, 60_000);

  it("keeps sign-in required stable within backoff window and discovers authentication on refresh", async () => {
    scratch = await mkdtemp(join(tmpdir(), "opensteer-engine-inspection-"));
    const state = join(scratch, "scenario");
    const invocations: string[] = [];
    await writeFile(state, "happy");
    const registry = new HarnessRegistry();
    registry.registerDriver(
      new CursorHarnessDriver({
        catalogClient: createScenarioCursorCatalogClient(state, (scenario) => {
          invocations.push(scenario);
        }),
        nodeExecutable: process.execPath,
        resolveApiKey: async () => "key_test_inspection",
      }),
    );
    const inspectionErrors: string[] = [];
    stack = await startVerticalStack({
      databaseUrl: databaseUrl!,
      runnerLogger: {
        info: () => undefined,
        error: (message) => {
          inspectionErrors.push(message);
        },
      },
      harnesses: registry,
      harnessInstance: {
        config: {},
        driverKind: "cursor",
        sourceId: "cursor",
        stateKind: "ambient",
      },
      catalogTimeoutMs: 10_000,
      runTimeoutMs: 10_000,
    });
    const active = stack;
    const headers = {
      cookie: active.sessionCookie,
      origin: active.hostOrigin.origin,
    };
    const refresh = () =>
      testRpcData(
        active.hostOrigin,
        "harness.catalog.refresh",
        {
          environmentId: active.environmentId,
          harnessInstanceId: active.harnessInstanceId,
        },
        {
          headers,
        },
      );
    const read = async () => {
      const bootstrap = await testResourceData(active.hostOrigin, "harness-catalog", {
        headers,
      });
      const catalog = bootstrap.environments
        .flatMap((environment) => environment.harnessCatalogs)
        .find((candidate) => candidate.harnessInstanceId === active.harnessInstanceId);
      const { harnesses } = await testResourceData(active.hostOrigin, "harness", { headers });
      const placement = threadPlacementOptions(bootstrap.environments, harnesses).find(
        (candidate) => candidate.harnessInstanceId === active.harnessInstanceId,
      );
      if (!catalog || !placement) throw new Error("Engine state missing from bootstrap");
      return {
        catalog,
        placement,
      };
    };
    const observations = [await read()];
    // Caller-requested refresh must bypass every private driver cache.
    await writeFile(state, "models-auth-required");
    await refresh();
    const signedOut = await read();
    expect(signedOut.catalog).toMatchObject({
      status: "authentication-required",
      models: [],
    });
    expect(signedOut.catalog.setupMethods.length).toBeGreaterThan(0);
    expect(signedOut.placement).toMatchObject({
      availability: "authentication-required",
      available: false,
      setupAvailable: true,
    });
    expect(signedOut.placement.detail).toContain("Cursor");
    observations.push(signedOut);
    const beforeIdleCount = invocations.length;
    let convergenceRequests = 0;
    const inspector: HarnessCatalogInspector = {
      connectionGenerationFor: () => 1,
      inspectHarnesses: async () => {
        convergenceRequests++;
        await refresh();
        return (await active.host.store.listHarnessCatalogs([active.environmentId])).map(
          ({ catalog }) => catalog,
        );
      },
    };
    // Drive real durable convergence within the 2-minute auth retry window:
    // no premature recheck fires while inside the window.
    for (const age of [40_000, 80_000]) {
      await reconcileHarnessCatalogs({
        catalogs: active.host.store,
        connectedEnvironmentIds: [active.environmentId],
        runners: inspector,
        now: Date.now() + age,
        signal: AbortSignal.timeout(10_000),
      });
      observations.push(await read());
    }
    expect(convergenceRequests).toBe(0);
    expect(invocations.length).toBe(beforeIdleCount);
    // Once the 2-minute auth retry window elapses, convergence rechecks so
    // external sign-ins are discovered without restarting the app.
    await reconcileHarnessCatalogs({
      catalogs: active.host.store,
      connectedEnvironmentIds: [active.environmentId],
      runners: inspector,
      now: Date.now() + 180_000,
      signal: AbortSignal.timeout(10_000),
    });
    expect(convergenceRequests).toBe(1);
    for (const scenario of ["logged-out", "status-auth-required"]) {
      await writeFile(state, scenario);
      await refresh();
      const observation = await read();
      expect(observation.catalog.status).toBe("authentication-required");
      observations.push(observation);
    }
    await writeFile(state, "happy");
    await refresh();
    const authenticated = await read();
    expect(authenticated.catalog.status).toBe("ready");
    expect(authenticated.placement.available).toBe(true);
    expect(authenticated.catalog.models.length).toBeGreaterThan(0);
    observations.push(authenticated);
    expect(inspectionErrors).toEqual([]);
    const artifactDirectory =
      process.env.OPENSTEER_ENGINE_INSPECTION_ARTIFACT_DIR ??
      (await mkdtemp(join(tmpdir(), "opensteer-engine-inspection-evidence-")));
    await mkdir(artifactDirectory, {
      recursive: true,
    });
    await writeFile(
      join(artifactDirectory, "inspection.json"),
      JSON.stringify(
        {
          inspectionErrors,
          convergenceRequests,
          observations,
          invocations,
        },
        null,
        2,
      ) + "\n",
    );
    console.info(`Engine inspection evidence: ${artifactDirectory}/inspection.json`);
  }, 60_000);

  it.each(["refresh", "reconnect"] as const)(
    "recaptures an invalidated sign-in answer on Runner reconnect after a failed %s capture",
    async (invalidation) => {
      scratch = await mkdtemp(join(tmpdir(), "opensteer-engine-recapture-"));
      const started = await startEngineInspectionStack(databaseUrl!, scratch);
      stack = started.stack;
      const { state } = started;
      const active = stack;
      const refresh = async () =>
        unwrapRpcResult(
          await active.api["harness.catalog.refresh"]({
            environmentId: active.environmentId,
            harnessInstanceId: active.harnessInstanceId,
          }),
        );
      const read = () => active.host.store.listHarnessCatalogs([active.environmentId]);
      await writeFile(state, "logged-out");
      await refresh();
      expect((await read())[0]?.catalog.status).toBe("authentication-required");
      await writeFile(state, "happy");
      const recordCatalogs = active.host.store.recordHarnessCatalogs.bind(active.host.store);
      const capture = vi.spyOn(active.host.store, "recordHarnessCatalogs");
      if (invalidation === "refresh") {
        vi.spyOn(RunnerRegistry.prototype, "inspectHarnesses").mockRejectedValueOnce(
          new Error("Injected first replacement inspection failure"),
        );
        await expect(refresh()).rejects.toThrow("Internal server error");
      } else {
        // A retry from the first reconnect can finish after drop(). Only a new
        // connection may supply the ready answer this test is waiting for.
        let failedGeneration: number | undefined;
        capture.mockImplementation(async (input) => {
          failedGeneration ??= input.connectionGeneration;
          if (input.connectionGeneration === failedGeneration)
            throw new Error("Injected first replacement write failure");
          return recordCatalogs(input);
        });
        active.network.drop();
        await expect
          .poll(() => capture.mock.calls.length, {
            timeout: 10_000,
          })
          .toBeGreaterThan(0);
      }
      expect(await read()).toEqual([]);
      const failedAt = new Date().toISOString();
      active.network.drop();
      await expect
        .poll(async () => (await read())[0]?.catalog.status, {
          interval: 250,
          timeout: 45_000,
        })
        .toBe("ready");
      const { environments } = await readTestResource(active.api, "harness-catalog");
      const { harnesses } = await readTestResource(active.api, "harness");
      const placement = threadPlacementOptions(environments, harnesses).find(
        (candidate) => candidate.harnessInstanceId === active.harnessInstanceId,
      );
      expect(placement?.available).toBe(true);
      expect(placement?.models.length).toBeGreaterThan(0);
      expect((await readTestResource(active.api, "settings")).settings?.aiSetup).toBe("done");
      const artifactDirectory =
        process.env.OPENSTEER_ENGINE_INSPECTION_ARTIFACT_DIR ??
        (await mkdtemp(join(tmpdir(), "opensteer-engine-recapture-evidence-")));
      await mkdir(artifactDirectory, {
        recursive: true,
      });
      await writeFile(
        join(artifactDirectory, `recapture-${invalidation}.json`),
        JSON.stringify(
          {
            invalidation,
            failedAt,
            recoveredAt: new Date().toISOString(),
            captureAttempts: capture.mock.calls.length,
            placement,
            catalogs: await read(),
          },
          null,
          2,
        ) + "\n",
      );
    },
    75_000,
  );
});
