import { draftFromGrant, grantFromDraft, type AgentGrantDraft } from "@opensteer/client/access";
import { useAgentEditor } from "./agent-access-editor.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import {
  isPresenceCancelled,
  accessTokenIdempotencyKey,
  agentSignInRow,
  agentWords,
  arrivedConnection,
  arrivedExpectedSignIn,
  arrivedSignIn,
  attemptAgentName,
  companyRefuses,
  connectAddress,
  connectAgent,
  createAccessToken,
  expectAgentConnection,
  agentsUseRemoteAccess,
  externalAgentsReach,
  genericConnectAddress,
  quietAttempt,
  tokenConnectAddress,
  type ConnectAgentId,
  type HostClient,
  connectedAgentsCopy,
} from "@opensteer/client/host";
import {
  useAgentSignIns,
  useConnectedAgents,
  useConnectionAttempts,
  usePersonalRemoteAccess,
  useReachStallTick,
} from "@opensteer/client/react";
import type { ThreadAccessMode } from "@opensteer/core";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { ConnectAgentSheet, type ConnectSheetTab } from "./external-agent-setup-sheet.js";
import { useSettingsHost } from "./use-settings-host.js";

/** Where Connect's Agent tab is: its tiles, the agents behind Other, or one agent's card. */
export type ConnectPicked = null | "more" | ConnectAgentId;
/** The token being written in Connect: its name and how freely it may act. */
export type ConnectTokenForm = {
  readonly name: string;
  readonly mode: ThreadAccessMode;
  readonly draft?: AgentGrantDraft;
};
const emptyTokenForm: ConnectTokenForm = { name: "", mode: "approval-required" };
/** A token gives nothing until the person picks it, as on the web. */
const noneChosen = draftFromGrant({ scope: "selected", tasks: false, resources: [] });

/**
 * Connect an agent, wherever it starts from: the list of agents and Settings → Connected agents
 * open the same sheet and follow the same flow. It watches for the agent the person chose to
 * arrive, makes an access token and shows it once, and hands a sign-in the person just chose to
 * connect straight to its consent (`onReview`). Sign in, where Opensteer can't be reached, is on
 * Account (`onAccount`).
 */
export function useConnectAgentFlow(input: {
  readonly host: HostClient | null;
  /** New task can open the chooser or go directly to one service. */
  readonly initial?: "choose" | "chatgpt" | "claude" | undefined;
  /** Opens a waiting sign-in's consent, after the sheet has closed. */
  readonly onReview: (requestId: string) => void;
  /** Opens Account, where Sign in is, after the sheet has closed. */
  readonly onAccount: () => void;
  readonly onAI: () => void;
}) {
  const { host, onReview, onAccount } = input;
  const snapshot = useSettingsHost(host);
  const identity = snapshot?.identityConfig ?? null;
  const agents = useConnectedAgents(host);
  const remote = usePersonalRemoteAccess(agentsUseRemoteAccess(identity) ? host : null);
  const reach = externalAgentsReach({ identity, remote });
  // Try again appears the moment reconnecting has gone on too long, not at the next redraw.
  useReachStallTick(reach);
  const [connecting, setConnecting] = useState(false);
  const [tab, setTab] = useState<ConnectSheetTab>("agent");
  const [picked, setPicked] = useState<ConnectPicked>(null);
  // The token being written: held here, so a tab switch neither loses it nor reopens it.
  const [tokenForm, setTokenForm] = useState<ConnectTokenForm>(emptyTokenForm);
  const editor = useAgentEditor(host);
  const tokenDraft = editor.placed(tokenForm.draft ?? noneChosen);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [openedAt, setOpenedAt] = useState(() => new Date());
  const [baseline, setBaseline] = useState<ReadonlySet<string> | null>(null);
  const signIns = useAgentSignIns(host);
  // The sign-ins waiting when Connect opened: one not among them arrived while it was.
  const [waitingBefore, setWaitingBefore] = useState<ReadonlySet<string> | null>(null);
  const [asked, setAsked] = useState(false);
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
    onReview(requestId);
  };
  // The latest opener, for the effect below: it acts on arrivals, not on a new callback.
  const review = useRef(onReview);
  review.current = onReview;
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
    review.current(expected.requestId);
  }, [revealing, signIns]);
  const arrivedUnasked = connecting ? arrivedSignIn(signIns, waitingBefore) : null;
  const connections = agents.connections;
  const arrived =
    connecting && tab !== "token" && !revealing
      ? arrivedConnection(connections, baseline, tab === "agent" ? picked : null)
      : null;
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
  const refused = companyRefuses(snapshot?.company, "agents");
  const connectDisabled =
    refused !== null ||
    connections === null ||
    readFailed ||
    reach.kind === "loading" ||
    reach.kind === "unavailable";
  // Signed in on Opensteer's computer (its account entry exists): it connects by itself, so
  // there is nothing to press. Otherwise Sign in is on Account.
  const openAccount =
    remote.status?.access.accountLink != null
      ? null
      : () => {
          close();
          onAccount();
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
    editor.collapse();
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
  const initial = useRef(input.initial);
  const openInitial = useEffectEvent(openConnect);
  useEffect(() => {
    const choice = initial.current;
    if (!choice || connectDisabled) return;
    initial.current = undefined;
    openInitial();
    if (choice !== "choose") setPicked(choice);
  }, [connectDisabled]);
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
    if (!editor.valid(tokenDraft, form.mode)) return;
    const opening = sheet.current;
    creatingTokenRef.current = true;
    setCreatingToken(true);
    setTokenError(null);
    try {
      const created = await createAccessToken(host, {
        idempotencyKey: (tokenKey.current ??= accessTokenIdempotencyKey()),
        label: form.name,
        accessMode: form.mode,
        grant: grantFromDraft(tokenDraft),
        newBrowser: tokenDraft.scope === "selected" ? tokenDraft.newProfile : null,
      });
      // The sheet closed while the Home answered: nothing is left to show the token in. Nor
      // does a late answer replace a token already shown.
      if (sheet.current !== opening || madeRef.current !== null) return;
      setBaseline((current) => new Set([...(current ?? []), created.connection.id]));
      madeRef.current = { token: created.token, url };
      setMadeId(created.connection.id);
      setMade(madeRef.current);
    } catch (failure) {
      if (sheet.current === opening && !isPresenceCancelled(failure))
        setTokenError(agentWords("agents.token.failed"));
    } finally {
      // A later opening of the sheet starts clean, and its own make holds its own.
      if (sheet.current === opening) {
        creatingTokenRef.current = false;
        setCreatingToken(false);
      }
    }
  };
  const pickedAgent = picked && picked !== "more" ? connectAgent(picked) : null;
  const madeConnection =
    madeId !== null ? (connections?.find(({ id }) => id === madeId) ?? null) : null;
  const madeConnected =
    madeConnection !== null && madeConnection.lastUsedAt !== null ? madeConnection.label : null;
  const tokenWarning = editor.tokenWarning(tokenDraft);
  const connectSheet: ReactNode =
    connecting && tab === "token" && !made ? (
      <NativeSettingsPage
        sheet={{
          title: agentWords("agents.token.create"),
          onClose: () => {
            if (!creatingTokenRef.current) setTab("agent");
          },
        }}
        sections={[
          {
            key: "name",
            title: "",
            rows: [
              {
                key: "name",
                kind: "input",
                label: agentWords("agents.token.name"),
                value: tokenForm.name,
                onChange: (name) => changeToken({ ...tokenForm, name: name.slice(0, 120) }),
              },
            ],
          },
          ...editor.sections({
            agent: tokenForm.name ? { name: tokenForm.name } : "This agent",
            draft: tokenDraft,
            mode: tokenForm.mode,
            disabled: creatingToken,
            onChange: (draft) => changeToken({ ...tokenForm, draft }),
            onMode: (mode) => changeToken({ ...tokenForm, mode }),
          }),
          ...(tokenWarning
            ? [
                {
                  key: "warning",
                  title: "",
                  rows: [{ key: "warning", kind: "text" as const, label: tokenWarning }],
                },
              ]
            : []),
          {
            key: "create",
            title: "",
            rows: [
              {
                kind: "primary",
                key: "create",
                label: agentWords(creatingToken ? "agents.token.creating" : "agents.token.create"),
                disabled:
                  creatingToken ||
                  !editor.valid(tokenDraft, tokenForm.mode) ||
                  !tokenForm.name.trim() ||
                  !tokenConnectAddress(reach),
                onPress: () => void createToken(),
              },
            ],
            ...(tokenError
              ? { footer: { text: tokenError, tone: "danger" } }
              : !tokenConnectAddress(reach)
                ? {
                    footer: {
                      text: `${connectedAgentsCopy["reach.strip.off"]}.`,
                    },
                  }
                : {}),
          },
        ]}
      />
    ) : (
      <ConnectAgentSheet
        key={sheet.current}
        address={
          tab === "agent" && pickedAgent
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
        made={made}
        madeConnected={madeConnected}
        onAI={() => {
          close();
          input.onAI();
        }}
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
        refused={refused}
        tab={tab}
        waiting={asked}
      />
    );
  return {
    agents,
    access: editor.access,
    connections,
    connectDisabled,
    connecting,
    /** The sheet itself: drawn by whichever screen started the flow. */
    connectSheet,
    openAccount,
    openConnect,
    openSignIn,
    readFailed,
    reach,
    /** Why the company lets none connect: `connectDisabled` with a reason to say. */
    refused,
    remote,
    signIns,
    snapshot,
  };
}
