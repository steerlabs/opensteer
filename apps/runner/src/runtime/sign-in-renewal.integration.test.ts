import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createId } from "@opensteer/core";
import {
  HarnessRegistry,
  answerWithJson,
  resetSignInRenewalsForTest,
  startSignInServiceStandIn,
  type HarnessProviderState,
} from "@opensteer/harness";
import {
  ClaudeHarnessDriver,
  claudeAgentSdk,
  inspectClaudeExecutable,
} from "@opensteer/harness-claude";
import {
  createHostTransport,
  providerContinuationIdentityProjector,
} from "@opensteer/runner-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionContainment } from "./execution-containment.js";
import { RunnerRuntime } from "./runtime.js";

/** Close to the longest Claude itself waits for its sign-in service, and then for the profile. */
const serviceDelayMs = 25_000;
const profileDelayMs = 9_000;

const agentSkills = {
  paths: {
    "opensteer:skills": "/skills/skills",
    "opensteer:memory": "/skills/memory",
    "opensteer:home-setup": "/skills/home-setup",
    "opensteer:manager": "/skills/manager",
    "opensteer:plugins": "/skills/plugins",
    "opensteer:browser": "/skills/browser",
    "opensteer:code": "/skills/code",
    "opensteer:computer-use": "/skills/computer-use",
    "opensteer:computers": "/skills/computers",
    "opensteer:devices": "/skills/devices",
    "opensteer:interface": "/skills/interface",
    "opensteer:automations": "/skills/automations",
  },
  rootPath: "/skills",
} as const;

const cleanups: (() => Promise<unknown>)[] = [];
beforeEach(() => resetSignInRenewalsForTest());
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The Claude Code this repository pins. */
function pinnedClaude(): string {
  const sdk = createRequire(
    createRequire(import.meta.url).resolve("@opensteer/harness-claude"),
  ).resolve("@anthropic-ai/claude-agent-sdk");
  const name = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  return join(dirname(createRequire(sdk).resolve(`${name}/package.json`)), "claude");
}

/** An account whose made-up sign-in is about to expire, and its slow sign-in service. */
async function account() {
  const home = await mkdtemp(join(tmpdir(), "slow-renewal-"));
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const scopes = ["user:inference", "user:profile"];
  const asked = Promise.withResolvers<void>();
  const service = await startSignInServiceStandIn({
    hosts: ["platform.claude.com", "api.anthropic.com"],
    answer(request, body, response) {
      const later = (ms: number, answer: unknown) =>
        setTimeout(() => answerWithJson(response, 200, answer), ms).unref();
      if (request.url?.startsWith("/api/oauth/profile")) return later(profileDelayMs, {});
      if (!body.includes("stand-in-renewing")) return answerWithJson(response, 404, {});
      asked.resolve();
      later(serviceDelayMs, {
        token_type: "Bearer",
        access_token: "stand-in-renewed",
        refresh_token: "stand-in-next",
        expires_in: 8 * 60 * 60,
        scope: scopes.join(" "),
      });
    },
    otherHost: () => undefined,
  });
  cleanups.push(() => service.close());
  const file = join(home, ".claude", ".credentials.json");
  await mkdir(dirname(file), { mode: 0o700 });
  const signIn = {
    accessToken: "stand-in-old",
    refreshToken: "stand-in-renewing",
    expiresAt: Date.now() + 4 * 60_000,
    scopes,
    subscriptionType: "pro",
  };
  await writeFile(file, JSON.stringify({ claudeAiOauth: signIn }), { mode: 0o600 });
  const authority = join(home, "stand-in.pem");
  await writeFile(authority, service.certificate);
  const providerState: HarnessProviderState = {
    kind: "ambient",
    continuationKey: "slow-renewal",
    privateStateRoot: home,
    providerHomeDirectory: undefined,
    store: { id: "slow-renewal", directory: dirname(file) },
  };
  return {
    asked: asked.promise,
    environment: {
      HOME: home,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HTTPS_PROXY: service.proxy,
      https_proxy: service.proxy,
      NODE_EXTRA_CA_CERTS: authority,
    },
    home,
    providerState,
    token: async () =>
      (JSON.parse(await readFile(file, "utf8")) as { claudeAiOauth: typeof signIn }).claudeAiOauth
        .accessToken,
  };
}

// Workers serve Linux computers, and on macOS Claude keeps a sign-in in the keychain.
describe.skipIf(process.platform !== "linux")("a slow renewal by the real Claude Code", () => {
  const driver = () =>
    new ClaudeHarnessDriver({
      executable: pinnedClaude(),
      inspectExecutable: inspectClaudeExecutable,
      nodeExecutable: process.execPath,
      sdk: claudeAgentSdk,
    });

  /** One account renewed for a Run about to be placed, another by an ordinary inspection. */
  async function renewing() {
    const [placed, inspected] = await Promise.all([account(), account()]);
    const log = vi.fn();
    const adapter = await driver().create({
      config: {},
      instanceId: createId("harnessInstance"),
      log,
      sourceId: "anthropic",
    });
    cleanups.push(() => adapter.close());
    const [launch] = await Promise.all([
      // It does not wait for a renewal this slow, which goes on by itself.
      adapter.workerLaunch!({
        engineVerdicts: { placeable: async () => true, distrust: () => undefined },
        environment: placed.environment,
        personalContext: true,
        providerState: placed.providerState,
        threadStateDirectory: placed.home,
      }),
      driver().inspect({
        config: {},
        environment: inspected.environment,
        providerState: inspected.providerState,
        signal: new AbortController().signal,
        sourceId: "anthropic",
        workingDirectory: inspected.home,
      }),
    ]);
    expect(launch).toBeUndefined();
    await Promise.all([placed.asked, inspected.asked]);
    expect(await Promise.all([placed.token(), inspected.token()])).toEqual([
      "stand-in-old",
      "stand-in-old",
    ]);
    return { inspected, log, placed };
  }

  it("is saved, whether it was made for a Run or by an inspection", async () => {
    const { inspected, log, placed } = await renewing();
    await vi.waitFor(
      async () => {
        expect(await placed.token()).toBe("stand-in-renewed");
        expect(await inspected.token()).toBe("stand-in-renewed");
        expect(log).toHaveBeenCalledWith(
          "info",
          "claude.sign-in-renewal",
          expect.objectContaining({ started: true, expiryMoved: true }),
        );
      },
      { timeout: 60_000, interval: 250 },
    );
  }, 90_000);

  it("is saved before a Runner that is told to stop ends", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "slow-renewal-runner-"));
    cleanups.push(() => rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 }));
    const bootId = "boot-slow-renewal";
    const runnerId = createId("runner");
    const runtime = new RunnerRuntime({
      agentHome: {
        ensure: async () => dataDirectory,
        folder: async ({ path }) => path,
        prepare: async () => ({
          computerId: runnerId,
          instructions: undefined,
          path: dataDirectory,
        }),
      },
      agentSkills,
      bootId,
      browserHarnessExecutable: "/opt/opensteer/browser-harness",
      containment: new ExecutionContainment({ bootId, dataDirectory }),
      dataDirectory,
      deploymentShape: { kind: "personal" },
      environmentId: createId("environment"),
      harnesses: new HarnessRegistry(),
      hostTransport: createHostTransport({
        hostOrigin: new URL("https://host.example"),
        mode: "development",
      }),
      nativeFsHelperBinary: "/opt/opensteer/native-fs",
      nodeExecutable: process.execPath,
      privateStateDirectory: join(dataDirectory, "private"),
      projectContinuationIdentity: providerContinuationIdentityProjector(
        generateKeyPairSync("ed25519").privateKey,
      ),
    });
    const { inspected, placed } = await renewing();
    await runtime.close(true);
    // Its process could end now, and every engine with it.
    expect(await Promise.all([placed.token(), inspected.token()])).toEqual([
      "stand-in-renewed",
      "stand-in-renewed",
    ]);
  }, 90_000);
});
