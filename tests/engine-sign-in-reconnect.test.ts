import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { HarnessAuthenticationCoordinator } from "../apps/host/src/identity/harness-authentication-coordinator.js";
import { testNativeFsHelperBinary } from "../apps/host/src/threads/home-files.test-support.js";
import { RunnerRuntime } from "../apps/runner/src/runtime/runtime.js";
import { loadAgentSkillBundle } from "../apps/runner/src/skills/agent-skills.js";
import { createId } from "../packages/core/src/index.js";
import { HarnessRegistry } from "../packages/harness/src/index.js";
import { MuseHarnessDriver } from "../packages/harness-muse/src/index.js";
import { RunnerBootIdSchema } from "../packages/protocol/src/index.js";
import {
  createHostTransport,
  providerContinuationIdentityProjector,
} from "../packages/runner-client/src/index.js";

// The coordinator talks directly to the real Runner and driver. The CLI
// exposes two barriers so neither a network nor a Meta account is needed.
const offlineLogin = `
  import { existsSync } from "node:fs";
  if (process.argv.at(-1) === "logout") process.exit(0);
  if (process.argv.at(-1) !== "login") process.exit(1);
  let issued = false;
  setInterval(() => {
    if (!issued && existsSync(new URL("./issue", import.meta.url))) {
      console.log("Open this page to sign in: https://auth.meta.com/oauth/device/?code=ABCD-EFGH");
      console.log("confirm this code matches: ABCD-EFGH");
      issued = true;
    }
    if (issued && existsSync(new URL("./approved", import.meta.url))) process.exit(0);
  }, 10);
`;
const selection = { methodId: "muse-subscription", connectionSlot: "primary" };

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "opensteer-muse-reconnect-"));
  const cli = join(root, "muse.mjs");
  await writeFile(cli, offlineLogin);
  const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
  const environmentId = createId("environment");
  const driver = new MuseHarnessDriver({ executable: process.execPath, arguments: [cli] });
  const registry = new HarnessRegistry();
  registry.registerDriver(driver);
  const harness = {
    driverKind: driver.kind,
    config: {},
    id: createId("harnessInstance"),
    name: "Muse",
    runtimeRevision: 1,
    sourceId: "meta",
    stateKind: "isolated" as const,
  };
  const target = { environment: { id: environmentId, kind: "managed" as const }, harness };
  const runtime = new RunnerRuntime({
    environmentId,
    bootId,
    nativeFsHelperBinary: testNativeFsHelperBinary,
    nodeExecutable: process.execPath,
    harnesses: registry,
    dataDirectory: root,
    privateStateDirectory: join(root, "private"),
    agentSkills: await loadAgentSkillBundle(resolve("apps/runner/agent-skills")),
    browserHarnessExecutable: resolve("apps/runner/browser-harness/browser-harness.mjs"),
    deploymentShape: { kind: "personal" },
    hostTransport: createHostTransport({
      mode: "development",
      hostOrigin: new URL("http://127.0.0.1"),
    }),
    projectContinuationIdentity: providerContinuationIdentityProjector(
      generateKeyPairSync("ed25519").privateKey,
    ),
    agentHome: {
      folder: async ({ path }) => path,
      prepare: async () => ({ instructions: undefined, path: root }),
    },
  });
  const ready = vi.fn();
  const actions: string[] = [];
  let socket = new AbortController();
  const home = () => {
    const coordinator = new HarnessAuthenticationCoordinator({
      harnesses: { getHarnessInstance: async () => ({ ...harness, enabled: true }) },
      runners: {
        identityForEnvironment: () => (socket.signal.aborted ? undefined : { bootId }),
        manageHarnessAuthentication: async (_, request) => {
          actions.push(request.action);
          return (await runtime.handleHarnessAuthentication(request, socket.signal)).state;
        },
      },
    });
    coordinator.onAuthenticated(ready);
    return coordinator;
  };
  let coordinator = home();
  const signal = new AbortController().signal;
  return {
    ready,
    actions,
    ensure: async () => (await coordinator.ensure(target, signal, selection)).authentication,
    logout: () => coordinator.logout(target, signal),
    issue: () => writeFile(join(root, "issue"), ""),
    async completeOffline() {
      socket.abort();
      await writeFile(join(root, "issue"), "");
      await writeFile(join(root, "approved"), "");
      await vi.waitFor(
        () => {
          expect(runtime.signInAgeMs(harness.id, driver.kind)).toBeGreaterThanOrEqual(0);
        },
        { timeout: 5000 },
      );
      expect(ready).not.toHaveBeenCalled();
      socket = new AbortController();
      await coordinator.onRunnerConnected(environmentId);
    },
    restartHome() {
      coordinator.close();
      coordinator = home();
    },
    async close() {
      coordinator.close();
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    },
  };
}

it.each(["starting", "pending"])(
  "delivers one sign-in after disconnect while the accepted login is %s",
  async (phase) => {
    const fixture = await setup();
    try {
      if (phase === "pending") await fixture.issue();
      const state = await fixture.ensure();
      if (phase === "pending")
        expect(state).toMatchObject({
          status: "pending",
          challenge: { kind: "device-code", userCode: "ABCD-EFGH" },
        });
      else expect(state.status).toBe("not-started");
      await fixture.completeOffline();
      expect(fixture.actions).toEqual(["start", "read"]);
      expect(fixture.ready).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.close();
    }
  },
);

it.each(["sign-out", "expiry"])(
  "restarts the same method after the Runner forgets it on %s",
  async (reason) => {
    const fixture = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await fixture.issue();
      expect((await fixture.ensure()).status).toBe("pending");
      if (reason === "sign-out") {
        await fixture.logout();
      } else {
        vi.setSystemTime(Date.now() + 10 * 60_000);
        fixture.restartHome();
        expect((await fixture.ensure()).status).toBe("pending");
        // The Runner's original deadline is now past, but the restarted Home's is not.
        vi.setSystemTime(Date.now() + 6 * 60_000);
      }
      expect((await fixture.ensure()).status).toBe("pending");
      expect(fixture.ready).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await fixture.close();
    }
  },
);
