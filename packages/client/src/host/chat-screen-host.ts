import type { HostApiClient, HostApiCommandOutput } from "@opensteer/protocol";
import type { HostClient } from "./client.js";
import type { ClientCommandInput } from "./device-commands.js";
import type { HostSnapshotSource } from "./host-snapshot-store.js";

/**
 * Everything the Messaging, chat and connected-agent screens send to a Home, on the web and the
 * phone. Those screens reach the Home only through a `ChatScreenHost`, so a command or read that
 * is not listed here does not type-check there, and `tests/chat-parity-coverage.test.ts` fails for a listed one that the parity script, run on a real Home and
 * on the preview Home, does not both accept and refuse.
 */
export const chatScreenCommands = [
  "channel.connection.create",
  "channel.connection.computer.create",
  "channel.connection.credentials.replace",
  "channel.connection.status.set",
  "channel.me.link",
  "channel.chat.create",
  "connection.update",
  "connection.revoke",
  "connection.remove",
  "agent.stop",
  "agent.resume",
  "browser.profile.create",
  "run.interrupt",
] as const;

/** What those screens read. */
export const chatScreenReads = [
  "channels.get",
  "connections.list",
  "connections.activity",
  "channel.connection.check",
] as const;

/**
 * The hooks those screens hand a whole Home client, by why each may: none sends a command the
 * lists above do not hold. `tests/chat-parity-coverage.test.ts` fails on a hook given one that
 * is not here.
 */
export const chatScreenHooks = {
  useAccessRead: "Reads what the person lets agents use (access.get); sends nothing.",
  useAgentEditor:
    "The phone's editor of what one agent may use: reads what the person allows (access.get); its screen sends the grant.",
  useConnectedAgents:
    "Sends and reads only what these lists hold (Stop and Resume are `agent.stop` and `agent.resume`): its client is typed from ChatScreenHost (`ConnectedAgentsHost`); it takes the whole client to hear that connections changed.",
  useAgentView:
    "The agent's page: Stop and Resume go through useConnectedAgents above; the rest reads its history, holdings and asks; sends nothing of its own.",
  useConnectReach:
    "Says where agents reach this Home for Connect an agent: it hands the client only to usePersonalRemoteAccess; sends nothing of its own.",
  useConnectAgentFlow:
    "The phone's Connect an agent: reads the lists above and makes a token or expects a sign-in (createAccessToken, expectAgentConnection), as the Connected agents screen did before it was shared with the Agents list.",
  useConnectedAgentRoster:
    "Reads the connections and each agent's latest steps (connections.activity), again when the Home says that agent did more, for the list of agents; sends nothing.",
  useLiveTasks:
    "Reads the tasks' live state the Home pushes for every task (the snapshot's task directory), so a chat's Stop ends when its Run does; sends nothing.",
  useAgentSignIns:
    "Reads the sign-ins waiting for an answer (connections.authorizations.list), again when connections change; sends nothing.",
  useConnectionAttempts:
    "Reads which apps reached the Home without signing in (connections.attempts.list) while Connect an agent waits for one; sends nothing.",
  usePersonalRemoteAccess:
    "Remote access to this Home, shown on the Connected agents list: its own page and its own tests, no chat or account.",
  useAsksWithoutRow: "Reads the asks no task's row tells of, from the snapshot; sends nothing.",
  usePluginsRevision:
    "Hears that a plugin or a computer it is on changed, so where iMessage can be set up is read again; sends nothing.",
  useHostSelector:
    "Reads one thing of the snapshot, such as what a company rules out; no call of its own.",
  useScreenAction:
    "Runs this screen's own sends, which go through ChatScreenHost; it takes the client for its connection state only.",
  useSettingsHost: "Reads the snapshot the phone's Settings draw; no call of its own.",
} as const;

export type ChatScreenCommandType = (typeof chatScreenCommands)[number];
export type ChatScreenCommand = Extract<
  ClientCommandInput,
  { readonly type: ChatScreenCommandType }
>;

export interface ChatScreenHost extends HostSnapshotSource {
  dispatch(command: ChatScreenCommand): Promise<HostApiCommandOutput>;
  readonly rpc: Pick<HostApiClient, (typeof chatScreenReads)[number]>;
}

/** A Home as those screens may reach it. */
export function chatScreenHost(
  client: Pick<HostClient, "dispatch" | "rpc"> & HostSnapshotSource,
): ChatScreenHost {
  return client;
}
