import {
  createPersonalStreamCache,
  personalCacheFormat,
  type HostClient,
  type SavedDeviceTabs,
} from "@opensteer/client/host";
import { MockPersonalHost } from "@opensteer/client/mock";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import {
  createId,
  opensteerMobileAccountOAuthCallback,
  opensteerMobileHostOAuthCallback,
  opensteerMobileOAuthClientId,
} from "@opensteer/core";
import { onTestFinished, vi } from "vitest";
import { MobileClient } from "../src/client/mobile-client.js";
import { createNetworkHostPort, type MobileHostPort } from "../src/client/host-port.js";
import {
  fileCheckpointStorage,
  type CurrentCheckpointSession,
} from "../src/client/personal-checkpoint-files.js";
import { createSecureRecordStore } from "../src/platform/secure-record-store.js";
import { MemorySecureStore } from "../src/platform/memory-secure-store.js";
import { asInput, testDeploymentConnection } from "./deployment-fixtures.js";

export async function offlineAttachment(
  saved = true,
  routed = true,
  read?: Promise<void>,
  difference?: "viewer" | "session",
  account?: NonNullable<ReturnType<MobileClient["oauth"]["accountIdentity"]>>,
  files = new MemoryPrivateFilesystem(),
  tabs?: SavedDeviceTabs,
) {
  const home = new MockPersonalHost();
  const original = home.client.scopedShell();
  const user =
    difference === "viewer"
      ? { ...original.session!.user, id: createId("user") }
      : original.session!.user;
  const state = difference
    ? {
        ...original,
        viewerId: user.id,
        session: {
          ...original.session!,
          user,
          sessionId:
            difference === "session" ? createId("authSession") : original.session!.sessionId,
        },
      }
    : original;
  // Force a fresh snapshot for a viewer change even if the session ID is unchanged.
  const afterSequence = String(home.client.getSnapshot().revision);
  if (difference === "viewer") home.publish(String(BigInt(afterSequence) + 1n));
  const { deploymentId, viewerId, epoch } = state;
  const threadId = state.tasks.find(({ id }) => home.client.scopedDetail(id)?.items.length)!.id;
  const identity = { deploymentId, viewerId, epoch };
  let session: CurrentCheckpointSession = async () => ({ kind: "held", label: "saved-login" });
  const cache = createPersonalStreamCache(
    fileCheckpointStorage(files, "/checkpoints", (id) => session(id)),
  );
  if (saved) {
    const detail = home.client.scopedDetail(threadId)!;
    const shell = { ...identity, scopeKey: "shell" } as const;
    const thread = { ...identity, scopeKey: `thread:${threadId}` } as const;
    await cache.commit(
      {
        kind: "shell",
        scope: { ...shell, format: personalCacheFormat },
        cursor: { ...shell, afterSequence },
        state: {
          ...state,
          session: {
            ...state.session!,
            user: { ...user, image: "https://route.example.com/avatar" },
          },
        },
      },
      () => true,
      0,
    );
    await cache.commit(
      {
        kind: "detail",
        scope: { ...thread, format: personalCacheFormat },
        cursor: { ...thread, afterSequence },
        state: detail,
      },
      () => true,
      0,
    );
    if (tabs)
      await cache.commit(
        {
          kind: "tabs",
          scope: { ...identity, scopeKey: "tabs", format: personalCacheFormat },
          state: tabs,
        },
        () => true,
        0,
      );
  }
  const latest = cache.latestShell.bind(cache);
  const reads = vi.spyOn(cache, "latestShell").mockImplementation(async (id) => {
    await read;
    return latest(id);
  });
  const fetch = vi.fn(home.fetch);
  const openWebSocket = vi.fn((_url: string, _headers: Readonly<Record<string, string>>) =>
    home.connect(),
  );
  const factory = createNetworkHostPort({
    fetch,
    openWebSocket,
    streamCache: () => cache,
    localRunnerId: () => null,
    now: () => new Date(),
    origin: { app: "ios", device: "phone" },
    lifecycle: {
      getSnapshot: () => ({ network: "online", visibility: "foreground" }),
      onNetworkChange: () => () => {},
      onBackground: () => () => {},
      onForeground: () => () => {},
    },
  });
  const viewLoginId = vi.fn(async () => "saved-login");
  const authorization = vi.fn(async () => "Bearer local-login");
  const verifyEpoch = vi.fn<MobileHostPort["verifyEpoch"]>().mockResolvedValue("unreachable");
  const attached: HostClient[] = [];
  const records = createSecureRecordStore({
    keyPrefix: "test",
    secureStore: new MemorySecureStore(),
  });
  const clearPhoneBrowser = vi.fn();
  const forgetMessageFiles = vi.fn();
  const client = new MobileClient({
    clearPhoneBrowser,
    forgetMessageFiles,
    accountOrigin: null,
    catalogFilePath: "/private/deployments.json",
    quietSeenFilePath: "/private/quiet-seen.json",
    draftsFilePath: "/private/drafts.json",
    usageNoticesFilePath: "/private/usage-notices.json",
    fetch,
    oauthIdentity: {
      accountCallback: opensteerMobileAccountOAuthCallback,
      application: "mobile",
      clientId: opensteerMobileOAuthClientId,
      hostCallback: opensteerMobileHostOAuthCallback,
    },
    openAuthorization: async () => {},
    openIntegrationAuthorization: async () => {
      throw new Error("Unexpected authorization");
    },
    privateFiles: files,
    randomBytes: (size) => new Uint8Array(size).fill(7),
    records,
    selectionFilePath: "/private/selection.json",
    signedOutFilePath: "/private/signed-out.json",
    hostPort: (options) => {
      const network = factory(options);
      return {
        ...network,
        verifyEpoch,
        credentials: {
          held: async () => true,
          authorization,
          viewLoginId,
        },
        attach: (input) => {
          const host = network.attach(input);
          attached.push(host);
          return host;
        },
      };
    },
  });
  session = client.guardCheckpointSession(session);
  onTestFinished(() => {
    client.dispose();
    home.dispose();
  });
  if (account) {
    vi.spyOn(client.oauth, "accountIdentity").mockReturnValue(account);
    vi.spyOn(client.oauth, "accountViewLoginId").mockReturnValue("account-login");
  }
  const computer = (reachable: boolean) =>
    asInput(
      testDeploymentConnection({
        deploymentId,
        kind: "personal",
        reachable,
        ...(account ? { source: { kind: "account", ...account } as const } : {}),
        route: { kind: "connect" },
      }),
    );
  await client.catalog.upsertAndSelect(computer(routed));
  await client.initialize();
  await client.select(deploymentId);
  const selection = () => client.getSnapshot().selection;
  return {
    home,
    client,
    records,
    files,
    attached,
    viewLoginId,
    authorization,
    fetch,
    openWebSocket,
    verifyEpoch,
    clearPhoneBrowser,
    forgetMessageFiles,
    selection,
    computer,
    threadId,
    deploymentId,
    cache,
    reads,
  };
}
