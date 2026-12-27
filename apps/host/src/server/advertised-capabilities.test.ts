import { DeploymentCatalogSchema, emptyDeploymentCatalog } from "@opensteer/client/connections";
import { testDiscoveryEnvelope } from "@opensteer/client/test-support";
import { createId } from "@opensteer/core";
import { HostDescriptorSchema, knownHostCapabilities } from "@opensteer/deployment-authority";
import { DeploymentAccessDeploymentSchema } from "@opensteer/protocol/desktop";
import { expect, it } from "vitest";
import { advertisedCapabilities } from "../server.js";

it("fits a fully enabled Personal Host in the shipped deployment parsers", () => {
  const origin = "http://127.0.0.1:4310";
  const id = createId("deployment");
  const now = new Date().toISOString();
  const authority = testDiscoveryEnvelope({
    canonicalOrigin: origin,
    deploymentId: id,
    hostInstanceId: createId("hostInstance"),
    hostKey: { algorithm: "Ed25519" },
    deploymentShape: { kind: "personal" },
  });
  // Loopback Personal supports passkeys and Account notification previews
  // together. The runtime supplies assets, device drivers and session exchange.
  const capabilities = advertisedCapabilities({
    assets: {} as never,
    authenticator: { identity: { nativeOpenIdConfiguration: () => ({}) } } as never,
    deviceDrivers: {} as never,
    notificationPreviews: {} as never,
    passkeys: true,
    personalRemoteAccess: { service: { accountSessionExchangeEnabled: () => true } as never },
  });
  // 0.1.910 through 0.1.915 accept 64 names at discovery, then save only
  // names they know in a 32-entry catalog. 0.1.915 knows the superset.
  const knownBy915 = new Set([
    "devices-v1",
    "device-drivers-v1",
    "multi-mac-screen-drivers-v1",
    "automatic-models-v1",
    "plugin-account-access-v1",
    "model-access-v1",
    "notification-preview-v1",
    "tab-reopen-v1",
    "iphone-apps-v1",
    "ownerViewWindows",
    "browser-target-control-v1",
    "browser-backend-v1",
    "browser-passkeys-v1",
    "browser-control-retarget-v1",
    "browser-search-suggestions-v1",
    "native-oauth",
    "integration-app-finish-v1",
    "programmable-apps-v1",
    "integration-app-return-port-v1",
    "personal-session-header",
    "thread-titles-v1",
    "message-origin-v1",
    "task-marks-v1",
    "task-family-v1",
    "snapshot-messages-omit-v1",
    "history-turns-v1",
    "transcript-deferred-work-v1",
    "node-detail-v1",
    "tool-output-detail-v1",
    "place-events-v1",
    "person-show-v1",
    "workspace-v1",
    "quiet-tasks-v1",
    "harness-update-v1",
    "agent-images-v1",
    "browser-profile-manage-v1",
    "voice-run-v1",
  ]);
  expect(capabilities.length).toBeLessThanOrEqual(64);
  expect(capabilities.filter((name) => knownBy915.has(name)).length).toBeLessThanOrEqual(32);
  expect(knownHostCapabilities([...capabilities, "task-attachments"])).toEqual(capabilities);
  const catalog = {
    ...emptyDeploymentCatalog(),
    revision: 1,
    updatedAt: now,
    selectedDeploymentId: id,
    deployments: [
      {
        authority,
        bootstrapMethods: ["pairing-code", "connect-grant"],
        capabilities,
        createdAt: now,
        endpoints: [{ kind: "canonical", origin, verifiedAt: now }],
        kind: "personal",
        lastUsedAt: null,
        name: "Mac mini",
        reachability: "canonical",
        source: { kind: "manual" },
        updatedAt: now,
      },
    ],
  } as const;
  DeploymentCatalogSchema.parse(catalog);

  const full = [...capabilities, ...Array<string>(64 - capabilities.length).fill("unknown")];
  expect(
    HostDescriptorSchema.parse({
      kind: "personal",
      apiVersion: 1,
      authority,
      bootstrapMethods: [],
      capabilities: full,
    }).capabilities,
  ).toEqual(full);
  expect(knownHostCapabilities(full)).toEqual(capabilities);
  // This tree's catalog keeps 64 and drops names it does not know; past 64 it refuses.
  expect(
    DeploymentCatalogSchema.parse({
      ...catalog,
      deployments: [{ ...catalog.deployments[0], capabilities: full }],
    }).deployments[0]?.capabilities,
  ).toEqual(capabilities);
  expect(
    DeploymentCatalogSchema.safeParse({
      ...catalog,
      deployments: [
        {
          ...catalog.deployments[0],
          capabilities: [...full, "unknown"],
        },
      ],
    }).success,
  ).toBe(false);

  DeploymentAccessDeploymentSchema.parse({
    id,
    access: "owner",
    activeOrigin: origin,
    canonicalOrigin: origin,
    kind: "personal",
    lastUsedAt: null,
    name: "Mac mini",
    onThisComputer: true,
    routes: [{ kind: "canonical", origin, selected: true }],
    availableActions: ["select"],
    capabilities,
    failure: null,
    source: "this-device",
    status: "connected",
    statusInfo: { reason: null, status: "ready" },
  });
});

// Written out, not read from `everyHomeHas`: a name dropped there is dropped by the Home too. One
// goes only once no released app that asks for it can still open a Home of this version.
const releasedAppsAsk = [
  "ai-setup-v1",
  "automatic-engine-updates-v1",
  "automatic-models-v1",
  "browser-backend-v1",
  "browser-control-retarget-v1",
  "browser-profile-manage-v1",
  "browser-search-suggestions-v1",
  "browser-target-control-v1",
  "harness-update-v1",
  "integration-app-finish-v1",
  "integration-app-return-port-v1",
  "message-execution-v1",
  "message-origin-v1",
  "model-access-v1",
  "ownerViewWindows",
  "page-by-tab-v1",
  "quiet-tasks-v1",
  "restore-resume-v1",
  "tab-close-generation-v1",
  "tab-pins-v1",
  "tab-reopen-v1",
  "task-arrangement-v1",
  "task-family-v1",
  "task-group-order-v1",
  "task-group-pins-v1",
  "task-groups-v1",
  "task-marks-v1",
  "thread-titles-v1",
  "transcript-deferred-work-v1",
  "usage-limit-recovery-v1",
  "voice-run-v1",
  "work-follows-main-computer-v1",
  "workspace-v1",
];

it("advertises what released apps ask for, whatever its setup", () => {
  const bare = advertisedCapabilities({
    authenticator: { identity: { nativeOpenIdConfiguration: () => null } } as never,
  });
  expect(bare).toEqual(expect.arrayContaining(releasedAppsAsk));
});

it("offers a look at a task's own page only where a page gets an address of its own", () => {
  const offered = (appRealOrigins?: boolean) =>
    advertisedCapabilities({
      authenticator: { identity: { nativeOpenIdConfiguration: () => null } } as never,
      plugins: { pages: { previews: {} } } as never,
      ...(appRealOrigins === undefined ? {} : { appRealOrigins }),
    }).includes("task-preview-v1");
  expect(offered(true)).toBe(true);
  expect(offered(false)).toBe(false);
  expect(offered()).toBe(false);
});
