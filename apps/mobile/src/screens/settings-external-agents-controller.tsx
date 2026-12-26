import {
  accessCopy as words,
  agentAccessOptions,
  agentAccessView,
  draftFromGrant,
} from "@opensteer/client/access";
import { detail, useAccessRead } from "./access-settings.js";
import {
  agentSignInRow,
  agentWords,
  connectedAgentDistinctions,
  connectedAgentsView,
  externalAgentsReach,
  grantDevices,
  phoneSentence,
  remoteAccessFailureMessage,
  remoteRepairRunning,
  requestPersonalRemoteAccess,
  connectedAgentRosterName,
  type ConnectedAgentRow,
  type HostClient,
} from "@opensteer/client/host";
import { useConnectedAgentRoster } from "@opensteer/client/react";
import { useNavigation } from "@react-navigation/native";
import { useMemo, useState, type ReactNode } from "react";
import { useMobileState } from "../ui/mobile-client-context.js";
import { addSection } from "./add-section.js";
import { rosterAgentRow } from "./agent-row-model.js";
import { useConnectAgentFlow } from "./connect-agent-flow.js";
import { ExternalAgentMark } from "./external-agent-mark.js";
import { HostSettingsPage } from "./host-settings-page.js";
import { readGateSections } from "./read-gate-sections.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";

export type { ConnectPicked, ConnectTokenForm } from "./connect-agent-flow.js";

/**
 * Connected agents: sign-ins waiting for an answer, who is connected and what each can use,
 * those whose Disconnect outcome still shows, and Connect an agent. The list is the shared view
 * model web draws, read only while this page is open. Each agent reads as it does in the list of
 * agents (`rosterAgentRow`): its own mark, ringed while it works, its plain name and the word that
 * tells it from a same-named one, and what it is doing or asks when it does. A sign-in the person
 * just chose to connect opens straight into its consent, from the page or the Connect sheet.
 */
export function ExternalAgentsSettingsController(): ReactNode {
  const { selection } = useMobileState();
  // The page is drawn only for an attached Home (`settings-home.tsx`).
  if (selection.hostClient === null || selection.deploymentId === null) return null;
  return (
    <ExternalAgentsSettings deploymentId={selection.deploymentId} host={selection.hostClient} />
  );
}

function ExternalAgentsSettings(props: {
  readonly deploymentId: string;
  readonly host: HostClient;
}): ReactNode {
  const navigation = useNavigation();
  const { deploymentId, host } = props;
  const flow = useConnectAgentFlow({
    host,
    onReview: (requestId) => {
      navigation.navigate("AgentAuthorization", { deploymentId, requestId });
    },
    onAccount: () => {
      navigation.navigate("SettingsAccount", { deploymentId });
    },
  });
  const { agents, connections, connectDisabled, openAccount, readFailed, reach, remote, signIns } =
    flow;
  const [repairing, setRepairing] = useState(false);
  const [repairError, setRepairError] = useState<string | null>(null);
  const roster = useConnectedAgentRoster(host);
  const access = useAccessRead(host);
  const lines = useMemo(
    () => new Map((roster ?? []).map((line) => [line.connectionId, line])),
    [roster],
  );
  const distinctions = useMemo(() => connectedAgentDistinctions(connections ?? []), [connections]);
  const names = {
    profiles: host.getSnapshot().browserProfiles,
    devices: grantDevices(host.getSnapshot().machines),
  };
  const view = connectedAgentsView(connections ?? [], names, agents.revoked);
  const open = (row: ConnectedAgentRow) => {
    // What it asks is answered in its view.
    const asks = lines.get(row.id)?.state === "asking";
    navigation.navigate(asks ? "AgentView" : "ConnectedAgent", {
      deploymentId,
      connectionId: row.id,
    });
  };
  const now = new Date();
  const agentRows = (rows: readonly ConnectedAgentRow[]) =>
    rows.map((row): NativeSettingsRow => {
      const line = lines.get(row.id);
      const drawn = line ? rosterAgentRow(line, { now, opens: "page" }) : null;
      const distinction = distinctions.get(row.id);
      const name = phoneSentence(connectedAgentRosterName({ name: row.identity.label }).parts, {
        quoteNames: false,
      });
      const grant =
        // One the Home refuses says only that: what it could use here is on its page.
        !row.connection.bridge && !row.connection.refused && access.view && row.phase === "active"
          ? agentAccessView(
              access.view,
              draftFromGrant(row.connection.grant),
              row.connection.accessMode,
              agentAccessOptions(host.getSnapshot()),
            )
          : null;
      return {
        key: row.id,
        kind: "button",
        label: distinction ? `${name} · ${distinction}` : name,
        // What it is doing, asks or why its last step failed, as the list of agents says it;
        // otherwise what it can use.
        detail: grant
          ? detail(grant.mode.detail, grant.summary, drawn?.line?.text)
          : drawn?.line
            ? drawn.line.text
            : phoneSentence(row.lineParts),
        ...(drawn?.line?.tone === "amber" ? { tone: "attention" as const } : {}),
        opens: true,
        lead: (
          <ExternalAgentMark
            initial={row.identity.initial}
            providerId={row.identity.providerId}
            working={drawn?.working === true}
          />
        ),
        onPress: () => open(row),
      };
    });
  const unreadable = connections === null && agents.error !== null;
  const empty =
    connections !== null &&
    (signIns ?? []).length === 0 &&
    view.connected.length === 0 &&
    view.disconnected.length === 0;
  const sections: NativeSettingsSection[] = [
    addSection(
      {
        key: "connect",
        title: "",
        rows: [
          {
            key: "connect",
            kind: "button",
            label: agentWords("agents.connect.action"),
            opens: true,
            disabled: connectDisabled,
            // Every lead keeps a working ring's room, so the rows' marks stand in one column.
            lead: <ExternalAgentMark providerId={null} working={false} />,
            onPress: flow.openConnect,
          },
        ],
        footer: { text: empty ? words.noAgents : words.agentsNote },
      },
      flow.refused,
    ),
  ];
  if (access.failed) sections.push(...access.status);
  // Busy from the press until the Home's repair settles, not only until it is admitted.
  const repairBusy = repairing || remoteRepairRunning(remote.status);
  const reachRows = reachSection({
    reach,
    repairing: repairBusy,
    repairError,
    onSignIn: openAccount,
    onRepair: () => {
      if (repairBusy) return;
      setRepairing(true);
      setRepairError(null);
      void requestPersonalRemoteAccess(host, { action: "repair" })
        .catch((reason: unknown) => setRepairError(remoteAccessFailureMessage(reason)))
        .finally(() => setRepairing(false));
    },
  });
  if (reachRows) sections.push(reachRows);
  if (signIns !== null && signIns.length > 0)
    sections.push({
      key: "waiting",
      title: agentWords("agents.section.waiting"),
      rows: signIns.map((signIn): NativeSettingsRow => {
        const row = agentSignInRow(signIn);
        return {
          key: row.requestId,
          kind: "button",
          label: phoneSentence(row.nameParts, { quoteNames: true }),
          detail: phoneSentence(row.lineParts),
          opens: true,
          lead: (
            <ExternalAgentMark
              initial={row.identity.initial}
              providerId={row.identity.providerId}
              working={false}
            />
          ),
          onPress: () => flow.openSignIn(row.requestId),
        };
      }),
    });
  if (connections === null)
    sections.push({
      key: "connected",
      title: agentWords("agents.section.connected"),
      rows: unreadable
        ? []
        : [0, 1, 2].map((index) => ({
            key: `placeholder-${index}`,
            kind: "placeholder" as const,
            label: agentWords("common.loading"),
          })),
      ...(unreadable
        ? {
            footer: {
              text: agentWords("agents.unreadable"),
              tone: "danger" as const,
              link: {
                label: agentWords("common.tryAgain"),
                onPress: () => void agents.refresh?.(),
              },
            },
          }
        : {}),
    });
  if (view.connected.length)
    sections.push({
      key: "connected",
      title: agentWords("agents.section.connected"),
      rows: agentRows(view.connected),
    });
  if (view.disconnected.length)
    sections.push({
      key: "disconnected",
      title: agentWords("agents.section.disconnected"),
      rows: agentRows(view.disconnected),
    });
  return (
    <>
      <HostSettingsPage
        deploymentId={deploymentId}
        host={host}
        read={connections !== null}
        sections={readGateSections(sections, {
          failed: readFailed,
          retry: {
            message: agentWords("agent.readFailed"),
            onRetry: () => void agents.refresh?.(),
          },
        })}
      />
      {flow.connectSheet}
    </>
  );
}

/**
 * Where agents reach Opensteer, said only when they can't: signed out (with Sign in), connecting
 * (with Try again once it stalls), or unreadable.
 */
function reachSection(input: {
  readonly reach: ReturnType<typeof externalAgentsReach>;
  readonly repairing: boolean;
  readonly repairError: string | null;
  readonly onSignIn: (() => void) | null;
  readonly onRepair: () => void;
}): NativeSettingsSection | null {
  const { reach } = input;
  if (reach.kind === "unavailable")
    return {
      key: "notice",
      title: "",
      rows: [
        {
          key: "notice",
          kind: "text",
          label: agentWords("remoteAccess.unreadable"),
          detail: reach.detail,
        },
      ],
    };
  const { onSignIn } = input;
  if (reach.kind === "off" && onSignIn)
    return {
      key: "notice",
      title: "",
      rows: [
        {
          key: "notice",
          kind: "text",
          label: agentWords("remoteAccess.strip.off"),
          detail: agentWords("remoteAccess.strip.offDetail"),
        },
        {
          key: "sign-in",
          kind: "button",
          label: agentWords("remoteAccess.strip.signIn"),
          onPress: onSignIn,
        },
      ],
    };
  if (reach.kind === "off")
    return {
      key: "notice",
      title: "",
      rows: [{ key: "notice", kind: "text", label: agentWords("remoteAccess.strip.healing") }],
    };
  if (reach.kind !== "connecting") return null;
  return {
    key: "notice",
    title: "",
    rows: [
      {
        key: "notice",
        kind: "text",
        label: reach.stalled
          ? agentWords("remoteAccess.strip.stalled")
          : agentWords("remoteAccess.strip.healing"),
      },
      // Try again stays in place while it runs, and can't be pressed again until it settles.
      ...(reach.stalled
        ? [
            {
              key: "repair",
              kind: "button" as const,
              label: input.repairing
                ? agentWords("remoteAccess.strip.healing")
                : agentWords("common.tryAgain"),
              disabled: input.repairing,
              onPress: input.onRepair,
            },
          ]
        : []),
    ],
    ...(input.repairError ? { footer: { text: input.repairError, tone: "danger" as const } } : {}),
  };
}
