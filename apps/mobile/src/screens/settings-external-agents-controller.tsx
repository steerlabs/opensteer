import {
  accessTokenIdempotencyKey,
  agentSignInRow,
  agentWords,
  arrivedConnection,
  arrivedExpectedSignIn,
  arrivedSignIn,
  attemptAgentName,
  connectAddress,
  connectAgent,
  connectedAgentsView,
  createAccessToken,
  expectAgentConnection,
  externalAgentsReach,
  genericConnectAddress,
  grantDevices,
  phoneSentence,
  quietAttempt,
  remoteAccessFailureMessage,
  remoteRepairRunning,
  requestPersonalRemoteAccess,
  tokenConnectAddress,
  connectedAgentNamePart,
  type ConnectAgentId,
  type ConnectedAgentRow,
} from "@opensteer/client/host";
import {
  useAgentSignIns,
  useConnectedAgents,
  useConnectionAttempts,
  usePersonalRemoteAccess,
  useReachStallTick,
} from "@opensteer/client/react";
import type { ThreadAccessMode } from "@opensteer/core";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMobileState } from "../ui/mobile-client-context.js";
import { ExternalAgentMark } from "./external-agent-mark.js";
import { ConnectAgentSheet, type ConnectSheetTab } from "./external-agent-setup-sheet.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import { readGateSections } from "./read-gate-sections.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";
import { useSettingsHost } from "./use-settings-host.js";

/** Where Connect's Agent tab is: its tiles, the agents behind Other, or one agent's card. */
export type ConnectPicked = null | "more" | ConnectAgentId;
/** The token being written in Connect: its name and how freely it may act. */
export type ConnectTokenForm = { readonly name: string; readonly mode: ThreadAccessMode };
const emptyTokenForm: ConnectTokenForm = { name: "", mode: "approval-required" };

/**
 * Connected agents: sign-ins waiting for an answer, who is connected and what each can use,
 * those whose Disconnect outcome still shows, and Connect an agent. The list is the shared view
 * model web draws, read only while this page is open. A sign-in the person just chose to
 * connect opens straight into its consent, from the page or the Connect sheet.
 */
export function ExternalAgentsSettingsController(): ReactNode {
  const navigation = useNavigation();
  const { selection } = useMobileState();
  const host = selection.hostClient;
  const deploymentId = selection.deploymentId;
  const snapshot = useSettingsHost(host);
  const personal = snapshot !== null && snapshot.identityConfig?.exposure !== "networked";
  const agents = useConnectedAgents(host);
  const remote = usePersonalRemoteAccess(personal ? host : null);
  const reach = externalAgentsReach({ identity: snapshot?.identityConfig ?? null, remote });
  // Try again appears the moment reconnecting has gone on too long, not at the next redraw.
  useReachStallTick(reach);
  const [connecting, setConnecting] = useState(false);
  const [tab, setTab] = useState<ConnectSheetTab>("agent");
  const [picked, setPicked] = useState<ConnectPicked>(null);
  // The token being written: held here, so a tab switch neither loses it nor reopens it.
  const [tokenForm, setTokenForm] = useState<ConnectTokenForm>(emptyTokenForm);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [openedAt, setOpenedAt] = useState(() => new Date());
  const [baseline, setBaseline] = useState<ReadonlySet<string> | null>(null);
  const signIns = useAgentSignIns(host);
  // The sign-ins waiting when Connect opened: one not among them arrived while it was.
  const [waitingBefore, setWaitingBefore] = useState<ReadonlySet<string> | null>(null);
  const [asked, setAsked] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [repairError, setRepairError] = useState<string | null>(null);
  // The token made in Connect, shown once: held here, so only Done or closing the sheet loses it.
  const [made, setMade] = useState<{ readonly token: string; readonly url: string } | null>(null);
  const [madeId, setMadeId] = useState<string | null>(null);
  const madeRef = useRef<{ readonly token: string; readonly url: string } | null>(null);
  // A token is being made: its answer is shown once, so the open sheet stays to receive it, and
  // nothing starts another (or changes what it is for) in this opening until that answer settles.
  const [creatingToken, setCreatingToken] = useState(false);
  const creatingTokenRef = useRef(false);
  // Only an open sheet reveals: a token is never held over a closed one.
  const revealing = connecting && (made !== null || creatingToken);
  // One key per token the person is making: a retry, even after switching tabs, returns the same.
  const tokenKey = useRef<string | null>(null);
  // Which opening of the sheet this is: a token answered after it closed belongs to none.
  const sheet = useRef(0);
  const close = () => {
    sheet.current += 1;
    setConnecting(false);
    setBaseline(null);
    setMade(null);
    setMadeId(null);
    madeRef.current = null;
    setCreatingToken(false);
    creatingTokenRef.current = false;
    tokenKey.current = null;
  };
  const openSignIn = (requestId: string) => {
    close();
    if (deploymentId) navigation.navigate("AgentAuthorization", { deploymentId, requestId });
  };
  const seenSignIns = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (signIns === null) return;
    const expected = arrivedExpectedSignIn(signIns, seenSignIns.current);
    seenSignIns.current = new Set([
      ...(seenSignIns.current ?? []),
      ...signIns.map(({ requestId }) => requestId),
    ]);
    // A token being shown keeps the sheet: the sign-in waits on this page to be reviewed.
    if (expected === null || revealing) return;
    sheet.current += 1;
    setConnecting(false);
    setBaseline(null);
    if (deploymentId)
      navigation.navigate("AgentAuthorization", { deploymentId, requestId: expected.requestId });
  }, [deploymentId, navigation, revealing, signIns]);
  const arrivedUnasked = connecting ? arrivedSignIn(signIns, waitingBefore) : null;
  const connections = agents.connections;
  const arrived =
    connecting && tab !== "token" && !revealing ? arrivedConnection(connections, baseline) : null;
  const watching = connecting && asked && arrivedUnasked === null && arrived === null;
  const attempts = useConnectionAttempts(host, watching, openedAt);
  const quiet = watching
    ? quietAttempt({
        attempts,
        openedAt,
        arrived: false,
        now: new Date(),
        selectedAgent: tab === "agent" && picked !== "more" ? picked : null,
      })
    : null;
  const names = {
    profiles: host?.getSnapshot().browserProfiles ?? [],
    devices: grantDevices(host?.getSnapshot().machines ?? []),
  };
  const view = connectedAgentsView(connections ?? [], names, agents.revoked);
  // A list read before whose refresh failed changes nothing until it is read again
  // (`readGateSections`): no Connect starts against it, and one open closes, unless it is
  // showing the one copy of a token.
  const readFailed = agents.readFailed && connections !== null;
  useEffect(() => {
    if (!readFailed || revealing) return;
    sheet.current += 1;
    setConnecting(false);
    setBaseline(null);
  }, [readFailed, revealing]);
  const connectDisabled =
    connections === null || readFailed || reach.kind === "loading" || reach.kind === "unavailable";
  // Signed in on Opensteer's computer (its account entry exists): it connects by itself, so
  // there is nothing to press. Otherwise Sign in is on Account.
  const openAccount =
    remote.status?.access.accountLink != null
      ? null
      : () => {
          close();
          if (deploymentId) navigation.navigate("SettingsAccount", { deploymentId });
        };
  const openConnect = () => {
    // Connect starts from the loaded list, so a later arrival is the new agent.
    if (connections === null || connectDisabled) return;
    setBaseline(new Set(connections.map((connection) => connection.id)));
    setWaitingBefore(new Set((signIns ?? []).map(({ requestId }) => requestId)));
    setOpenedAt(new Date());
    setAsked(false);
    setTab("agent");
    setPicked(null);
    setTokenForm(emptyTokenForm);
    setTokenError(null);
    setMade(null);
    setMadeId(null);
    madeRef.current = null;
    setCreatingToken(false);
    creatingTokenRef.current = false;
    tokenKey.current = null;
    sheet.current += 1;
    setConnecting(true);
  };
  const changeToken = (next: ConnectTokenForm) => {
    // The token being made is the one asked for: nothing changes it until its answer settles.
    if (creatingTokenRef.current || madeRef.current !== null) return;
    tokenKey.current = null;
    setTokenForm(next);
    setTokenError(null);
  };
  const createToken = async () => {
    if (creatingTokenRef.current || madeRef.current !== null || made !== null) return;
    const form = tokenForm;
    const url = tokenConnectAddress(reach);
    if (!host || url === null || !form.name.trim()) return;
    const opening = sheet.current;
    creatingTokenRef.current = true;
    setCreatingToken(true);
    setTokenError(null);
    try {
      const created = await createAccessToken(host, {
        idempotencyKey: (tokenKey.current ??= accessTokenIdempotencyKey()),
        label: form.name,
        accessMode: form.mode,
        grant: { scope: "selected", tasks: false, resources: [] },
      });
      // The sheet closed while the Home answered: nothing is left to show the token in. Nor
      // does a late answer replace a token already shown.
      if (sheet.current !== opening || madeRef.current !== null) return;
      setBaseline((current) => new Set([...(current ?? []), created.connection.id]));
      madeRef.current = { token: created.token, url };
      setMadeId(created.connection.id);
      setMade(madeRef.current);
    } catch {
      if (sheet.current === opening) setTokenError(agentWords("agents.token.failed"));
    } finally {
      // A later opening of the sheet starts clean, and its own make holds its own.
      if (sheet.current === opening) {
        creatingTokenRef.current = false;
        setCreatingToken(false);
      }
    }
  };
  const open = (row: ConnectedAgentRow) => {
    if (deploymentId) navigation.navigate("ConnectedAgent", { deploymentId, connectionId: row.id });
  };
  const agentRows = (rows: readonly ConnectedAgentRow[]) =>
    rows.map((row): NativeSettingsRow => ({
      key: row.id,
      kind: "button",
      label: phoneSentence(
        [connectedAgentNamePart({ name: row.identity.label, who: row.identity.who })],
        { quoteNames: !row.connection.bridge },
      ),
      detail: phoneSentence(row.lineParts),
      opens: true,
      lead: (
        <ExternalAgentMark
          initial={row.identity.initial}
          providerId={row.identity.providerId}
          token={row.connection.credential === "token"}
        />
      ),
      onPress: () => open(row),
    }));
  const unreadable = connections === null && agents.error !== null;
  const empty =
    connections !== null &&
    (signIns ?? []).length === 0 &&
    view.connected.length === 0 &&
    view.disconnected.length === 0;
  const sections: NativeSettingsSection[] = [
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
          lead: <ExternalAgentMark providerId={null} />,
          onPress: openConnect,
        },
      ],
      ...(empty ? { footer: { text: agentWords("agents.connect.hero") } } : {}),
    },
  ];
  // Busy from the press until the Home's repair settles, not only until it is admitted.
  const repairBusy = repairing || remoteRepairRunning(remote.status);
  const reachRows = reachSection({
    reach,
    repairing: repairBusy,
    repairError,
    onSignIn: openAccount,
    onRepair: () => {
      if (!host || repairBusy) return;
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
            />
          ),
          onPress: () => openSignIn(row.requestId),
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
  const pickedAgent = picked && picked !== "more" ? connectAgent(picked) : null;
  const madeConnection =
    madeId !== null ? (connections?.find(({ id }) => id === madeId) ?? null) : null;
  const madeConnected =
    madeConnection !== null && madeConnection.lastUsedAt !== null ? madeConnection.label : null;
  return (
    <>
      <NativeSettingsPage
        sections={readGateSections(sections, {
          failed: readFailed,
          retry: {
            message: agentWords("agent.readFailed"),
            onRetry: () => void agents.refresh?.(),
          },
        })}
      />
      <ConnectAgentSheet
        address={
          tab === "token"
            ? tokenConnectAddress(reach)
            : tab === "agent" && pickedAgent
              ? connectAddress(pickedAgent, reach)
              : genericConnectAddress(reach)
        }
        arrived={
          arrivedUnasked === null
            ? null
            : {
                name: agentSignInRow(arrivedUnasked).nameParts[0]!,
                onReview: () => openSignIn(arrivedUnasked.requestId),
              }
        }
        connected={arrived}
        onClose={close}
        creatingToken={creatingToken}
        made={made}
        madeConnected={madeConnected}
        onCreateToken={createToken}
        onTokenForm={changeToken}
        onExpect={(agentId) => {
          setAsked(true);
          if (host && agentId && agentId !== "other")
            void expectAgentConnection(host, agentId).catch(() => undefined);
        }}
        onPick={setPicked}
        onSignIn={openAccount}
        onTab={setTab}
        onUseToken={(name) => {
          if (name !== null && name !== tokenForm.name) changeToken({ ...tokenForm, name });
          setTab("token");
        }}
        open={connecting}
        picked={picked}
        quiet={quiet ? { name: attemptAgentName(quiet) } : null}
        reach={reach}
        tab={tab}
        tokenError={tokenError}
        tokenForm={tokenForm}
        waiting={asked}
      />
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
