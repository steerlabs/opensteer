import { useAgentEditor } from "./agent-access-editor.js";
import { useOpenAccess } from "./access-settings.js";
import { whoLines } from "../thread/agent-who.js";
import { failureWords } from "../ui/client-feedback.js";
import {
  grantDevices,
  agentBrowserOptions,
  agentHomeName,
  agentSentence,
  agentWords,
  workSentence,
  workWords,
  chatFacts,
  chatStopFoundRunEnded,
  chatTaskStop,
  chatTasksNow,
  connectedAgentConnected,
  connectedAgentDistinctions,
  connectedAgentRosterName,
  agentNamePart,
  showConnectedAgentStatus,
  connectedAgentActivity,
  connectionsRead,
  connectedAgentDetail,
  chatScreenHost,
  createDedicatedProfile,
  mutationIdempotencyKey,
  chatDraftRefusal,
  draftFromGrant,
  grantFromDraft,
  phoneSentence,
  sameGrant,
  type AgentGrantDraft,
  type ConnectedAgentAction,
  type ConnectedAgentDetail,
  type ChatTaskNow,
  type HostClient,
  type SentencePart,
} from "@opensteer/client/host";
import {
  useAgentAppOptions,
  useAgentPluginOptions,
  useConnectedAgentHistory,
  useConnectedAgents,
  useLiveTasks,
} from "@opensteer/client/react";
import { type ChatGrantShape, type ThreadAccessMode } from "@opensteer/core";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useEffect, useState, type ReactNode } from "react";
import { Alert } from "react-native";
import {
  agentGrantSections,
  agentModeSection,
  type AgentGrantContext,
  type AgentGrantSheet,
} from "./agent-grant-sections.js";
import { AgentGrantSheetPage } from "./agent-grant-sheet.js";
import { readGateSections } from "./read-gate-sections.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { RenameAgentDialog } from "./rename-agent-dialog.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";
import { addressDetail } from "../ui/sentence-parts.js";

type Props = StaticScreenProps<{
  readonly deploymentId: string;
  readonly connectionId: string;
  readonly pluginId?: string;
}>;

export function ConnectedAgentScreen({ route }: Props): ReactNode {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <ConnectedAgentController
      pluginId={route.params.pluginId}
      connectionId={route.params.connectionId}
      deploymentId={route.params.deploymentId}
      host={host}
    />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

/**
 * One connected agent. Each change saves as it is made, against the revision it was
 * made on; a list opened as a sheet saves when the sheet closes.
 */
export function ConnectedAgentController(props: {
  readonly pluginId?: string | undefined;
  readonly connectionId: string;
  readonly deploymentId: string;
  readonly host: HostClient;
}): ReactNode {
  const { host, connectionId, deploymentId } = props;
  const navigation = useNavigation();
  const agents = useConnectedAgents(host);
  // What this screen sends is what the chat parity script covers.
  const chatHost = chatScreenHost(host);
  const connection = agents.connections?.find((row) => row.id === connectionId) ?? null;
  const direct = connection !== null && !connection.bridge;
  // A chat's activity stays here; a direct agent's reads in its agent view.
  const history = useConnectedAgentHistory(chatHost, connectionId);
  const activity =
    history.page && !direct ? connectedAgentActivity({ ...history.page }) : undefined;
  const liveTasks = useLiveTasks(host);
  const [sheet, setSheet] = useState<{
    readonly which: AgentGrantSheet;
    readonly draft: AgentGrantDraft;
  } | null>(null);
  const [note, setNote] = useState<"saved" | "profile-failed" | null>(null);
  const [creating, setCreating] = useState(false);
  // A Run whose Stop was asked reads Stopping… until the Home says the task no longer runs (its
  // device answers), never Stop again beside Running, and no second Stop is sent meanwhile; a
  // Stop the Home refused says why. A later Run of the task is a new Run, with a Stop of its own.
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  // A chat's tasks as the Home's live task updates say they are now; its list is read again
  // when one of them moved past it, so a Stop names the Run that is at work.
  const chatTasks = chatTasksNow(connection?.bridge?.tasks ?? [], liveTasks);
  const refreshAgents = agents.refresh;
  useEffect(() => {
    if (chatTasks.behind !== null) void refreshAgents?.();
  }, [chatTasks.behind, refreshAgents]);
  const snapshot = host.getSnapshot();
  const names = { profiles: snapshot.browserProfiles, devices: grantDevices(snapshot.machines) };
  const detail =
    connection === null
      ? null
      : connectedAgentDetail(connection, names, {
          revoked: agents.revoked,
          grantsAvailable: agents.grantsAvailable,
          ...(activity ? { activity } : {}),
        });
  const agent = detail?.row.identity.label ?? null;
  const [renaming, setRenaming] = useState(false);
  // The person's own list names it plainly, with the word that tells it from a same-named one.
  const distinction = connectedAgentDistinctions(agents.connections ?? []).get(connectionId);
  const name: readonly SentencePart[] | null =
    agent === null ? null : connectedAgentRosterName({ name: agent }).parts;
  const title =
    name === null
      ? null
      : `${phoneSentence(name, { quoteNames: false })}${distinction ? ` · ${distinction}` : ""}`;
  useEffect(() => {
    if (title !== null) navigation.setOptions({ title });
  }, [title, navigation]);
  // A sheet open when a refresh fails closes without saving what it held.
  useEffect(() => {
    if (agents.readFailed) setSheet(null);
  }, [agents.readFailed]);
  // Choosing things lists each device's apps and data and the accounts: read once it is chosen.
  const editor = useAgentEditor(host, direct && !!detail?.editable, props.pluginId);
  const openAccess = useOpenAccess(deploymentId);
  const [preview, setPreview] = useState<{
    draft: AgentGrantDraft;
    mode: ThreadAccessMode;
    revision: number;
  } | null>(null);
  const choosing = !editor && detail?.grant.scope === "selected";
  const apps = useAgentAppOptions(host, choosing);
  const plugins = useAgentPluginOptions(host, choosing);

  if (detail === null || connection === null || agent === null || name === null)
    return (
      <NativeSettingsPage
        sections={[
          // Only a read answer may say it is gone: still reading, or a read that failed, says so.
          connectionsRead(agents) === "loading"
            ? {
                key: "loading",
                title: "",
                rows: [
                  { key: "placeholder", kind: "placeholder", label: agentWords("common.loading") },
                ],
              }
            : connectionsRead(agents) === "failed"
              ? {
                  key: "unreadable",
                  title: "",
                  rows: [
                    { key: "unreadable", kind: "text", label: agentWords("agent.readFailed") },
                    {
                      key: "retry",
                      kind: "button",
                      label: agentWords("common.tryAgain"),
                      onPress: () => void agents.refresh?.(),
                    },
                  ],
                }
              : {
                  key: "gone",
                  title: "",
                  rows: [{ key: "gone", kind: "text", label: agentWords("agent.notFound") }],
                },
        ]}
      />
    );

  const agentPart = agentNamePart({ name: agent, who: detail.row.identity.who });
  const pending = agents.pending === connection.id ? agents.pendingAction : null;
  const busy = pending !== null || creating || preview !== null;
  const browser = agentBrowserOptions(snapshot);
  // What a chat's grant may hold, as the Home says; the editor offers only that.
  const chatShape = connection.bridge?.grantShape as ChatGrantShape | undefined;
  const context = {
    ...(chatShape ? { chat: chatShape } : {}),
    agent: agentPart,
    home: agentHomeName(snapshot),
    browser,
    machines: snapshot.machines,
    apps,
    plugins,
    disabled: busy,
  };
  const current = draftFromGrant(detail.grant, chatShape);
  const save = async (next: {
    readonly draft?: AgentGrantDraft;
    readonly mode?: ThreadAccessMode;
  }) => {
    if (!agents.update || busy) return;
    let draft = next.draft ?? current;
    if (editor && !editor.valid(draft, next.mode ?? detail.accessMode)) {
      Alert.alert("Couldn’t save access", "This selection is too large. Choose fewer items.");
      return;
    }
    let created: string | undefined;
    setNote(null);
    // Nothing is created for a grant the Home would refuse: asked of the Home's own rule first.
    const refusal = chatShape ? chatDraftRefusal(chatShape, draft) : null;
    if (refusal) {
      Alert.alert(agentWords("chat.grant.refused"), refusal.message);
      return;
    }
    if (draft.scope === "selected" && draft.newProfile) {
      setCreating(true);
      try {
        created = await createDedicatedProfile(chatHost, {
          name: agent,
          homeRunnerId: draft.newProfile.homeRunnerId,
        });
      } catch {
        setNote("profile-failed");
        return;
      } finally {
        setCreating(false);
      }
      draft = { ...draft, newProfile: null };
    }
    const grant = grantFromDraft(draft, created);
    const changes = {
      ...(sameGrant(grant, detail.grant) ? {} : { grant }),
      ...(next.mode === undefined || next.mode === detail.accessMode
        ? {}
        : { accessMode: next.mode }),
    };
    if (Object.keys(changes).length === 0) return;
    if (editor)
      setPreview({ draft, mode: next.mode ?? detail.accessMode, revision: detail.revision });
    const result = await agents
      .update(connection.id, {
        expectedRevision: detail.revision,
        ...changes,
      })
      .finally(() => setPreview(null));
    if (result.kind === "saved") setNote("saved");
  };
  const changeScope = (scope: AgentGrantDraft["scope"]) => {
    if (scope === current.scope) return;
    if (scope === "everything") {
      void save({ draft: { ...current, scope } });
      return;
    }
    Alert.alert(
      phoneSentence(agentSentence("agent.narrow.title", { agent: agentPart })),
      agentWords("agent.narrow.body"),
      [
        { text: agentWords("common.cancel"), style: "cancel" },
        {
          text: agentWords("agent.narrow.confirm"),
          onPress: () =>
            void save({
              // A chat always holds Tasks: limiting it keeps that (the same draft function).
              draft: draftFromGrant({ scope: "selected", tasks: false, resources: [] }, chatShape),
            }),
        },
      ],
    );
  };
  const disconnect = () =>
    Alert.alert(
      phoneSentence(agentSentence("agent.disconnect.title", { agent: agentPart })),
      agentWords("agent.disconnect.body"),
      [
        { text: agentWords("common.cancel"), style: "cancel" },
        {
          text: agentWords("agent.disconnect.confirm"),
          style: "destructive",
          onPress: () => {
            setSheet(null);
            void agents.revoke?.(connection.id);
          },
        },
      ],
    );
  // Leaves the page only once it is gone; otherwise the page says why it is not.
  const remove = () =>
    void agents.remove?.(connection.id).then((removed) => {
      if (removed) navigation.goBack();
    });
  return (
    <>
      <NativeSettingsPage
        // A refresh that failed after the page was read: only Try again works until it is read.
        sections={readGateSections(
          connectedAgentSections({
            busy,
            conflict: agents.conflict === connection.id,
            context,
            ...(editor
              ? {
                  editor: editor.sections({
                    agent: agentPart,
                    disabled: busy,
                    open: openAccess,
                    createProfile: true,
                    draft: preview?.revision === detail.revision ? preview.draft : current,
                    mode: preview?.revision === detail.revision ? preview.mode : detail.accessMode,
                    onChange: (draft) => void save({ draft }),
                    onMode: (mode) => void save({ mode }),
                  }),
                }
              : {}),
            current,
            detail,
            ...(direct
              ? {
                  // What it did reads in its one thread; Settings holds only how it connects.
                  directWork: agents.readFailed
                    ? []
                    : [
                        {
                          key: "thread",
                          title: "",
                          rows: [
                            {
                              key: "open-thread",
                              kind: "button",
                              label: agentWords("agent.activity.title"),
                              detail: `Everything ${agent} did here, in one thread`,
                              opens: true,
                              onPress: () =>
                                navigation.navigate("AgentView", { deploymentId, connectionId }),
                            },
                          ],
                        },
                      ],
                }
              : {}),
            error: agents.error,
            note,
            onDisconnect: disconnect,
            onMode: (mode) => void save({ mode }),
            onOpen: (which) => setSheet({ which, draft: current }),
            onRemove: remove,
            ...(agents.update ? { onRename: () => setRenaming(true) } : {}),
            onScope: changeScope,
            onWatch: (threadId) => navigation.navigate("Thread", { deploymentId, threadId }),
            onStop: (task) => {
              if (stopping.has(task.runId)) return;
              setStopping((current) => new Set([...current, task.runId]));
              void chatHost
                .dispatch(chatTaskStop(task, mutationIdempotencyKey("chat-stop")))
                .catch((error: unknown) => {
                  setStopping(
                    (current) => new Set([...current].filter((run) => run !== task.runId)),
                  );
                  // The Run had already ended: read the chat's list again, say nothing.
                  if (chatStopFoundRunEnded(error)) {
                    void agents.refresh?.();
                    return;
                  }
                  const words = failureWords(error, {
                    label: "stop this task",
                    done: "stopped",
                    happened: "the task was stopped",
                  });
                  if (words !== null) Alert.alert(agentWords("chat.tasks.stop"), words);
                });
            },
            stopping,
            chatTasks: chatTasks.tasks,
            onChange: (draft) => void save({ draft }),
            pending,
          }),
          {
            failed: agents.readFailed,
            retry: {
              message: agentWords("agent.readFailed"),
              onRetry: () => void agents.refresh?.(),
            },
          },
        )}
      />
      {renaming && agents.update ? (
        <RenameAgentDialog
          agents={{ update: agents.update }}
          connection={connection}
          onClose={() => setRenaming(false)}
        />
      ) : null}
      {/* No sheet over a page whose last read failed: it closes without acting. */}
      {sheet === null || agents.readFailed ? null : (
        <AgentGrantSheetPage
          context={context}
          draft={sheet.draft}
          onChange={(draft) => setSheet({ ...sheet, draft })}
          onClose={() => {
            const edited = sheet.draft;
            setSheet(null);
            void save({ draft: edited });
          }}
          onOpenDevices={() => {
            setSheet(null);
            navigation.navigate("SettingsDevices", { deploymentId: props.deploymentId });
          }}
          sheet={sheet.which}
        />
      )}
    </>
  );
}

/** The agent's page as Settings sections: pure, so each state is checked without a screen. */
export function connectedAgentSections(props: {
  readonly editor?: readonly NativeSettingsSection[];
  readonly busy: boolean;
  readonly conflict: boolean;
  readonly context: AgentGrantContext;
  /** Why the last action didn't finish, if it didn't. */
  readonly error: string | null;
  readonly current: AgentGrantDraft;
  readonly directWork?: readonly NativeSettingsSection[];
  readonly detail: ConnectedAgentDetail;
  readonly note: "saved" | "profile-failed" | null;
  readonly onDisconnect: () => void;
  readonly onMode: (mode: ThreadAccessMode) => void;
  readonly onOpen: (sheet: AgentGrantSheet) => void;
  readonly onRemove: () => void;
  /** Opens its name to be changed; left out where it can't be. */
  readonly onRename?: () => void;
  readonly onScope: (scope: AgentGrantDraft["scope"]) => void;
  /** A change made on the page itself, saved at once. */
  readonly onChange: (draft: AgentGrantDraft) => void;
  /** Opens one of a chat's tasks. */
  readonly onWatch: (threadId: string) => void;
  /** Stops the Run a chat's task is doing; one it can't stop says why. */
  readonly onStop?: (task: ChatTaskNow & { readonly runId: string }) => void;
  /** The Runs whose Stop was asked: their task reads Stopping… while it still runs them. */
  readonly stopping?: ReadonlySet<string>;
  /** A chat's recent tasks as the Home's live task updates say they are now (`chatTasksNow`). */
  readonly chatTasks?: readonly ChatTaskNow[];
  readonly pending: ConnectedAgentAction | null;
}): readonly NativeSettingsSection[] {
  const { detail } = props;
  const agent = detail.row.identity.label;
  const agentName = agentNamePart({ name: agent, who: detail.row.identity.who });
  const who = whoLines(detail.row.identity.who, { consent: false });
  // Still connected (active, paused, or a state this app doesn't know): it can be disconnected.
  const active = connectedAgentConnected(detail.row.phase);
  // A chat is a connected agent with two facts of its own: where it listens, who may speak.
  const chat = chatFacts(detail.row.connection, detail.row.phase);
  const chatTasks = chat ? (props.chatTasks ?? chat.tasks) : [];
  const disconnectRow = (): NativeSettingsRow => ({
    key: "disconnect",
    kind: "button",
    label:
      props.pending === "revoke"
        ? agentWords("agent.disconnecting")
        : phoneSentence(agentSentence("agent.disconnect", { agent: agentName })),
    destructive: true,
    disabled: props.busy,
    onPress: props.onDisconnect,
  });
  const sections: NativeSettingsSection[] = [
    ...(props.directWork ?? []),
    // Who it says it is, and where it signed in from: facts of an agent that signed in, never of
    // a chat.
    ...(chat
      ? []
      : [
          {
            key: "who",
            title: "",
            rows: [
              // The title is already its name: say only that it is verified, and never repeat it.
              ...(who.heading === agent && !who.verified
                ? []
                : [
                    {
                      key: "who",
                      kind: "text" as const,
                      label: who.verified
                        ? who.heading === agent
                          ? workWords("who.verified")
                          : phoneSentence(
                              workSentence("who.verifiedAs", { name: { name: who.heading } }),
                            )
                        : who.heading,
                      ...(detail.row.identity.who.origins.length ? {} : addressDetail(who.detail)),
                    },
                  ]),
              ...detail.row.identity.who.origins.map((origin): NativeSettingsRow => ({
                key: origin.role,
                kind: "text",
                // What the origin is (outside name quoted), then the origin under it, drawn as an address.
                label:
                  origin.name === null
                    ? origin.roleLabel
                    : phoneSentence([`${origin.roleLabel}: `, { name: origin.name }]),
                ...addressDetail(origin.origin),
              })),
            ],
          },
        ]),
    // Opensteer stopped vouching for it: said once, with the one way to act on it.
    ...(who.withdrawn !== null && active
      ? [
          {
            key: "withdrawn",
            title: "",
            rows: [
              {
                key: "withdrawn",
                kind: "status" as const,
                tone: "attention" as const,
                label: who.withdrawn.line,
              },
              disconnectRow(),
            ],
            footer: { text: who.withdrawn.detail },
          },
        ]
      : []),
    ...(!showConnectedAgentStatus(detail.row)
      ? []
      : [
          {
            key: "status",
            title: "",
            rows: [
              {
                key: "status",
                kind: "status" as const,
                tone: detail.status.tone,
                label: detail.status.labelParts
                  ? phoneSentence(detail.status.labelParts)
                  : detail.status.label,
                ...(detail.status.steps.length ? { steps: detail.status.steps } : {}),
              },
            ],
            footer: {
              text: detail.status.detailParts
                ? phoneSentence(detail.status.detailParts)
                : detail.status.detail,
            },
          },
        ]),
    // An edit that met a newer one says so on its own: what the status says (a paused chat's
    // held replies) stays.
    ...(props.conflict
      ? [{ key: "conflict", title: "", rows: [], footer: { text: agentWords("agent.conflict") } }]
      : []),
  ];
  if (chat) {
    if (chat.ended)
      sections.push({
        key: "chat-ended",
        title: "",
        rows: [{ key: "ended", kind: "text", label: chat.ended }],
      });
    if (chat.unknownReplies)
      sections.push({
        key: "chat-unknown",
        title: "",
        rows: [{ key: "unknown", kind: "status", tone: "attention", label: chat.unknownReplies }],
      });
    sections.push(
      {
        key: "chat-where",
        title: agentWords("chat.where.title"),
        rows: [{ key: "where", kind: "text", label: phoneSentence(chat.whereParts) }],
      },
      {
        key: "chat-speakers",
        title: agentWords("chat.speakers.title"),
        rows: [
          {
            key: "speakers",
            kind: "text",
            label: phoneSentence(chat.speakers.titleParts),
            detail: phoneSentence(chat.speakers.detailParts),
          },
        ],
        footer: { text: chat.fixed },
      },
      {
        key: "chat-tasks",
        title: agentWords("chat.tasks.title"),
        rows:
          chatTasks.length === 0
            ? [{ key: "none", kind: "text", label: agentWords("chat.tasks.empty") }]
            : chatTasks.flatMap((task): NativeSettingsRow[] => [
                {
                  key: task.id,
                  kind: "button",
                  label: task.title,
                  detail: agentWords(task.running ? "chat.tasks.running" : "chat.tasks.done"),
                  opens: true,
                  onPress: () => props.onWatch(task.id),
                },
                ...(active && task.running && task.runId !== null && props.onStop
                  ? [
                      {
                        key: `${task.id}-stop`,
                        kind: "button" as const,
                        label:
                          props.stopping?.has(task.runId) === true
                            ? agentWords("chat.tasks.stopping")
                            : agentWords("chat.tasks.stop"),
                        destructive: true,
                        disabled: props.busy || props.stopping?.has(task.runId) === true,
                        onPress: () => props.onStop?.({ ...task, runId: task.runId! }),
                      },
                    ]
                  : []),
              ]),
      },
    );
  }
  if (props.error !== null)
    sections.push({
      key: "error",
      title: "",
      rows: [],
      footer: { text: props.error, tone: "danger" },
    });
  if (detail.uncertain)
    sections.push({
      key: "uncertain",
      title: "",
      rows: [
        { key: "uncertain", kind: "status", tone: "attention", label: detail.uncertain.label },
      ],
      footer: {
        text: detail.uncertain.detailParts
          ? phoneSentence(detail.uncertain.detailParts)
          : detail.uncertain.detail,
      },
    });
  if (detail.legacy && detail.row.phase === "active")
    sections.push({
      key: "legacy",
      title: "",
      rows: [],
      footer: { text: agentWords("agent.legacy") },
    });
  if (detail.editable) {
    if (props.editor) sections.push(...props.editor);
    else {
      const grant = agentGrantSections({
        ...props.context,
        draft: props.current,
        mode: detail.accessMode,
        onScope: props.onScope,
        onOpen: props.onOpen,
        onChange: props.onChange,
      });
      sections.push(
        ...grant,
        agentModeSection({
          mode: detail.accessMode,
          descriptions: detail.modeDescriptions,
          options: detail.modeOptions,
          disabled: props.busy,
          onMode: props.onMode,
        }),
      );
    }
    if (props.note !== null)
      sections.push({
        key: "note",
        title: "",
        rows: [],
        footer:
          props.note === "saved"
            ? { text: phoneSentence(agentSentence("agent.saved", { agent: agentName })) }
            : { text: agentWords("consent.error.newProfile"), tone: "danger" },
      });
  }
  if (
    props.directWork === undefined ||
    (detail.activity.kind === "ready" && detail.activity.items.length)
  )
    sections.push({
      key: "activity",
      title: agentWords("agent.activity.title"),
      rows:
        detail.activity.kind === "unavailable"
          ? [{ key: "unavailable", kind: "text", label: agentWords("agent.activity.unavailable") }]
          : detail.activity.items.length === 0
            ? [{ key: "empty", kind: "text", label: agentWords("agent.activity.empty") }]
            : detail.activity.items.map((item): NativeSettingsRow => ({
                key: item.id,
                kind: "text",
                label: item.action,
                detail: `${item.outcome} · ${item.at}`,
              })),
    });
  // Its name is the person's word for it, changed in place while it is connected.
  const rename = active && props.onRename ? props.onRename : null;
  sections.push({
    key: "about",
    title: agentWords("agent.about.title"),
    rows: [
      ...(rename === null
        ? []
        : [
            {
              key: "name",
              kind: "button" as const,
              label: agentWords("agent.about.name"),
              detail: detail.row.connection.label,
              disabled: props.busy,
              opens: true,
              onPress: rename,
            },
          ]),
      ...detail.about.map((row): NativeSettingsRow => ({
        key: row.label,
        kind: "text",
        label: row.label,
        detail: phoneSentence(row.valueParts),
      })),
    ],
  });
  if (active && who.withdrawn === null)
    sections.push({ key: "end", title: "", rows: [disconnectRow()] });
  else if (detail.row.removable)
    sections.push({
      key: "end",
      title: "",
      rows: [
        {
          key: "remove",
          kind: "button",
          label:
            props.pending === "remove"
              ? agentWords("disconnect.stopped.removing")
              : agentWords("disconnect.stopped.remove"),
          disabled: props.busy,
          onPress: props.onRemove,
        },
      ],
    });
  return sections;
}
