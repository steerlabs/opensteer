import type { CloudComputerAccount, DeploymentConnection } from "@opensteer/client/connections";
import type { HostClient } from "@opensteer/client/host";
import {
  MockCloudComputerAccount,
  mockConnectedAgents,
  type MockConnectedAgentScene,
  MockDesktopUpdates,
  MockHostClient,
  mockIphoneRunnerId,
  type MockPluginScenario,
  type MockSubagentScene,
} from "@opensteer/client/mock";
import { registerMobileMockMedia } from "../browser/media-host-registry.js";
import type { MobileConfiguration } from "../config.js";
import type { DeliverLeave } from "../iphone-apps/controller.js";
import { createFakeIphoneApps } from "../iphone-apps/fake-bridge.js";
import {
  createMockNotificationPort,
  type MobileNotificationPort,
} from "../notifications/notification-port.js";
import type { PushPermissions } from "../notifications/push-registration.js";
import type { IphoneAppsBridge } from "../platform/iphone-apps-types.js";
import type { MobileHostPort, MobileHostPortFactory } from "./host-port.js";
import type { MobileClient, MobileClientOptions } from "./mobile-client.js";
import {
  mockDeploymentConnections,
  mockDeploymentId,
  mockIntegrationAuthorizationBrowser,
  mockSignedOutDeploymentId,
} from "./mock-mode.js";

/** The mock Home draws pages and windows through the same surface as a real Home. */
function withMockMedia<Client extends object>(client: Client, host: MockHostClient): Client {
  registerMobileMockMedia(client, {
    read: (target) => host.mockMediaPicture(target),
    subscribe: (target, listener) => host.subscribeMockMedia(target, listener),
  });
  return client;
}

/**
 * Development entry: the Host is in memory, so there is nothing to present, to
 * dial, or to negotiate a version with. Everything a real Host is asked, this
 * answers locally.
 */
export function createMockHostPort(
  options: {
    /**
     * One in-memory Host per Deployment, kept across attachments, so what a
     * session did there — such as adding this iPhone — is still there after
     * switching away and back. Absent, every attachment starts afresh.
     */
    readonly hosts?: Map<string, MockHostClient>;
    /** The seeded in-memory snapshot stands in for a saved shell on this phone. */
    readonly offline?: "offline-saved" | "offline-empty";
    /** One subagent scene of the design, so each of its states can be looked at. */
    readonly subagents?: MockSubagentScene | null;
    /** The plugin side's state, as the web's `?mock-plugins=` picks it. */
    readonly plugins?: MockPluginScenario | null;
    /** Connected agents in each state and a waiting consent, as the web's `?mock-agents`. */
    readonly agents?: MockConnectedAgentScene | null;
    /** The phone interface each Home holds: the sample one, or the standard interface. */
    readonly phoneLayout?: "elsewhere" | null;
    /** The Homes signed in to since the app started, beside the one it starts signed in to. */
    readonly signedInTo?: ReadonlySet<string>;
    /** Each command a kept Host accepted, as a real Host would push its effects. */
    readonly onCommand?: (command: Parameters<HostClient["dispatch"]>[0]) => void;
  } = {},
): MobileHostPortFactory {
  const loginIds = new Map<string, string>();
  const hosts = options.hosts ?? (options.offline ? new Map<string, MockHostClient>() : undefined);
  const signedIn = (connection: DeploymentConnection): boolean => {
    const { deploymentId } = connection.authority.document;
    return (
      deploymentId !== mockSignedOutDeploymentId || options.signedInTo?.has(deploymentId) === true
    );
  };
  const attach: MobileHostPort["attach"] = ({ connection, connectionController, clientScope }) => {
    const hostOptions = {
      ...(connectionController ? { connectionController } : {}),
      ...(clientScope ? { clientScope } : {}),
      ...(options.subagents ? { subagents: options.subagents } : {}),
      ...(options.plugins ? { plugins: options.plugins } : {}),
      ...(options.agents ? mockConnectedAgents(options.agents) : {}),
      ...(options.phoneLayout ? { phoneLayout: options.phoneLayout } : {}),
    };
    if (hosts === undefined) {
      const created = new MockHostClient(hostOptions);
      return withMockMedia(created, created);
    }
    const deploymentId = connection.authority.document.deploymentId;
    let host = hosts.get(deploymentId);
    if (host === undefined) {
      const created = new MockHostClient(hostOptions);
      const dispatch = created.dispatch.bind(created);
      created.dispatch = async (command) => {
        const result = await dispatch(command);
        options.onCommand?.(command);
        return result;
      };
      hosts.set(deploymentId, created);
      host = created;
    } else if (connectionController) host.adoptConnection(connectionController, clientScope);
    const kept = host;
    if (options.offline) kept.goOffline();
    const empty =
      options.offline === "offline-empty"
        ? { ...kept.getSnapshot(), session: "checking" as const, user: null, sessionId: null }
        : null;
    // A kept Host outlives the attachment: releasing it must not stop it.
    return withMockMedia(
      new Proxy(kept, {
        get(target, property) {
          if (empty && property === "getSnapshot") return () => empty;
          if (property === "dispose") return () => undefined;
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
      kept,
    );
  };
  return () => ({
    credentials: {
      // One seeded row is deliberately without a credential, so the row that
      // needs one — and the action that leads out of it — is on screen in mock
      // mode rather than only reachable with a real Host.
      viewLoginId: async (connection) => {
        if (!signedIn(connection)) return undefined;
        const id = connection.authority.document.deploymentId;
        let loginId = loginIds.get(id);
        if (!loginId) {
          loginId = globalThis.crypto.randomUUID();
          loginIds.set(id, loginId);
        }
        return loginId;
      },
      authorization: async (connection) => (signedIn(connection) ? "Bearer mock" : null),
      held: async (connection) => signedIn(connection),
    },
    attach,
    desktopUpdates: ({ deploymentId }) =>
      hosts?.get(deploymentId)?.desktopUpdates ?? new MockDesktopUpdates(),
    verifyEpoch: async () =>
      options.offline ? "unreachable" : { status: "compatible", capabilities: [] },
  });
}

export interface MockMobileRuntime {
  readonly bridge: IphoneAppsBridge;
  readonly cloudComputers: CloudComputerAccount;
  readonly deliverLeave: DeliverLeave;
  readonly hostPort: MobileHostPortFactory;
  readonly notificationPort: MobileNotificationPort;
  readonly openIntegrationAuthorization: (url: string, signal?: AbortSignal) => Promise<string>;
  readonly seed?: MobileClientOptions["seed"];
  /** Stands in for the browser sign-ins, which have no one to answer them here. */
  readonly begin: (client: MobileClient) => void;
}

/**
 * Everything the mobile app's mock mode swaps in, built behind this single
 * module so Metro replaces the entire simulation with a stub in builds made
 * without `EXPO_PUBLIC_OPENSTEER_MOCK=1`.
 */
export function createMockMobileRuntime(options: {
  readonly configuration: MobileConfiguration;
  readonly permissions: PushPermissions;
  readonly platform: "android" | "ios";
}): MockMobileRuntime {
  const { configuration } = options;
  const mockHosts = new Map<string, MockHostClient>();
  const signedInTo = new Set<string>();
  const android = options.platform === "android";
  const scene = configuration.mockPhone;
  // The mock world's own iPhone is this phone only where it starts as a device. One still to be
  // added is a new phone, with an ID of its own.
  const member = !android && (scene === null || scene === "removed");
  const fakeIphone = createFakeIphoneApps({
    browser: configuration.mockPhone !== "no-browser",
    erasesOnRestart: android,
    host: (deploymentId) => mockHosts.get(deploymentId) ?? null,
    ...(android
      ? { deviceName: "Pixel 9", offers: [], platform: "android" as const }
      : member || scene === "elsewhere"
        ? { runnerId: mockIphoneRunnerId }
        : {}),
    scenario:
      configuration.mockPhone === "away" || configuration.mockPhone === "needs-update"
        ? configuration.mockPhone
        : null,
  });
  const offline = scene === "offline-saved" || scene === "offline-empty";
  if (member) {
    fakeIphone.device.enrolledTo({ deploymentId: mockDeploymentId, name: "Alex's iPhone" });
  }
  if (!android && scene === "elsewhere") {
    fakeIphone.device.enrolledTo({
      deploymentId: mockSignedOutDeploymentId,
      name: "Alex's iPhone",
    });
  }
  if (scene === "removed") {
    setTimeout(() => {
      fakeIphone.device.removedByHost();
      void mockHosts.get(mockDeploymentId)?.mockPhoneLeave(mockIphoneRunnerId);
    }, 4_000);
  }
  return {
    begin: (client) => {
      client.signIn = async (deploymentId) => {
        signedInTo.add(deploymentId);
        await client.openDeployment(deploymentId);
      };
      if (scene !== "first-run") return;
      // Welcome stands for a moment, then the account brings its one Opensteer.
      setTimeout(() => {
        const [home] = mockDeploymentConnections();
        void client.catalog
          .upsertAndSelect(home!)
          .then(() => client.openDeployment(mockDeploymentId));
      }, 4_000);
    },
    bridge: fakeIphone.bridge,
    cloudComputers: new MockCloudComputerAccount(configuration.mockCloud ?? "none"),
    deliverLeave: async (leave) => {
      const host = mockHosts.get(leave.deploymentId);
      if (host === undefined) return "unreachable";
      // As the Home's signed leave: a phone whose screen control stays keeps its row.
      await host.mockPhoneLeave(leave.runnerId);
      return "removed";
    },
    hostPort: createMockHostPort({
      hosts: mockHosts,
      signedInTo,
      ...(offline ? { offline: scene } : {}),
      subagents: configuration.mockSubagents,
      plugins: configuration.mockPlugins,
      agents: configuration.mockAgents,
      phoneLayout: configuration.mockPhoneLayout,
    }),
    notificationPort: createMockNotificationPort({ permissions: options.permissions }),
    openIntegrationAuthorization: mockIntegrationAuthorizationBrowser(),
    ...(scene !== "first-run"
      ? { seed: offline ? mockDeploymentConnections().slice(0, 1) : mockDeploymentConnections() }
      : {}),
  };
}
