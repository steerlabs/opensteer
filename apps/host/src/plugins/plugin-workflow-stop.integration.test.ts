import { randomUUID } from "node:crypto";
import {
  RunnerBootIdSchema,
  RunnerDescriptorSchema,
  runEventsCapability,
  runnerAgentStopCapability,
} from "@opensteer/protocol";
import { expect, it, vi, type TestContext } from "vitest";
import { builtPluginEngine } from "../runtime/machine-access-protocol.test-support.js";
import { closed, connectPrimary } from "../runtime/private-machine-host.test-support.js";
import {
  installOwnMail,
  personal,
  startCompanyHome,
  type CompanyHome,
} from "./company-plugins.test-support.js";
import { pluginComputerStoppedMessage } from "./engine-protocol.js";
import { hasUnfinishedPluginWorkflows } from "./engine-storage.js";
import { PluginAuthority } from "./plugin-authority.js";

const shell = {
  hostPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
  platform: "darwin" as const,
};
const device = { app: "opensteer", form: "laptop", platform: "macos" } as const;

/** The Home's own computer, as it connects with its agents stopped or not. */
function hostingComputer(test: TestContext, host: CompanyHome["host"]) {
  let primary: Awaited<ReturnType<typeof connectPrimary>> | undefined;
  test.onTestFinished(async () => {
    if (!primary) return;
    primary.socket.close();
    await closed(primary.socket).catch(() => undefined);
  });
  const connect = async (agentsStoppedSince: string | null) => {
    if (primary) {
      primary.socket.close();
      await closed(primary.socket).catch(() => undefined);
      primary = undefined;
    }
    primary = await connectPrimary(
      host.hostPort,
      RunnerDescriptorSchema.parse({
        agentsStoppedSince,
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        capabilities: [runEventsCapability, runnerAgentStopCapability],
        device,
        modules: {
          agents: {
            environmentIds: [host.ownerEnvironmentId],
            harnessDrivers: [],
          },
          shell,
        },
        name: "Hosting computer",
        runnerId: host.hostingComputerId,
        runnerKind: "main",
        runtimeVersion: "integration",
      }),
      { privateKey: host.hostingPrivateKey },
    );
  };

  const readStopProof = async () => {
    const response = await host.api["personal.readiness.get"]({
      kind: "runner",
      environmentId: host.ownerEnvironmentId,
      runnerId: host.hostingComputerId,
    });
    if (!response.ok) throw new Error(response.error.message);
    return response.data;
  };
  return { connect, readStopProof };
}

it("stops open plugin workflows, confirms stop, and allows new workflows after resume", async (test) => {
  const previousEntry = builtPluginEngine.processEntry;
  builtPluginEngine.processEntry = new URL("./plugin-engine.ts", import.meta.url);
  test.onTestFinished(() => {
    builtPluginEngine.processEntry = previousEntry;
  });

  const home = await startCompanyHome(test);
  const { command, done, host, parts, runs } = home;
  home.list("mail", personal(`${home.service}/crm`).replace('"3 seconds"', '"60 seconds"'), [
    { path: "ui/index.html", content: "<!doctype html><title>Mail</title>Mail" },
  ]);
  const { pluginId } = await installOwnMail(home);
  const within = { timeout: 90_000, interval: 200 };

  await done({ type: "plugins.workflow.start", pluginId, workflow: "round", input: {} });
  await vi.waitFor(async () => expect(await runs(pluginId)).toEqual([["running", null]]), within);
  expect(await hasUnfinishedPluginWorkflows(parts().database)).toBe(true);

  const { connect, readStopProof } = hostingComputer(test, host);
  const stoppedAt = new Date().toISOString();
  await connect(stoppedAt);
  await vi.waitFor(
    async () => {
      expect(await readStopProof()).toMatchObject({
        ready: true,
        pluginAgentWorkStoppedSince: stoppedAt,
      });
    },
    { timeout: 15_000, interval: 250 },
  );
  expect(await hasUnfinishedPluginWorkflows(parts().database)).toBe(false);
  expect(await runs(pluginId)).toEqual([["terminated", null]]);

  expect(
    await command({ type: "plugins.workflow.start", pluginId, workflow: "round", input: {} }),
  ).toMatchObject({
    ok: false,
    error: {
      code: "conflict",
      reason: "computer-stopped",
      message: pluginComputerStoppedMessage,
    },
  });
  expect(await hasUnfinishedPluginWorkflows(parts().database)).toBe(false);

  await connect(null);
  await vi.waitFor(
    async () => {
      const proof = await readStopProof();
      expect(proof.ready).toBe(true);
      expect(proof.pluginAgentWorkStoppedSince).toBeUndefined();
    },
    { timeout: 15_000, interval: 250 },
  );
  expect(
    await command({ type: "plugins.workflow.start", pluginId, workflow: "round", input: {} }),
  ).toMatchObject({ ok: true });
}, 300_000);

it("confirms the stop only once a step at work has ended, and ends a sleeping run at once", async (test) => {
  const previousEntry = builtPluginEngine.processEntry;
  builtPluginEngine.processEntry = new URL("./plugin-engine.ts", import.meta.url);
  test.onTestFinished(() => {
    builtPluginEngine.processEntry = previousEntry;
  });
  const home = await startCompanyHome(test);
  const { done, host, parts } = home;
  const source = personal(`${home.service}/crm`)
    .replace('"3 seconds"', '"5 minutes"')
    .replace(
      "workflows: { round:",
      `workflows: { busy: workflow({ input: none }, async (ctx) => {
    await ctx.step.do("work", () => new Promise((ended) => setTimeout(() => ended(1), 30_000)));
    return ctx.step.do("next", async () => 2);
  }), round:`,
    );
  expect(source).toContain("busy: workflow");
  home.list("mail", source, [
    { path: "ui/index.html", content: "<!doctype html><title>Mail</title>Mail" },
  ]);
  const { pluginId } = await installOwnMail(home);
  const statuses = async () => (await home.runs(pluginId)).map(([status]) => status).sort();
  const { connect, readStopProof } = hostingComputer(test, host);
  const asked = vi.spyOn(PluginAuthority.prototype, "authorize");
  test.onTestFinished(() => asked.mockRestore());

  await done({ type: "plugins.workflow.start", pluginId, workflow: "round", input: {} });
  await vi.waitFor(async () => expect(await statuses()).toEqual(["running"]), {
    timeout: 90_000,
    interval: 200,
  });
  await done({ type: "plugins.workflow.start", pluginId, workflow: "busy", input: {} });
  await vi.waitFor(async () => expect(await statuses()).toEqual(["running", "running"]), {
    timeout: 10_000,
    interval: 200,
  });
  // A run reads as running before its first step is at work. Every step asks before it begins: once
  // both runs have asked and neither asks any more, one is asleep and the other is at its step.
  let before = -1;
  await vi.waitFor(
    () => {
      const steps = asked.mock.calls.flatMap(([{ operation, workflowRun }]) =>
        operation === "background" && workflowRun !== undefined ? [workflowRun] : [],
      );
      const quiet = steps.length === before;
      before = steps.length;
      expect(new Set(steps).size).toBe(2);
      expect(quiet).toBe(true);
    },
    { timeout: 20_000, interval: 3_000 },
  );

  const stoppedAt = new Date().toISOString();
  await connect(stoppedAt);
  await vi.waitFor(async () => expect(await statuses()).toEqual(["running", "terminated"]), {
    timeout: 10_000,
    interval: 200,
  });
  expect((await readStopProof()).pluginAgentWorkStoppedSince).toBeUndefined();
  expect(await hasUnfinishedPluginWorkflows(parts().database)).toBe(true);

  await vi.waitFor(
    async () =>
      expect(await readStopProof()).toMatchObject({ pluginAgentWorkStoppedSince: stoppedAt }),
    { timeout: 60_000, interval: 250 },
  );
  expect(await hasUnfinishedPluginWorkflows(parts().database)).toBe(false);
  // Its step was let finish, the next one never ran, and it says what ended it.
  expect(await statuses()).toEqual(["terminated", "terminated"]);
}, 300_000);
