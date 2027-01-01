import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { parseHostConfig, type HostConfig } from "@opensteer/config";
import {
  CloudComputerClaimReceiptRequestSchema,
  CloudComputerClaimRequestSchema,
  CloudComputerIdSchema,
  cloudComputerClaimPath,
  cloudComputerClaimReceiptPath,
  ConnectProjectionRequestSchema,
  managedWorkspaceCheckPath,
  managedWorkspaceEnrollmentPath,
  type ManagedHomeClaimReceipt,
  type ManagedHomeClaimRequest,
  personalHostAccessRouteEnvelopeSha256,
  type PersonalHostAccessRouteEnvelope,
  WorkspacePermitCheckSchema,
} from "@opensteer/control-plane-protocol";
import {
  hostLeasePath,
  HostLeaseRequestSchema,
} from "@opensteer/control-plane-protocol/main-computer";
import {
  createId,
  everythingAgentGrant,
  HarnessIdSchema,
  includedAiModel,
  includedAiName,
  includedAiProvider,
  ModelSelectionSchema,
  planSignInOff,
  type EnvironmentId,
  type HarnessInstanceId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  personalComputerGrant,
  personalSettings,
  type OpensteerStore,
} from "@opensteer/database";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import { enrollTestRunner } from "@opensteer/database/test-support/store";
import { apiVersionHeaders, hostKeyFingerprint } from "@opensteer/deployment-authority";
import {
  agentSessionGuardsCapability,
  HarnessInstanceCatalogSchema,
  RunnerBootIdSchema,
  RunnerDescriptorSchema,
  runEventsCapability,
  runExecuteRequiredCapabilities,
  runnerPowerStateCapability,
  sessionExchangePath,
  type HarnessInstanceCatalog,
  type RunnerHarnessDriver,
} from "@opensteer/protocol";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { exportJWK, SignJWT } from "jose";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  connectionCredentialPrefix,
  credentialHash,
} from "../mcp/connections/connection-authenticator.js";
import { mcpResourcePath } from "../mcp/connections/connection-oauth.js";
import {
  closed,
  connectPrimary,
  startPrivateMachineHost,
  waitForMessage,
  type PrimaryConnection,
} from "../runtime/private-machine-host.test-support.js";
import { createHostRuntime, type PersonalHostRuntime } from "../runtime/runtime.js";
import { injectRpcRequest, testRpcRequest } from "../server/test-host-api-request.js";
import { aiAccountDiscovery } from "../mcp/ai-accounts.js";
import { newTaskSelection } from "./new-task-selection.js";

const homeOrigin = "https://cc-home.example.test";
const accountOrigin = "https://accounts.example.test";
const cloudComputerId = "cc_0192f4a1-4444-4000-8000-000000000001";
const generation = 3;
const setupCode = randomBytes(32).toString("base64url");
const hostCredential = `osc_${randomBytes(32).toString("base64url")}`;
const linkGeneration = randomBytes(32).toString("base64url");
const accountKeys = generateKeyPairSync("ed25519");

const fakeCloudflared = `#!/usr/bin/env node
const at = process.argv[process.argv.indexOf("--metrics") + 1].split(":");
require("node:fs").readFileSync(process.argv[process.argv.indexOf("--token-file") + 1], "utf8");
require("node:http")
  .createServer((request, response) => response.writeHead(request.url === "/ready" ? 200 : 404).end())
  .listen(Number(at[1]), at[0]);
process.on("SIGTERM", () => process.exit(0));
`;

const allDrivers: readonly RunnerHarnessDriver[] = [
  {
    accessModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
    driverKind: HarnessIdSchema.parse("pi"),
    readiness: "configured",
    sources: [
      {
        fields: [],
        kind: "first-party",
        label: "Anthropic",
        quota: "none",
        sourceId: "anthropic",
        stateKinds: ["isolated"],
      },
      {
        fields: [],
        kind: "first-party",
        label: "OpenAI Codex",
        quota: "none",
        sourceId: "openai-codex",
        stateKinds: ["isolated"],
      },
    ],
  },
  {
    accessModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
    driverKind: HarnessIdSchema.parse("claude"),
    readiness: "configured",
    sources: [
      {
        fields: [],
        kind: "first-party",
        label: "Claude",
        quota: "windows",
        sourceId: "anthropic",
        stateKinds: ["isolated"],
      },
    ],
  },
  {
    accessModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
    driverKind: HarnessIdSchema.parse("opencode"),
    readiness: "configured",
    sources: [
      {
        fields: [],
        kind: "first-party",
        label: "OpenCode",
        quota: "none",
        sourceId: "opencode",
        stateKinds: ["isolated"],
      },
    ],
  },
];

function includedGrant(expiresInSeconds = 600): string {
  const now = Math.floor(Date.now() / 1000);
  return JSON.stringify({
    name: includedAiName,
    model: includedAiModel,
    origin: "https://10.0.0.1:4000",
    ca: "-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----\n",
    token: `ia1.cc_00000000-0000-4000-8000-000000000001.${now}.${now + expiresInSeconds}.${"a".repeat(43)}`,
  });
}

function includedReadyCatalog(harnessInstanceId: HarnessInstanceId): HarnessInstanceCatalog {
  return HarnessInstanceCatalogSchema.parse({
    driverKind: "pi",
    harnessInstanceId,
    status: "ready",
    continuationIdentity: { driverKind: "pi", continuationKey: `runner:v1:${"i".repeat(43)}` },
    connections: [
      {
        connectionSlot: "primary",
        label: includedAiName,
        status: "connected",
        authKind: "api-key",
        logoutSupported: false,
      },
    ],
    setupMethods: [],
    subProviders: [],
    models: [
      {
        providerId: includedAiProvider,
        modelId: includedAiModel,
        nativeModelId: includedAiModel,
        displayName: includedAiName,
        isDefault: true,
        options: [],
      },
    ],
    lightModel: { providerId: includedAiProvider, modelId: includedAiModel, options: {} },
  });
}

function ownPiReadyCatalog(harnessInstanceId: HarnessInstanceId): HarnessInstanceCatalog {
  return HarnessInstanceCatalogSchema.parse({
    driverKind: "pi",
    harnessInstanceId,
    status: "ready",
    continuationIdentity: { driverKind: "pi", continuationKey: `runner:v1:${"p".repeat(43)}` },
    connections: [
      {
        connectionSlot: "primary",
        label: "Anthropic API key",
        status: "connected",
        authKind: "api-key",
        logoutSupported: true,
      },
    ],
    setupMethods: [
      {
        connectionSlot: "primary",
        inputLabel: "API key",
        kind: "secret-input",
        label: "API key",
        methodId: "pi-api-key",
      },
    ],
    subProviders: [],
    models: [
      {
        providerId: "anthropic",
        modelId: "claude-haiku-5-5",
        nativeModelId: "claude-haiku-5-5",
        displayName: "Claude Haiku 5.5",
        isDefault: true,
        options: [],
      },
    ],
    lightModel: { providerId: "anthropic", modelId: "claude-haiku-5-5", options: {} },
  });
}

function opencodeFreeOnlyCatalog(harnessInstanceId: HarnessInstanceId): HarnessInstanceCatalog {
  return HarnessInstanceCatalogSchema.parse({
    driverKind: "opencode",
    harnessInstanceId,
    status: "ready",
    continuationIdentity: {
      driverKind: "opencode",
      continuationKey: `runner:v1:${"f".repeat(43)}`,
    },
    connections: [],
    setupMethods: [],
    subProviders: [],
    models: [
      {
        providerId: "opencode",
        modelId: "hy4-flash-free",
        nativeModelId: "hy4-flash-free",
        displayName: "HY4 Flash Free",
        isDefault: true,
        options: [],
      },
    ],
    lightModel: { providerId: "opencode", modelId: "hy4-flash-free", options: {} },
  });
}

function opencodeMixedCatalog(harnessInstanceId: HarnessInstanceId): HarnessInstanceCatalog {
  return HarnessInstanceCatalogSchema.parse({
    driverKind: "opencode",
    harnessInstanceId,
    status: "ready",
    continuationIdentity: {
      driverKind: "opencode",
      continuationKey: `runner:v1:${"m".repeat(43)}`,
    },
    connections: [
      {
        connectionSlot: "primary",
        label: "OpenCode paid",
        status: "connected",
        authKind: "api-key",
        logoutSupported: true,
      },
    ],
    setupMethods: [],
    subProviders: [],
    models: [
      {
        providerId: "opencode",
        modelId: "paid-pro-1",
        nativeModelId: "paid-pro-1",
        displayName: "Paid Pro 1",
        isDefault: true,
        options: [],
      },
      {
        providerId: "opencode",
        modelId: "hy4-flash-free",
        nativeModelId: "hy4-flash-free",
        displayName: "HY4 Flash Free",
        isDefault: false,
        options: [],
      },
    ],
    lightModel: { providerId: "opencode", modelId: "paid-pro-1", options: {} },
  });
}

function claudePlanSignOutCatalog(harnessInstanceId: HarnessInstanceId): HarnessInstanceCatalog {
  return HarnessInstanceCatalogSchema.parse({
    driverKind: "claude",
    harnessInstanceId,
    status: "authentication-required",
    detail: "Sign in to Claude",
    connections: [],
    setupMethods: [
      {
        connectionSlot: "primary",
        kind: "browser-code",
        label: "Claude subscription",
        methodId: "claude-subscription",
      },
    ],
    subProviders: [],
    models: [],
  });
}

function piCodexMixedSignOutCatalog(harnessInstanceId: HarnessInstanceId): HarnessInstanceCatalog {
  return HarnessInstanceCatalogSchema.parse({
    driverKind: "pi",
    harnessInstanceId,
    status: "authentication-required",
    detail: "Sign in to Pi",
    connections: [],
    setupMethods: [
      {
        connectionSlot: "primary",
        kind: "device-code",
        label: "ChatGPT plan",
        methodId: "pi-device-code",
      },
      {
        connectionSlot: "primary",
        inputLabel: "API key",
        kind: "secret-input",
        label: "API key",
        methodId: "pi-api-key",
      },
    ],
    subProviders: [],
    models: [],
  });
}

async function writeCatalog(
  store: OpensteerStore,
  environmentId: EnvironmentId,
  harnessInstanceId: HarnessInstanceId,
  catalog: HarnessInstanceCatalog,
) {
  await store.database
    .insertInto("harnessCatalogs")
    .values({
      environmentId,
      harnessInstanceId,
      catalog: JSON.stringify(catalog) as never,
      capturedAt: new Date(),
      lastReadyAt: catalog.status === "ready" ? new Date() : null,
      retained: false,
    })
    .onConflict((oc) =>
      oc.columns(["environmentId", "harnessInstanceId"]).doUpdateSet({
        catalog: JSON.stringify(catalog) as never,
        capturedAt: new Date(),
        lastReadyAt: catalog.status === "ready" ? new Date() : null,
        retained: false,
      }),
    )
    .execute();
}

/**
 * Written until it has stayed for a second: a computer that just connected still drops what was not
 * there, or not ready, when it did.
 */
async function seedCatalog(...seed: Parameters<typeof writeCatalog>) {
  const [store, environmentId, harnessInstanceId, catalog] = seed;
  await writeCatalog(...seed);
  let seen = 0;
  await expect
    .poll(
      async () => {
        const [kept] = await store.listHarnessCatalogs([environmentId], [harnessInstanceId], {
          recorded: true,
        });
        seen = kept?.catalog.status === catalog.status ? seen + 1 : 0;
        if (!seen) await writeCatalog(...seed);
        return seen;
      },
      { interval: 250, timeout: 20_000 },
    )
    .toBeGreaterThanOrEqual(5);
}

/** The Home's own address without a proxy in front of it. */
function throughApp(app: PersonalHostRuntime["app"]) {
  return async (url: string | URL, init?: RequestInit): Promise<Response> => {
    // The stream a client may also open stays open for good: this one does without.
    if ((init?.method ?? "GET") === "GET") return new Response(null, { status: 405 });
    const { host, pathname } = new URL(url);
    const response = await app.inject({
      method: init!.method as "POST" | "DELETE",
      url: pathname,
      headers: {
        ...Object.fromEntries(new Headers(init!.headers)),
        host,
        "x-forwarded-proto": "https",
      },
      ...(typeof init!.body === "string" ? { payload: init!.body } : {}),
    });
    const headers = new Headers();
    for (const [name, value] of Object.entries(response.headers))
      if (value !== undefined) headers.set(name, String(value));
    const empty = [202, 204].includes(response.statusCode);
    return new Response(empty ? null : response.body, { status: response.statusCode, headers });
  };
}

async function connectEverythingAgent(
  close: (() => Promise<unknown>)[],
  store: OpensteerStore,
  ownerId: UserId,
  /** The app, for a Home that takes agents at its own address only. */
  at: { readonly origin: string | URL; readonly app?: PersonalHostRuntime["app"] },
) {
  const connections = new AgentConnectionStore(store.database);
  const record = await connections.create({
    userId: ownerId,
    label: "Seam reader test agent",
    clientName: "Seam reader test agent",
    accessMode: "full-access",
    resource: new URL(mcpResourcePath, at.origin).href,
    expiresAt: new Date(Date.now() + 60 * 60_000),
    grant: everythingAgentGrant,
  });
  const token = `${connectionCredentialPrefix}${randomBytes(32).toString("base64url")}`;
  await connections.connect(record.id, { accessHash: credentialHash(token) });
  const client = new Client({ name: "seam-reader-test", version: "1" });
  close.unshift(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcpResourcePath, at.origin), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      ...(at.app ? { fetch: throughApp(at.app) } : {}),
    }) as unknown as Transport,
  );
  return async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
    };
}

async function connectFullRunner(
  port: number,
  environmentId: EnvironmentId,
  runnerId: RunnerId,
  credentials:
    | { readonly privateKey: KeyObject; readonly token?: undefined }
    | { readonly privateKey?: undefined; readonly token: string },
  linux = false,
) {
  return connectPrimary(
    port,
    RunnerDescriptorSchema.parse({
      bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
      capabilities: [
        agentSessionGuardsCapability,
        "filesystem",
        "network-egress",
        "background-text-v1",
        ...runExecuteRequiredCapabilities,
        runEventsCapability,
        ...(linux ? [runnerPowerStateCapability] : []),
      ],
      ...(linux ? { device: { form: "server", platform: "linux" } } : {}),
      modules: {
        agents: {
          environmentIds: [environmentId],
          harnessDrivers: [...allDrivers],
          // As every Runner says: without it a new connection drops each saved catalog.
          reconcileHarnessInspection: 1,
        },
      },
      name: linux ? "Linux workspace" : "Test Mac",
      runnerId,
      runnerKind: "main",
      runtimeVersion: "integration",
    }),
    credentials,
  );
}

const includedSelection = ModelSelectionSchema.parse({
  providerId: includedAiProvider,
  modelId: includedAiModel,
  options: {},
});
const freeSelection = ModelSelectionSchema.parse({
  providerId: "opencode",
  modelId: "hy4-flash-free",
  options: {},
});
const paidOpencodeSelection = ModelSelectionSchema.parse({
  providerId: "opencode",
  modelId: "paid-pro-1",
  options: {},
});
const ownPiSelection = ModelSelectionSchema.parse({
  providerId: "anthropic",
  modelId: "claude-haiku-5-5",
  options: {},
});

function claimingAccount() {
  let give: ((claim: ManagedHomeClaimRequest | null) => void) | undefined;
  let asked = Promise.withResolvers<void>();
  let answer: ((receipt: ManagedHomeClaimReceipt | undefined) => void) | undefined;
  let done = false;
  const settle = (receipt?: ManagedHomeClaimReceipt) => {
    answer?.(receipt);
    answer = undefined;
  };
  return {
    done: () => {
      done = true;
      give?.(null);
    },
    fetch:
      (next: typeof globalThis.fetch): typeof globalThis.fetch =>
      async (url, init) => {
        const id = CloudComputerIdSchema.parse(cloudComputerId);
        const path = new URL(String(url)).pathname;
        if (path === cloudComputerClaimPath(id)) {
          CloudComputerClaimRequestSchema.parse(JSON.parse(String(init?.body)));
          settle();
          if (done) return Response.json({ claim: null });
          const offered = new Promise<ManagedHomeClaimRequest | null>((resolvePromise) => {
            give = resolvePromise;
          });
          asked.resolve();
          const claim = await Promise.race([
            offered,
            once(init!.signal!, "abort").then(() => {
              throw new Error("The Home stopped asking");
            }),
          ]);
          return Response.json({ claim });
        }
        if (path === cloudComputerClaimReceiptPath(id)) {
          const body = CloudComputerClaimReceiptRequestSchema.parse(JSON.parse(String(init?.body)));
          settle(body.receipt);
          return done ? Response.json({ recorded: true }) : new Response(null, { status: 503 });
        }
        return next(url, init);
      },
    async claim(token: string) {
      while (!give) await asked.promise;
      const receipt = new Promise<ManagedHomeClaimReceipt | undefined>((resolvePromise) => {
        answer = resolvePromise;
      });
      const offer = give;
      give = undefined;
      asked = Promise.withResolvers();
      offer({ schemaVersion: 1, setupCode, assertion: token, hostCredential });
      return receipt;
    },
  };
}

async function startCloudComputerFixture(
  close: (() => Promise<unknown>)[],
  leaseState: {
    reachable: boolean;
    includedAi?: string | undefined;
    aiPlansOff?: readonly string[] | undefined;
  },
) {
  const database = await cloneTestDatabase("host");
  close.unshift(async () => database.drop?.());
  const directory = await mkdtemp(join(tmpdir(), "opensteer-included-readers-"));
  close.unshift(() => rm(directory, { recursive: true, force: true }));
  const port = await freePort();
  const binary = join(directory, "cloudflared");
  await writeFile(binary, fakeCloudflared, { mode: 0o755 });
  const environmentId = createId("environment");
  const config: HostConfig = parseHostConfig({
    OPENSTEER_MODE: "development",
    OPENSTEER_DEPLOYMENT_KIND: "personal",
    OPENSTEER_DATABASE_URL: database.url,
    OPENSTEER_AUTH_SECRET: "included-readers-auth-secret".padEnd(48, "s"),
    OPENSTEER_HOST_DATA_DIR: join(directory, "host"),
    OPENSTEER_PORT: String(port),
    OPENSTEER_BIND_ADDRESS: "127.0.0.1",
    OPENSTEER_CANONICAL_ORIGIN: homeOrigin,
    OPENSTEER_HOSTING_ENVIRONMENT_ID: environmentId,
    OPENSTEER_AGENT_HOME: join(directory, "agent-home"),
    OPENSTEER_NATIVE_FS_HELPER: resolve("apps/runner/native-fs-helper/opensteer-native-fs"),
    OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: setupCode,
    OPENSTEER_LOCAL_PASSWORD_ENABLED: "false",
    OPENSTEER_MANAGED_HOME_PERSONAL_LINUX: "true",
    OPENSTEER_SIGNUP_POLICY: "closed",
    OPENSTEER_MANAGED_HOME_ID: cloudComputerId,
    OPENSTEER_MANAGED_HOME_GENERATION: String(generation),
    OPENSTEER_MANAGED_HOME_ACCOUNT_ORIGIN: accountOrigin,
    OPENSTEER_PORTAL_ORIGIN: "https://portal.example.test",
    OPENSTEER_MANAGED_HOME_OIDC_CLIENT_ID: "occ_0192f4a1-4444-4000-8000-000000000001",
    OPENSTEER_MANAGED_HOME_OIDC_CLIENT_SECRET: `ocs_${randomBytes(32).toString("base64url")}`,
  });

  const id = CloudComputerIdSchema.parse(cloudComputerId);
  const subject = "acct_0192f4a1-4444-4000-8000-000000000002";
  const permit = { requestId: randomUUID(), proof: randomBytes(32).toString("base64url") };
  const projections: ReturnType<typeof ConnectProjectionRequestSchema.parse>[] = [];
  let stable = "";
  let identity = { deploymentId: "", hostInstanceId: "", hostKeyFingerprint: "" };
  const claiming = claimingAccount();
  const accountFetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === `${accountOrigin}/api/auth/jwks`) {
      return Response.json({
        keys: [{ ...(await exportJWK(accountKeys.publicKey)), alg: "EdDSA", kid: "account-key" }],
      });
    }
    if (url === `${accountOrigin}/v1/host/browser-sessions`) return Response.json({ ended: [] });
    if (url === accountOrigin + managedWorkspaceCheckPath(id)) {
      const check = WorkspacePermitCheckSchema.parse(JSON.parse(String(init?.body)));
      if (check.permit.requestId !== permit.requestId || check.permit.proof !== permit.proof)
        return new Response(null, { status: 403 });
      return Response.json({ subject, requestId: permit.requestId, personalLinux: true });
    }
    if (url === `${accountOrigin}/v1/host/connect/provision`) {
      const body = JSON.parse(String(init?.body)) as { hostInstanceId: string };
      return Response.json({
        canonicalOrigin: homeOrigin,
        deploymentId: identity.deploymentId,
        connectorCredentialGeneration: 1,
        hostInstanceId: body.hostInstanceId,
        hostKeyFingerprint: identity.hostKeyFingerprint,
        routeOrigin: stable,
        tunnelToken: randomBytes(48).toString("base64url"),
      });
    }
    if (url === `${accountOrigin}/v1/host/connect` && init?.method === "PUT") {
      const body = ConnectProjectionRequestSchema.parse(JSON.parse(String(init.body)));
      projections.push(body);
      return Response.json({
        accessRoute: body.accessRoute,
        generation: body.generation,
        lastSeenAt: null,
        origin: body.origin,
        state: body.state,
      });
    }
    if (url === accountOrigin + hostLeasePath && init?.method === "POST") {
      if (!leaseState.reachable) return new Response(null, { status: 503 });
      const lease = HostLeaseRequestSchema.parse(JSON.parse(String(init.body)));
      return Response.json({
        status: "current",
        epoch: lease.epoch,
        leaseGeneration: lease.leaseGeneration ?? 1,
        leaseSeconds: 3600,
        transfer: null,
        ...(leaseState.includedAi !== undefined ? { includedAi: leaseState.includedAi } : {}),
        ...(leaseState.aiPlansOff !== undefined ? { aiPlansOff: leaseState.aiPlansOff } : {}),
      });
    }
    return new Response(null, { status: 404 });
  };

  let activeHost: PersonalHostRuntime | undefined;
  let activeRunner: PrimaryConnection | undefined;
  let runnerKey: KeyObject | undefined;
  const runnerId = createId("runner");
  const boot = async (reconnectRunner: boolean) => {
    if (activeRunner) {
      activeRunner.socket.close();
      await closed(activeRunner.socket);
      activeRunner = undefined;
    }
    if (activeHost) {
      await activeHost.close();
      activeHost = undefined;
    }
    const { host } = await ownTestDatabaseProducer(database.url, async () => {
      const runtime = await createHostRuntime(config, {
        personalAccountGrantFetch: accountFetch,
        accountControlFetch: claiming.fetch(accountFetch),
        accountDirectoryFetch: accountFetch,
        managedConnectorBinary: binary,
      });
      if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
      return { host: runtime, close: () => runtime.close() };
    });
    activeHost = host;
    await host.listen();
    if (reconnectRunner && runnerKey) {
      activeRunner = await connectFullRunner(
        port,
        environmentId,
        runnerId,
        { privateKey: runnerKey },
        true,
      );
    }
    return host;
  };
  close.unshift(async () => {
    if (activeRunner) {
      activeRunner.socket.close();
      await closed(activeRunner.socket);
    }
    await activeHost?.close();
  });

  // Boot once with reachable lease so owner claim, Linux runner enrollment, & Connect route complete.
  const initialReachable = leaseState.reachable;
  const initialIncluded = leaseState.includedAi;
  const initialPlansOff = leaseState.aiPlansOff;
  leaseState.reachable = true;
  leaseState.includedAi = undefined;
  leaseState.aiPlansOff = undefined;

  let host = await boot(false);
  const wellKnown = (await host.app.inject({ method: "GET", url: "/.well-known/opensteer" })).json<{
    authority: {
      document: { deploymentId: string; hostInstanceId: string };
      publicKey: { spki: string };
    };
  }>();
  identity = {
    deploymentId: wellKnown.authority.document.deploymentId,
    hostInstanceId: wellKnown.authority.document.hostInstanceId,
    hostKeyFingerprint: hostKeyFingerprint(wellKnown.authority.publicKey.spki),
  };
  stable = `https://connect-${identity.deploymentId.slice("dep_".length)}.connect.example.test`;
  const issuedAt = Math.floor(Date.now() / 1_000);
  const claimAssertion = await new SignJWT({
    tokenUse: "opensteer-managed-home-claim",
    authority: { canonicalOrigin: homeOrigin, ...identity },
    claim: { cloudComputerId, generation },
    owner: { displayName: "Test Owner", email: "owner@example.test", emailVerified: true },
    link: {
      generation: linkGeneration,
      hostCredentialSha256: createHash("sha256").update(hostCredential).digest("base64url"),
    },
  })
    .setProtectedHeader({ alg: "EdDSA", kid: "account-key" })
    .setIssuer(accountOrigin)
    .setAudience(homeOrigin)
    .setSubject(subject)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 120)
    .setJti(`mhc_${randomUUID()}`)
    .sign(accountKeys.privateKey);
  expect(await claiming.claim(claimAssertion)).toBeDefined();
  claiming.done();

  // Enroll and attach the managed personal Linux main Runner.
  const enrollment = await host.app.inject({
    method: "POST",
    url: managedWorkspaceEnrollmentPath,
    headers: { host: "cc-home.example.test", "x-forwarded-proto": "https" },
    payload: permit,
  });
  expect(enrollment.statusCode, enrollment.body).toBe(200);
  activeRunner = await connectFullRunner(
    port,
    environmentId,
    runnerId,
    { token: enrollment.json<{ token: string }>().token },
    true,
  );
  runnerKey = activeRunner.privateKey;
  const { ownerId } = await vi.waitFor(() => personalSettings(host.store.database), {
    timeout: 15_000,
  });
  await expect
    .poll(() => projections.filter(({ state }) => state === "ready").length, { timeout: 15_000 })
    .toBeGreaterThan(0);

  const route = projections.at(-1)!.accessRoute as PersonalHostAccessRouteEnvelope;
  const sessionGrant = await new SignJWT({
    account: { issuer: accountOrigin, subject },
    authority: route.document.authority,
    clientSurface: "desktop",
    deploymentId: identity.deploymentId,
    personalHostAccessRouteEnvelopeSha256: personalHostAccessRouteEnvelopeSha256(route),
    route: route.document,
    routeGeneration: route.document.route.generation,
    targetKind: "personal-connect",
    tokenUse: "opensteer-account-host-session",
  })
    .setProtectedHeader({ alg: "EdDSA", kid: "account-key" })
    .setIssuer(accountOrigin)
    .setAudience(homeOrigin)
    .setExpirationTime(issuedAt + 120)
    .setIssuedAt(issuedAt)
    .setJti(`ahs_${randomUUID()}`)
    .setSubject(subject)
    .sign(accountKeys.privateKey);
  const atRoute = { host: new URL(stable).host, "x-forwarded-proto": "https" };
  const exchanged = await host.app.inject({
    method: "POST",
    url: sessionExchangePath,
    headers: { ...atRoute, "content-type": "application/json", ...apiVersionHeaders() },
    payload: {
      credential: { expectedRoute: route, grant: sessionGrant, kind: "account-connect-grant" },
      credentialDelivery: "cookie",
      schemaVersion: 2,
    },
  });
  expect(exchanged.statusCode, exchanged.body).toBe(200);
  const ownerHeaders = {
    ...atRoute,
    cookie: exchanged.cookies.map(({ name, value }) => `${name}=${value}`).join("; "),
    origin: stable,
  };

  leaseState.reachable = initialReachable;
  leaseState.includedAi = initialIncluded;
  leaseState.aiPlansOff = initialPlansOff;

  return {
    get host() {
      return host;
    },
    directory,
    environmentId,
    ownerId,
    ownerHeaders,
    port,
    get runnerSocket() {
      return activeRunner!.socket;
    },
    get agentsAt() {
      return { origin: homeOrigin, app: host.app };
    },
    async restart(options?: { clearPolicyMarker?: boolean }) {
      if (options?.clearPolicyMarker) {
        await rm(join(directory, "host", "home-ai-policy"), { force: true });
      }
      host = await boot(true);
      return host;
    },
  };
}

async function rpcJson(
  origin: string | URL,
  headers: Record<string, string>,
  method: string,
  payload: unknown,
) {
  const response = await fetch(new URL(`/v1/rpc/${method}`, origin), {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** What `opensteer_ai_account_list` answers a Run with. */
async function listAccounts(store: OpensteerStore, userId: UserId) {
  const { accounts } = await aiAccountDiscovery({
    store,
    userId,
    input: {},
    connected: () => true,
    canRun: () => true,
  });
  return accounts;
}

async function readPreview(host: {
  readonly origin: URL | string;
  readonly ownerHeaders: Record<string, string>;
}) {
  const response = await testRpcRequest(
    host.origin,
    "automaticModels.get",
    {},
    { headers: host.ownerHeaders },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const close: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (close.length) await close.shift()!();
});

describe("Included AI & Home AI catalog readers (Find A)", () => {
  it("hides stale moved opensteer-included catalogs on a Mac across all six readers while leaving own-plan accounts untouched", async () => {
    const database = await cloneTestDatabase("host");
    close.unshift(async () => database.drop?.());
    const host = await startPrivateMachineHost(database.url, { logger: false });
    close.unshift(() => host.close());
    const environmentId = host.ownerEnvironmentId;
    const ownerId = host.ownerId;
    const mainRunnerRow = await host.store.database
      .selectFrom("runners")
      .select("id")
      .where("kind", "=", "main")
      .executeTakeFirstOrThrow();
    const macRunner = await connectFullRunner(
      host.hostPort,
      environmentId,
      mainRunnerRow.id,
      { privateKey: host.hostingPrivateKey },
      false,
    );
    close.unshift(async () => {
      macRunner.socket.close();
      await closed(macRunner.socket);
    });

    // Migrated included AI account with a stale ready catalog + saved defaultModel/history.
    const included = await host.store.createHarnessInstance({
      config: { includedAi: true },
      driverKind: HarnessIdSchema.parse("pi"),
      environmentId,
      name: includedAiName,
      sourceId: "anthropic",
      stateKind: "isolated",
    });
    await seedCatalog(host.store, environmentId, included.id, includedReadyCatalog(included.id));
    await host.store.rememberExecutionChoice(ownerId, {
      selection: {
        environmentId,
        harnessInstanceId: included.id,
        modelSelection: includedSelection,
      },
      picked: true,
      defaultModel: { driverKind: HarnessIdSchema.parse("pi"), modelSelection: includedSelection },
    });

    // 1. newTaskSelection must NOT pick stale included AI; it must throw blocked conflict.
    await expect.soft(newTaskSelection(host.store, ownerId, environmentId)).rejects.toMatchObject({
      code: "conflict",
      retryable: false,
    });

    // 2. ThreadService (thread.start default & explicit, thread.create, thread.execution.update)
    const defaultStart = await rpcJson(host.origin, host.ownerHeaders, "commands.dispatch", {
      type: "thread.start",
      environmentId,
      content: [{ type: "text", text: "Hello" }],
      idempotencyKey: randomUUID(),
    });
    expect.soft(defaultStart.status).toBe(409);

    const explicitStart = await rpcJson(host.origin, host.ownerHeaders, "commands.dispatch", {
      type: "thread.start",
      environmentId,
      execution: {
        accessMode: "full-access",
        harnessInstanceId: included.id,
        modelSelection: includedSelection,
      },
      content: [{ type: "text", text: "Hello" }],
      idempotencyKey: randomUUID(),
    });
    expect.soft(explicitStart.status).toBe(409);
    expect.soft(explicitStart.body).toMatchObject({
      error: { message: expect.stringContaining("Included AI has ended") },
    });

    const created = await rpcJson(host.origin, host.ownerHeaders, "commands.dispatch", {
      type: "thread.create",
      environmentId,
      harnessInstanceId: included.id,
      modelSelection: includedSelection,
      title: "Moved included",
      idempotencyKey: randomUUID(),
    });
    expect.soft(created.status).toBe(409);
    expect.soft(created.body).toMatchObject({
      error: { message: expect.stringContaining("Included AI has ended") },
    });

    // Own AI accounts on the same Mac (non-guest control).
    const ownPi = await host.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("pi"),
      environmentId,
      name: "Own Pi Key",
      sourceId: "anthropic",
      stateKind: "isolated",
    });
    const ownClaude = await host.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("claude"),
      environmentId,
      name: "Own Claude Plan",
      sourceId: "anthropic",
      stateKind: "isolated",
    });
    const ownOpencode = await host.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("opencode"),
      environmentId,
      name: "Own OpenCode",
      sourceId: "opencode",
      stateKind: "isolated",
    });
    await Promise.all([
      seedCatalog(host.store, environmentId, ownPi.id, ownPiReadyCatalog(ownPi.id)),
      seedCatalog(host.store, environmentId, ownClaude.id, claudePlanSignOutCatalog(ownClaude.id)),
      seedCatalog(
        host.store,
        environmentId,
        ownOpencode.id,
        opencodeFreeOnlyCatalog(ownOpencode.id),
      ),
    ]);

    const ownThread = await host.store.createThread({
      createdBy: ownerId,
      environmentId,
      harnessInstanceId: ownPi.id,
      modelSelection: ownPiSelection,
      title: "Own task",
      idempotencyKey: randomUUID(),
    });
    const rebind = await rpcJson(host.origin, host.ownerHeaders, "commands.dispatch", {
      type: "thread.execution.update",
      threadId: ownThread.thread.id,
      harnessInstanceId: included.id,
      modelSelection: includedSelection,
      idempotencyKey: randomUUID(),
    });
    expect.soft(rebind.status).toBe(409);
    const send = await rpcJson(host.origin, host.ownerHeaders, "commands.dispatch", {
      type: "thread.sendMessage",
      threadId: ownThread.thread.id,
      content: [{ type: "text", text: "Go on" }],
      execution: { harnessInstanceId: included.id, modelSelection: includedSelection },
      idempotencyKey: randomUUID(),
    });
    expect.soft(send.status, JSON.stringify(send.body)).toBe(409);

    const callAgent = await connectEverythingAgent(close, host.store, ownerId, {
      origin: host.origin,
    });
    expect
      .soft((await callAgent("opensteer_task_create", { message: "Do work" })).structuredContent)
      .toMatchObject({ error: { code: "conflict" } });

    // 3. opensteer_ai_account_list (delegationEngines)
    const listedAccounts = await listAccounts(host.store, ownerId);
    expect.soft(listedAccounts.find((a) => a.aiAccountId === included.id)).toMatchObject({
      status: "unavailable",
      models: [],
      detail: expect.stringContaining("Included AI has ended"),
    });
    expect.soft(listedAccounts.find((a) => a.aiAccountId === ownPi.id)).toMatchObject({
      status: "ready",
    });
    expect.soft(listedAccounts.find((a) => a.aiAccountId === ownOpencode.id)).toMatchObject({
      status: "ready",
    });

    // 4. opensteer_state engines (+ modelPage)
    const enginesState = await callAgent("opensteer_state", { area: "engines" });
    expect.soft(enginesState.isError).not.toBe(true);
    const harnesses = (
      enginesState.structuredContent as { view: { harnesses: Array<Record<string, unknown>> } }
    ).view.harnesses;
    expect.soft(harnesses.find((h) => h.id === included.id)).toMatchObject({
      status: "unavailable",
      connections: [],
      setupMethods: [],
    });
    expect.soft(harnesses.find((h) => h.id === ownClaude.id)).toMatchObject({
      status: "authentication-required",
      setupMethods: [expect.objectContaining({ methodId: "claude-subscription" })],
    });
    const includedModelPage = await callAgent("opensteer_state", {
      area: "engines",
      modelPage: { harnessInstanceId: included.id },
    });
    expect.soft(includedModelPage.structuredContent).toMatchObject({
      view: { harnessInstanceId: included.id, models: [] },
    });

    // 5. PersonalActions.#signInReady
    const signInIncluded = await callAgent("opensteer_command", {
      command: {
        type: "harness.authentication.begin",
        environmentId,
        harnessInstanceId: included.id,
      },
    });
    expect.soft(signInIncluded.isError).toBe(true);
    expect.soft(signInIncluded.structuredContent).toMatchObject({
      error: { code: "conflict", message: expect.stringContaining("current sign-in method") },
    });
    const signInOwnClaude = await callAgent("opensteer_command", {
      command: {
        type: "harness.authentication.begin",
        environmentId,
        harnessInstanceId: ownClaude.id,
      },
    });
    expect.soft(signInOwnClaude.isError).not.toBe(true);

    // 6. readAutomaticModelPreview (automaticModels.get)
    const previewBlocked = await readPreview(host);
    expect.soft(previewBlocked.status).toBe(200);
    expect
      .soft(
        (previewBlocked.body as { data: { naming: { harnessInstanceId: string } | null } }).data
          .naming?.harnessInstanceId,
      )
      .not.toBe(included.id);

    // Control: own Pi works identically through newTaskSelection & automaticModels.get.
    await host.store.rememberExecutionChoice(ownerId, {
      selection: { environmentId, harnessInstanceId: ownPi.id, modelSelection: ownPiSelection },
      picked: true,
      defaultModel: { driverKind: HarnessIdSchema.parse("pi"), modelSelection: ownPiSelection },
    });
    expect.soft(await newTaskSelection(host.store, ownerId, environmentId)).toMatchObject({
      harnessInstanceId: ownPi.id,
      modelSelection: ownPiSelection,
    });
    const previewOwn = await readPreview(host);
    expect.soft(previewOwn.status).toBe(200);
    const { naming } = (
      previewOwn.body as { data: { naming: { harnessInstanceId: string } | null } }
    ).data;
    expect.soft([ownPi.id, ownOpencode.id]).toContain(naming?.harnessInstanceId);
  }, 90_000);

  it("enforces policy before the first lease (aiCatalogPending) on a Cloud Computer without touching joined Macs", async () => {
    const leaseState = { reachable: false, includedAi: undefined as string | undefined };
    const cc = await startCloudComputerFixture(close, leaseState);
    const { environmentId, ownerId, ownerHeaders } = cc;

    const freeOnly = await cc.host.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("opencode"),
      environmentId,
      name: "Cloud Free OpenCode",
      sourceId: "opencode",
      stateKind: "isolated",
    });
    const mixed = await cc.host.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("opencode"),
      environmentId,
      name: "Cloud Mixed OpenCode",
      sourceId: "opencode",
      stateKind: "isolated",
    });
    const included = await cc.host.store.createHarnessInstance({
      config: { includedAi: true },
      driverKind: HarnessIdSchema.parse("pi"),
      environmentId,
      name: includedAiName,
      sourceId: "anthropic",
      stateKind: "isolated",
    });
    const joinedMacEnv = createId("environment");
    const joinedMacRunner = createId("runner");
    await enrollTestRunner(cc.host.store, {
      createdBy: ownerId,
      environmentId: joinedMacEnv,
      runnerId: joinedMacRunner,
      runnerKind: "local",
      name: "Joined Mac",
      tokenSuffix: joinedMacRunner,
      allowedModules: personalComputerGrant,
    });
    const macFree = await cc.host.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("opencode"),
      environmentId: joinedMacEnv,
      name: "Mac Free OpenCode",
      sourceId: "opencode",
      stateKind: "isolated",
    });

    await cc.restart({ clearPolicyMarker: true });
    await Promise.all([
      seedCatalog(cc.host.store, environmentId, freeOnly.id, opencodeFreeOnlyCatalog(freeOnly.id)),
      seedCatalog(cc.host.store, environmentId, mixed.id, opencodeMixedCatalog(mixed.id)),
      seedCatalog(cc.host.store, environmentId, included.id, includedReadyCatalog(included.id)),
      seedCatalog(cc.host.store, joinedMacEnv, macFree.id, opencodeFreeOnlyCatalog(macFree.id)),
    ]);

    // 1. newTaskSelection: picks paid-pro-1, never hy4-flash-free or opensteer-included.
    expect.soft(await newTaskSelection(cc.host.store, ownerId, environmentId)).toMatchObject({
      harnessInstanceId: mixed.id,
      modelSelection: paidOpencodeSelection,
    });

    // 2. ThreadService: refuses free-only and included; accepts paid. An unlisted model on an
    // account that runs others is the dispatcher's to refuse, once the first lease is here.
    for (const [label, harnessInstanceId, modelSelection] of [
      ["free-only OpenCode", freeOnly.id, freeSelection],
      ["stale included AI", included.id, includedSelection],
    ] as const) {
      const start = await injectRpcRequest(
        cc.host.app,
        "commands.dispatch",
        {
          type: "thread.start",
          environmentId,
          execution: { accessMode: "full-access", harnessInstanceId, modelSelection },
          content: [{ type: "text", text: "Pre-lease test" }],
          idempotencyKey: randomUUID(),
        },
        ownerHeaders,
      );
      expect.soft(start.statusCode, `thread.start ${label}`).toBe(409);

      const create = await injectRpcRequest(
        cc.host.app,
        "commands.dispatch",
        {
          type: "thread.create",
          environmentId,
          harnessInstanceId,
          modelSelection,
          title: label,
          idempotencyKey: randomUUID(),
        },
        ownerHeaders,
      );
      expect.soft(create.statusCode, `thread.create ${label}`).toBe(409);
    }
    const paidCreate = await injectRpcRequest(
      cc.host.app,
      "commands.dispatch",
      {
        type: "thread.create",
        environmentId,
        harnessInstanceId: mixed.id,
        modelSelection: paidOpencodeSelection,
        title: "Paid OpenCode",
        idempotencyKey: randomUUID(),
      },
      ownerHeaders,
    );
    expect(paidCreate.statusCode, paidCreate.body).toBe(200);
    const paidThreadId = paidCreate.json<{ data: { thread: { id: string } } }>().data.thread.id;
    const rebindFree = await injectRpcRequest(
      cc.host.app,
      "commands.dispatch",
      {
        type: "thread.execution.update",
        threadId: paidThreadId,
        harnessInstanceId: freeOnly.id,
        modelSelection: freeSelection,
        idempotencyKey: randomUUID(),
      },
      ownerHeaders,
    );
    expect.soft(rebindFree.statusCode).toBe(409);

    const callAgent = await connectEverythingAgent(close, cc.host.store, ownerId, cc.agentsAt);

    // 3. opensteer_ai_account_list
    const accounts = await listAccounts(cc.host.store, ownerId);
    expect.soft(accounts.find((a) => a.aiAccountId === freeOnly.id)).toMatchObject({
      status: "preparing",
      models: [],
    });
    expect.soft(accounts.find((a) => a.aiAccountId === mixed.id)).toMatchObject({
      status: "ready",
      models: [expect.objectContaining({ modelId: "paid-pro-1" })],
    });
    expect.soft(accounts.find((a) => a.aiAccountId === included.id)).toMatchObject({
      status: "preparing",
      models: [],
    });

    // 4. opensteer_state engines (+ modelPage)
    const enginesState = await callAgent("opensteer_state", { area: "engines" });
    const harnesses = (
      enginesState.structuredContent as { view: { harnesses: Array<Record<string, unknown>> } }
    ).view.harnesses;
    expect.soft(harnesses.find((h) => h.id === freeOnly.id)).toMatchObject({ status: "preparing" });
    expect.soft(harnesses.find((h) => h.id === included.id)).toMatchObject({ status: "preparing" });
    expect.soft(harnesses.find((h) => h.id === macFree.id)).toMatchObject({ status: "ready" });
    const mixedPage = await callAgent("opensteer_state", {
      area: "engines",
      modelPage: { harnessInstanceId: mixed.id },
    });
    expect.soft(mixedPage.structuredContent).toMatchObject({
      view: {
        harnessInstanceId: mixed.id,
        models: [expect.objectContaining({ modelId: "paid-pro-1" })],
      },
    });

    // 5. readAutomaticModelPreview
    const preview = await injectRpcRequest(cc.host.app, "automaticModels.get", {}, ownerHeaders);
    expect.soft(preview.statusCode).toBe(200);
    expect
      .soft(
        preview.json<{
          data: { naming: { harnessInstanceId: string; modelDisplayName: string } | null };
        }>().data.naming,
      )
      // Its light model goes with the free ones, as when a guest's list is recorded.
      .toBeNull();

    // A refresh asked for now keeps the record of an account that only waits. The computer here
    // never answers, and a record is dropped before it is asked.
    const asked = waitForMessage(
      cc.runnerSocket,
      (message) =>
        message.type === "host.inspect-harnesses" && JSON.stringify(message).includes(freeOnly.id),
    );
    void injectRpcRequest(
      cc.host.app,
      "harness.catalog.refresh",
      { environmentId, harnessInstanceId: freeOnly.id, force: true },
      ownerHeaders,
    ).catch(() => undefined);
    await asked;
    const [kept] = await cc.host.store.listHarnessCatalogs([environmentId], [freeOnly.id], {
      recorded: true,
    });
    expect.soft(kept?.catalog.status).toBe("ready");

    // Recovery: when Account answers `undefined` (personal Cloud Computer), free models reappear.
    leaseState.reachable = true;
    leaseState.includedAi = undefined;
    await cc.restart();
    const afterPersonal = await cc.host.store.getHarnessCatalog(environmentId, freeOnly.id);
    expect.soft(afterPersonal).toMatchObject({
      status: "ready",
      models: [expect.objectContaining({ modelId: "hy4-flash-free" })],
    });
  }, 120_000);

  it("enforces ended, key-only, active-with-own-key, and aiPlansOff across all six readers while preserving planSignInOff", async () => {
    const leaseState: {
      reachable: boolean;
      includedAi?: string | undefined;
      aiPlansOff?: readonly string[] | undefined;
    } = {
      reachable: true,
      includedAi: includedGrant(),
      aiPlansOff: ["claude", "chatgpt"],
    };
    const cc = await startCloudComputerFixture(close, leaseState);
    const { environmentId, ownerId, ownerHeaders } = cc;

    const included = await cc.host.store.createHarnessInstance({
      config: { includedAi: true },
      driverKind: HarnessIdSchema.parse("pi"),
      environmentId,
      name: includedAiName,
      sourceId: "anthropic",
      stateKind: "isolated",
    });
    const ownPi = await cc.host.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("pi"),
      environmentId,
      name: "Own Anthropic Key",
      sourceId: "anthropic",
      stateKind: "isolated",
    });
    const cloudClaude = await cc.host.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("claude"),
      environmentId,
      name: "Cloud Claude",
      sourceId: "anthropic",
      stateKind: "isolated",
    });
    const cloudPiCodex = await cc.host.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("pi"),
      environmentId,
      name: "Cloud Pi Codex",
      sourceId: "openai-codex",
      stateKind: "isolated",
    });
    const joinedMacEnv = createId("environment");
    const joinedMacRunner = createId("runner");
    await enrollTestRunner(cc.host.store, {
      createdBy: ownerId,
      environmentId: joinedMacEnv,
      runnerId: joinedMacRunner,
      runnerKind: "local",
      name: "Joined Mac",
      tokenSuffix: joinedMacRunner,
      allowedModules: personalComputerGrant,
    });
    const macClaude = await cc.host.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("claude"),
      environmentId: joinedMacEnv,
      name: "Mac Claude",
      sourceId: "anthropic",
      stateKind: "isolated",
    });

    // Phase A: Active grant + aiPlansOff = ["claude", "chatgpt"].
    await cc.restart();
    await Promise.all([
      seedCatalog(cc.host.store, environmentId, included.id, includedReadyCatalog(included.id)),
      seedCatalog(cc.host.store, environmentId, ownPi.id, ownPiReadyCatalog(ownPi.id)),
      seedCatalog(
        cc.host.store,
        environmentId,
        cloudClaude.id,
        claudePlanSignOutCatalog(cloudClaude.id),
      ),
      seedCatalog(
        cc.host.store,
        environmentId,
        cloudPiCodex.id,
        piCodexMixedSignOutCatalog(cloudPiCodex.id),
      ),
      seedCatalog(
        cc.host.store,
        joinedMacEnv,
        macClaude.id,
        claudePlanSignOutCatalog(macClaude.id),
      ),
    ]);

    await cc.host.store.rememberExecutionChoice(ownerId, {
      selection: {
        environmentId,
        harnessInstanceId: included.id,
        modelSelection: includedSelection,
      },
      picked: true,
      defaultModel: { driverKind: HarnessIdSchema.parse("pi"), modelSelection: includedSelection },
    });
    const previewActiveIncluded = await injectRpcRequest(
      cc.host.app,
      "automaticModels.get",
      {},
      ownerHeaders,
    );
    expect.soft(previewActiveIncluded.statusCode).toBe(200);
    expect
      .soft(
        previewActiveIncluded.json<{ data: { naming: { harnessInstanceId: string } | null } }>()
          .data.naming,
      )
      .toMatchObject({ harnessInstanceId: included.id });

    // Plans switched off checks:
    const callAgentActive = await connectEverythingAgent(
      close,
      cc.host.store,
      ownerId,
      cc.agentsAt,
    );
    const enginesOff = await callAgentActive("opensteer_state", { area: "engines" });
    const offHarnesses = (
      enginesOff.structuredContent as { view: { harnesses: Array<Record<string, unknown>> } }
    ).view.harnesses;
    expect.soft(offHarnesses.find((h) => h.id === cloudClaude.id)).toMatchObject({
      status: "authentication-required",
      setupMethods: [],
    });
    expect.soft(offHarnesses.find((h) => h.id === cloudPiCodex.id)).toMatchObject({
      status: "authentication-required",
      setupMethods: [expect.objectContaining({ methodId: "pi-api-key" })],
    });
    expect.soft(offHarnesses.find((h) => h.id === macClaude.id)).toMatchObject({
      status: "authentication-required",
      setupMethods: [expect.objectContaining({ methodId: "claude-subscription" })],
    });

    const offAccounts = await listAccounts(cc.host.store, ownerId);
    expect.soft(offAccounts.find((a) => a.aiAccountId === cloudClaude.id)).toMatchObject({
      status: "authentication-required",
      detail: planSignInOff,
    });

    const deadSignIn = await callAgentActive("opensteer_command", {
      command: {
        type: "harness.authentication.begin",
        environmentId,
        harnessInstanceId: cloudClaude.id,
      },
    });
    expect.soft(deadSignIn.isError).toBe(true);
    expect.soft(deadSignIn.structuredContent).toMatchObject({
      error: { code: "conflict", message: expect.stringContaining("current sign-in method") },
    });
    const allowedKeySignIn = await callAgentActive("opensteer_command", {
      command: {
        type: "harness.authentication.begin",
        environmentId,
        harnessInstanceId: cloudPiCodex.id,
      },
    });
    expect.soft(allowedKeySignIn.isError).not.toBe(true);
    const allowedMacSignIn = await callAgentActive("opensteer_command", {
      command: {
        type: "harness.authentication.begin",
        environmentId: joinedMacEnv,
        harnessInstanceId: macClaude.id,
      },
    });
    expect.soft(allowedMacSignIn.isError).not.toBe(true);

    // Direct RPC harness.authentication.begin on Cloud Claude MUST preserve planSignInOff sentence!
    const directPlanBegin = await injectRpcRequest(
      cc.host.app,
      "commands.dispatch",
      {
        type: "harness.authentication.begin",
        environmentId,
        harnessInstanceId: cloudClaude.id,
        methodId: "claude-subscription",
        idempotencyKey: randomUUID(),
      },
      ownerHeaders,
    );
    expect.soft(directPlanBegin.statusCode).toBe(409);
    expect.soft(directPlanBegin.json()).toMatchObject({
      error: { code: "conflict", message: planSignInOff },
    });

    // Phase B: Included AI ends ("ended", then "key-only") while stale ready catalog sits in Postgres!
    for (const [lease, expectedWords] of [
      ["ended", "Included AI has ended"],
      ["key-only", "Included AI is unavailable"],
    ] as const) {
      leaseState.includedAi = lease;
      await cc.restart();
      await Promise.all([
        seedCatalog(cc.host.store, environmentId, included.id, includedReadyCatalog(included.id)),
        seedCatalog(cc.host.store, environmentId, ownPi.id, ownPiReadyCatalog(ownPi.id)),
      ]);

      await expect
        .soft(newTaskSelection(cc.host.store, ownerId, environmentId))
        .rejects.toMatchObject({
          code: "conflict",
          retryable: false,
        });

      const defaultStart = await injectRpcRequest(
        cc.host.app,
        "commands.dispatch",
        {
          type: "thread.start",
          environmentId,
          content: [{ type: "text", text: "After ended" }],
          idempotencyKey: randomUUID(),
        },
        ownerHeaders,
      );
      expect.soft(defaultStart.statusCode, `${lease} default thread.start`).toBe(409);

      const explicitStart = await injectRpcRequest(
        cc.host.app,
        "commands.dispatch",
        {
          type: "thread.start",
          environmentId,
          execution: {
            accessMode: "full-access",
            harnessInstanceId: included.id,
            modelSelection: includedSelection,
          },
          content: [{ type: "text", text: "After ended" }],
          idempotencyKey: randomUUID(),
        },
        ownerHeaders,
      );
      expect.soft(explicitStart.statusCode, `${lease} explicit thread.start`).toBe(409);
      expect.soft(explicitStart.json()).toMatchObject({
        error: { message: expect.stringContaining(expectedWords) },
      });

      const threadCreate = await injectRpcRequest(
        cc.host.app,
        "commands.dispatch",
        {
          type: "thread.create",
          environmentId,
          harnessInstanceId: included.id,
          modelSelection: includedSelection,
          title: "Dead included",
          idempotencyKey: randomUUID(),
        },
        ownerHeaders,
      );
      expect.soft(threadCreate.statusCode, `${lease} thread.create`).toBe(409);

      const ownThread = await cc.host.store.createThread({
        createdBy: ownerId,
        environmentId,
        harnessInstanceId: ownPi.id,
        modelSelection: ownPiSelection,
        title: "Own thread",
        idempotencyKey: randomUUID(),
      });
      const updateExec = await injectRpcRequest(
        cc.host.app,
        "commands.dispatch",
        {
          type: "thread.execution.update",
          threadId: ownThread.thread.id,
          harnessInstanceId: included.id,
          modelSelection: includedSelection,
          idempotencyKey: randomUUID(),
        },
        ownerHeaders,
      );
      expect.soft(updateExec.statusCode, `${lease} thread.execution.update`).toBe(409);
      const send = await injectRpcRequest(
        cc.host.app,
        "commands.dispatch",
        {
          type: "thread.sendMessage",
          threadId: ownThread.thread.id,
          content: [{ type: "text", text: "Go on" }],
          execution: { harnessInstanceId: included.id, modelSelection: includedSelection },
          idempotencyKey: randomUUID(),
        },
        ownerHeaders,
      );
      expect.soft(send.statusCode, `${lease} thread.sendMessage`).toBe(409);

      const callAgentEnded = await connectEverythingAgent(
        close,
        cc.host.store,
        ownerId,
        cc.agentsAt,
      );
      expect
        .soft(
          (await callAgentEnded("opensteer_task_create", { message: "Dead task" }))
            .structuredContent,
        )
        .toMatchObject({ error: { code: "conflict" } });

      const endedAccounts = await listAccounts(cc.host.store, ownerId);
      expect.soft(endedAccounts.find((a) => a.aiAccountId === included.id)).toMatchObject({
        status: "unavailable",
        models: [],
        detail: expect.stringContaining(expectedWords),
      });

      const enginesEnded = await callAgentEnded("opensteer_state", { area: "engines" });
      const endedHarnesses = (
        enginesEnded.structuredContent as { view: { harnesses: Array<Record<string, unknown>> } }
      ).view.harnesses;
      expect.soft(endedHarnesses.find((h) => h.id === included.id)).toMatchObject({
        status: "unavailable",
        connections: [],
        setupMethods: [],
      });
      const endedModelPage = await callAgentEnded("opensteer_state", {
        area: "engines",
        modelPage: { harnessInstanceId: included.id },
      });
      expect.soft(endedModelPage.structuredContent).toMatchObject({
        view: { harnessInstanceId: included.id, models: [] },
      });

      const signInEnded = await callAgentEnded("opensteer_command", {
        command: {
          type: "harness.authentication.begin",
          environmentId,
          harnessInstanceId: included.id,
        },
      });
      expect.soft(signInEnded.isError).toBe(true);
      expect.soft(signInEnded.structuredContent).toMatchObject({
        error: { code: "conflict", message: expect.stringContaining("current sign-in method") },
      });

      const previewEnded = await injectRpcRequest(
        cc.host.app,
        "automaticModels.get",
        {},
        ownerHeaders,
      );
      expect.soft(previewEnded.statusCode).toBe(200);
      expect
        .soft(
          previewEnded.json<{ data: { naming: { harnessInstanceId: string } | null } }>().data
            .naming?.harnessInstanceId,
        )
        .not.toBe(included.id);
    }
  }, 180_000);
});
