import type { HostApiClient, McpServer } from "@opensteer/protocol";
import type { EnvironmentSummary, HarnessSummary, HostClient } from "./client.js";
import { homeFailureText } from "./failure-text.js";
import { mutationIdempotencyKey, unwrapRpcResult } from "./host-session-client.js";

/** The person's own MCP servers one account's engine loads on its computer. */
export interface McpServersView {
  /** Null until the engine was first asked. */
  readonly servers: readonly McpServer[] | null;
  readonly reading: boolean;
  /** Why the last reading failed; what an earlier one found stays listed. */
  readonly error: string | null;
  /** The servers whose switch is being saved. */
  readonly saving: ReadonlySet<string>;
}

export interface McpServers {
  getSnapshot(): McpServersView;
  subscribe(listener: () => void): () => void;
  /** Asks the engine now, which starts its servers. Asking again meanwhile waits for that answer. */
  read(): Promise<void>;
  /** Asks only when nobody has, or not for a while: for when the list comes into view. */
  look(): void;
  /** Rejects with what to tell the person, the switch being back where it was. */
  setEnabled(name: string, enabled: boolean): Promise<void>;
  signedIn(name: string): void;
}

type McpServersClient = Pick<HostClient, "dispatch"> & {
  readonly rpc: Pick<HostApiClient, "harness.mcpServers.list">;
};

const freshMs = 30_000;
/** An answer that took this long may lack servers that needed longer. */
const slowMs = 10_000;

/** What needs a hand comes first and what was never signed in to last; a switch moves nothing. */
const rank = { failed: 0, off: 1, on: 1, "sign-in": 2 } as const satisfies Record<
  McpServer["status"],
  number
>;
const byNeed = (a: McpServer, b: McpServer) =>
  rank[a.status] - rank[b.status] || a.title.localeCompare(b.title, "en");

/** One line for the list while it is closed. A server nobody signed in to is no trouble. */
export function mcpServersSummary(servers: readonly McpServer[] | null): string | null {
  if (!servers?.length) return null;
  const count = (status: McpServer["status"]) =>
    servers.filter((server) => server.status === status).length;
  const failed = count("failed");
  return [`${count("on") || "None"} on`, ...(failed ? [`${failed} failed`] : [])].join(" · ");
}

/**
 * Whether an account loads MCP servers its engine reports, on a computer that is there. In one the
 * company gave nothing is the person's, and one it rules out runs nothing.
 */
export function offersMcpServers(
  environment: Pick<EnvironmentSummary, "connected" | "harnessDrivers">,
  account: Pick<HarnessSummary, "company" | "driverKind" | "enabled" | "refused" | "stateKind">,
): boolean {
  if (!environment.connected || !account.enabled || account.company || account.refused)
    return false;
  const driver = environment.harnessDrivers.find(
    ({ driverKind }) => driverKind === account.driverKind,
  );
  return (
    driver !== undefined &&
    driver.readiness !== "unavailable" &&
    driver.mcpServers?.includes(account.stateKind) === true
  );
}

/** The mark a server wears, when it is one of a service people know. */
export const mcpServerIcon = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/gu, "-");

/** What stands beside a server's name: why it isn't running, or where the engine got it. */
export function mcpServerNote({ detail, origin, status }: McpServer): string | null {
  if (status === "failed") return detail ? `Couldn’t start: ${detail}` : "Couldn’t start";
  return origin ?? null;
}

/** The words under the list. `refused`: why the company lets nobody turn on another here. */
export function mcpServersNote(
  engineName: string,
  servers: readonly McpServer[],
  refused: string | null,
): string {
  if (servers.length === 0)
    return `None yet. Servers you add to ${engineName} on this computer show here.`;
  return `From your ${engineName} setup on this computer. ${refused ? `No more can be turned on here. ${refused}` : "A change applies from each task’s next message."}`;
}

function createMcpServers(
  client: McpServersClient,
  account: { readonly environmentId: string; readonly harnessInstanceId: string },
  now: () => number,
): McpServers {
  let view: McpServersView = { error: null, reading: false, saving: new Set(), servers: null };
  let reading: Promise<void> | undefined;
  let readAt = Number.NEGATIVE_INFINITY;
  /** What was chosen here, and when it was saved: a reading begun earlier doesn't know of it. */
  const chosen = new Map<string, { readonly at: number; readonly status: "off" | "on" }>();
  let step = 0;
  const listeners = new Set<() => void>();
  const publish = (next: Partial<McpServersView>) => {
    view = { ...view, ...next };
    for (const listener of listeners) listener();
  };
  const choose = (name: string, status: "off" | "on") => {
    chosen.set(name, { at: ++step, status });
    const servers = view.servers?.map((server) => {
      if (server.name !== name) return server;
      const { detail: _earlierTrouble, ...rest } = server;
      return { ...rest, status };
    });
    publish({ servers: servers ?? null });
  };

  const ask = async (keepOrder: boolean): Promise<void> => {
    const began = ++step;
    const answer = unwrapRpcResult(await client.rpc["harness.mcpServers.list"](account));
    const servers = answer.servers.map((server) => {
      const later = chosen.get(server.name);
      return later && (later.at > began || view.saving.has(server.name))
        ? { ...server, status: later.status }
        : server;
    });
    // Where each stands on screen now; one that is new goes last.
    const places = new Map(keepOrder ? view.servers?.map(({ name }, place) => [name, place]) : []);
    const place = ({ name }: McpServer) => places.get(name) ?? places.size;
    readAt = now();
    publish({ servers: servers.sort((a, b) => place(a) - place(b) || byNeed(a, b)) });
  };
  const read = (keepOrder = false): Promise<void> => {
    if (reading) return reading;
    const askedAt = now();
    publish({ error: null, reading: true });
    reading = (async () => {
      try {
        await ask(keepOrder);
        // What came is on screen. Its computer still waits for the rest, and tells whoever asks now.
        if (now() - askedAt >= slowMs) await ask(true).catch(() => undefined);
      } catch (error) {
        publish({ error: homeFailureText(error, "Couldn’t read the MCP servers.") });
      } finally {
        reading = undefined;
        publish({ reading: false });
      }
    })();
    return reading;
  };

  return {
    getSnapshot: () => view,
    look: () => {
      if (now() - readAt >= freshMs) void read();
    },
    read: () => read(),
    setEnabled: async (name, enabled) => {
      const before = view.servers?.find((server) => server.name === name);
      if (!before || view.saving.has(name)) return;
      publish({ saving: new Set([...view.saving, name]) });
      choose(name, enabled ? "on" : "off");
      try {
        const result = await client.dispatch({
          ...account,
          enabled,
          idempotencyKey: mutationIdempotencyKey(`harness-mcp-server:${account.harnessInstanceId}`),
          mcpServer: name,
          type: "harness.mcpServer.set",
        });
        if (result.type !== "harness.mcpServer.set")
          throw new Error("MCP server command mismatch.");
        chosen.set(name, { at: ++step, status: enabled ? "on" : "off" });
      } catch (error) {
        choose(name, enabled ? "off" : "on");
        throw new Error(
          homeFailureText(error, `Couldn’t turn ${before.title} ${enabled ? "on" : "off"}.`),
          { cause: error },
        );
      } finally {
        publish({ saving: new Set([...view.saving].filter((saving) => saving !== name)) });
      }
      // Whether it works is only known once it has started, and one under way started without it.
      if (enabled) {
        await reading;
        await read(true);
      }
    },
    signedIn: (name) => choose(name, "on"),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const known = new WeakMap<McpServersClient, Map<string, McpServers>>();

/** The one list of an account's servers a client holds, so it is there again when reopened. */
export function mcpServersOf(
  client: McpServersClient,
  account: { readonly environmentId: string; readonly harnessInstanceId: string },
  now: () => number = Date.now,
): McpServers {
  const lists = known.get(client) ?? new Map<string, McpServers>();
  known.set(client, lists);
  const key = `${account.environmentId}:${account.harnessInstanceId}`;
  const list = lists.get(key) ?? createMcpServers(client, account, now);
  lists.set(key, list);
  return list;
}
