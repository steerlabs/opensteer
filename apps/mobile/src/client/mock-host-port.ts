import type { DeploymentConnection } from "@opensteer/client/connections";
import type { HostClient } from "@opensteer/client/host";
import type { MediaSubscribeTarget } from "@opensteer/media";
import {
  mockConnectedAgents,
  type MockConnectedAgentScene,
  MockDesktopUpdates,
  MockHostClient,
  type MockPluginScenario,
  type MockSubagentScene,
} from "@opensteer/client/mock";
import { registerMobileMockMedia } from "../browser/media-host-registry.js";
import type { MobileHostPort, MobileHostPortFactory } from "./host-port.js";
import { mockSignedOutDeploymentId } from "./mock-mode.js";

/** The mock Home draws pages and windows through the same surface as a real Home. */
function withMockMedia<Client extends object>(client: Client, host: MockHostClient): Client {
  const byPicture = new WeakMap<
    NonNullable<ReturnType<MockHostClient["mockMediaPicture"]>>,
    NonNullable<ReturnType<MockHostClient["mockMediaPicture"]>>
  >();
  registerMobileMockMedia(client, {
    read: (target) => {
      if (target.kind === "browser") return host.mockMediaPicture(target);
      const tabId = mockWindowTab(host, target.source);
      if (tabId === null) return null;
      const picture = host.mockMediaPicture({ kind: "display", source: { kind: "tab", tabId } });
      // The mock Mac's control socket uses one capture generation.
      if (!picture || target.source.kind === "tab") return picture;
      let controlPicture = byPicture.get(picture);
      if (!controlPicture) {
        controlPicture = { ...picture, geometry: { ...picture.geometry, geometryRevision: 1 } };
        byPicture.set(picture, controlPicture);
      }
      return controlPicture;
    },
    subscribe: (target, listener) =>
      target.kind === "browser" || target.source.kind === "tab"
        ? host.subscribeMockMedia(target, listener)
        : host.subscribe(listener),
  });
  return client;
}

function mockWindowTab(
  host: MockHostClient,
  source: Extract<MediaSubscribeTarget, { kind: "display" }>["source"],
): string | null {
  const { machines, tabs } = host.getSnapshot();
  if (source.kind === "tab") return tabs.get(source.tabId)?.kind === "window" ? source.tabId : null;
  if (source.kind === "owner-view") {
    for (const tab of tabs.rows.values()) {
      if (tab.kind !== "window") continue;
      const viewer = host.tabViewer(tab.tabId);
      if (
        viewer?.kind === "window" &&
        viewer.view.viewId === source.viewId &&
        viewer.view.generation === source.generation
      )
        return tab.tabId;
    }
    return null;
  }
  if (!source.appKey) return null;
  for (const machine of machines) {
    const session = machine.computerUse?.sessions.find(
      ({ sessionId }) => sessionId === source.sessionId,
    );
    if (!session) continue;
    const place = host.runPlace(session.runId);
    const tab = place && tabs.get(place.data.tabId);
    if (
      tab?.kind === "window" &&
      tab.computer.computerId === machine.id &&
      tab.bundleId?.toLowerCase() === source.appKey
    )
      return tab.tabId;
  }
  return null;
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
    /** One subagent scene of the design, so each of its states can be looked at. */
    readonly subagents?: MockSubagentScene | null;
    /** The plugin side's state, as the web's `?mock-plugins=` picks it. */
    readonly plugins?: MockPluginScenario | null;
    /** Connected agents in each state and a waiting consent, as the web's `?mock-agents`. */
    readonly agents?: MockConnectedAgentScene | null;
    /** Each command a kept Host accepted, as a real Host would push its effects. */
    readonly onCommand?: (command: Parameters<HostClient["dispatch"]>[0]) => void;
  } = {},
): MobileHostPortFactory {
  const loginIds = new Map<string, string>();
  const signedIn = (connection: DeploymentConnection): boolean =>
    connection.authority.document.deploymentId !== mockSignedOutDeploymentId;
  const attach: MobileHostPort["attach"] = ({ connection, connectionController, clientScope }) => {
    const hostOptions = {
      ...(connectionController ? { connectionController } : {}),
      ...(clientScope ? { clientScope } : {}),
      ...(options.subagents ? { subagents: options.subagents } : {}),
      ...(options.plugins ? { plugins: options.plugins } : {}),
      ...(options.agents ? mockConnectedAgents(options.agents) : {}),
    };
    const hosts = options.hosts;
    if (hosts === undefined) {
      const created = new MockHostClient(hostOptions);
      return withMockMedia(created, created);
    }
    const deploymentId = connection.authority.document.deploymentId;
    let host = hosts.get(deploymentId);
    if (host === undefined) {
      const created = new MockHostClient({
        devices: "seeded",
        ...hostOptions,
      });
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
    // A kept Host outlives the attachment: releasing it must not stop it.
    return withMockMedia(
      new Proxy(kept, {
        get(target, property) {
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
      options.hosts?.get(deploymentId)?.desktopUpdates ?? new MockDesktopUpdates(),
    verifyEpoch: async () => ({ status: "compatible", capabilities: [] }),
  });
}
