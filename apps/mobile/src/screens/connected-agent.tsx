import { useAgentEditor, type ChatRules } from "./agent-access-editor.js";
import { useOpenAccess } from "./access-settings.js";
import { whoLines } from "../thread/agent-who.js";
import { confirmAgentDisconnect } from "../ui/confirm-agent-disconnect.js";
import { failureWords } from "../ui/client-feedback.js";
import {
  agentStepParts,
  grantDevices,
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
  agentDestinationClaim,
  showConnectedAgentStatus,
  connectedAgentActivity,
  connectionsRead,
  connectedAgentDetail,
  chatScreenHost,
  makeDraftProfile,
  isProfileRoomError,
  browserOnUpdate,
  mutationIdempotencyKey,
  chatDraftRefusal,
  draftFromGrant,
  grantFromDraft,
  phoneSentence,
  sameGrant,
  shownDraft,
  type AgentGrantDraft,
  type ConnectedAgentAction,
  type ConnectedAgentDetail,
  type ChatTaskNow,
  type HostClient,
  type SentencePart,
} from "@opensteer/client/host";
import {
  useAgentStoppingDetail,
  useConnectedAgentHistory,
  useAgentView,
  useConnectedAgentRoster,
  useLiveTasks,
} from "@opensteer/client/react";
import { type ChatGrantShape, type ThreadAccessMode } from "@opensteer/core";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Alert } from "react-native";
import { readGateSections } from "./read-gate-sections.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { ExternalAgentMark } from "./external-agent-mark.js";
import { RenameAgentDialog } from "./rename-agent-dialog.js";
import { HostSettingsPage } from "./host-settings-page.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";
import { addressDetail } from "../ui/sentence-parts.js";

type Props = StaticScreenProps<{
  readonly deploymentId: string;
  readonly connectionId: string;
}>;

/** What became of the last change: saved, which its own row says, or what of it was not. */
type AgentNote = "saved" | { readonly message: string };

export function ConnectedAgentScreen({ route }: Props): ReactNode {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <ConnectedAgentController
      connectionId={route.params.connectionId}
      deploymentId={route.params.deploymentId}
      host={host}
    />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

/**
 * One connected agent. Each change saves as it is made, against the revision it was made on.
 */
export function ConnectedAgentController(props: {
  readonly connectionId: string;
  readonly deploymentId: string;
  readonly host: HostClient;
}): ReactNode {
  const { host, connectionId, deploymentId } = props;
  const navigation = useNavigation();
  const work = useAgentView(host, connectionId);
  const { agents, dock } = work;
  const roster = useConnectedAgentRoster(host);
  const line = roster?.find((row) => row.connectionId === connectionId);
  // What this screen sends is what the chat parity script covers.
  const chatHost = chatScreenHost(host);
  const connection = agents.connections?.find((row) => row.id === connectionId) ?? null;
  const stoppingDetail = useAgentStoppingDetail(connection);
  const direct = connection !== null && !connection.bridge;
  // A chat's activity stays here; a direct agent's reads in its agent view.
  const history = useConnectedAgentHistory(chatHost, connectionId);
  const activity =
    history.page && !direct ? connectedAgentActivity({ ...history.page }) : undefined;
  const liveTasks = useLiveTasks(host);
  const [note, setNote] = useState<AgentNote | null>(null);
  /** One change at a time, also for a second press before the first one shows. */
  const saving = useRef(false);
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
  const editor = useAgentEditor(host, agent ? { id: connectionId, name: agent } : undefined);
  const openAccess = useOpenAccess(deploymentId);
  /** The person's last choice, which keeps a list they emptied open (`shownDraft`). */
  const [last, setLast] = useState<AgentGrantDraft | null>(null);
  const [preview, setPreview] = useState<{
    draft: AgentGrantDraft;
    mode: ThreadAccessMode;
    revision: number;
  } | null>(null);
  if (detail === null || connection === null || agent === null || name === null)
    return (
      <HostSettingsPage
        deploymentId={deploymentId}
        host={host}
        read={connectionsRead(agents) === "read"}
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
  const busy = pending !== null || preview !== null;
  // What a chat's grant may hold, as the Home says; the editor offers only that.
  const chatShape = connection.bridge?.grantShape as ChatGrantShape | undefined;
  const chat: ChatRules | undefined = chatShape && {
    shape: chatShape,
    modes: detail.modeOptions.map((option) => ({
      ...option,
      note: drawnDescription(detail.modeDescriptions[option.mode]),
    })),
  };
  const current = shownDraft(last, detail.grant, chatShape);
  const save = async (next: {
    readonly draft?: AgentGrantDraft;
    readonly mode?: ThreadAccessMode;
  }) => {
    if (!agents.update || busy || saving.current) return;
    let draft = next.draft ?? current;
    if (!editor.valid(draft, next.mode ?? detail.accessMode, chat)) {
      Alert.alert("Couldn’t save access", agentWords("agent.tooLarge"));
      return;
    }
    setNote(null);
    // Nothing is created for a grant the Home would refuse: asked of the Home's own rule first.
    const refusal = chatShape ? chatDraftRefusal(chatShape, draft) : null;
    if (refusal) {
      Alert.alert(agentWords("chat.grant.refused"), refusal.message);
      return;
    }
    const mode = next.mode ?? detail.accessMode;
    const show = (shown: AgentGrantDraft) =>
      setPreview({ draft: shown, mode, revision: detail.revision });
    saving.current = true;
    show(draft);
    try {
      const making = draft.scope === "selected" && draft.newProfile !== null;
      try {
        draft = await makeDraftProfile(chatHost, agent, draft);
      } catch (error) {
        if (draft.newProfile && isProfileRoomError(error))
          editor.refuseBrowser(draft.newProfile.homeRunnerId);
        else setNote({ message: agentWords("consent.error.newProfile") });
        return;
      }
      const newBrowser = browserOnUpdate(draft);
      if (!newBrowser) setLast(draft);
      show(draft);
      const grant = grantFromDraft(draft);
      const changes = {
        ...(newBrowser ? { newBrowser, grant } : sameGrant(grant, detail.grant) ? {} : { grant }),
        ...(mode === detail.accessMode ? {} : { accessMode: mode }),
      };
      if (Object.keys(changes).length === 0) return;
      const result = await agents.update(connection.id, {
        expectedRevision: detail.revision,
        ...changes,
      });
      if (result.kind === "saved") setNote("saved");
      else if (result.kind === "failed" && result.noRoom && draft.newProfile)
        editor.refuseBrowser(draft.newProfile.homeRunnerId);
      else if (making)
        setNote({
          message: agentWords(newBrowser ? "consent.error.newProfile" : "agent.profileKept"),
        });
    } finally {
      saving.current = false;
      setPreview(null);
    }
  };
  const shown =
    preview?.revision === detail.revision ? preview : { draft: current, mode: detail.accessMode };
  // Taking most of what it may use away at once is asked first.
  const changeAccess = (draft: AgentGrantDraft) => {
    if (draft.scope === current.scope || draft.scope === "everything") {
      void save({ draft });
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
    confirmAgentDisconnect(agentPart, () => {
      void agents.revoke?.(connection.id);
    });
  // Leaves the page only once it is gone; otherwise the page says why it is not.
  const remove = () =>
    void agents.remove?.(connection.id).then((removed) => {
      if (removed) navigation.goBack();
    });
  return (
    <>
      <HostSettingsPage
        deploymentId={deploymentId}
        host={host}
        read={!editor.loading}
        // A refresh that failed after the page was read: only Try again works until it is read.
        sections={readGateSections(
          connectedAgentSections({
            busy,
            conflict: agents.conflict === connection.id,
            editor: editor.sections({
              agent: agentPart,
              ...(direct
                ? {
                    presentation: {
                      appearance: "connected",
                      connectionId,
                      roster,
                      stopped: dock?.state === "stopped",
                    },
                  }
                : {}),
              chat,
              disabled: busy,
              open: openAccess,
              draft: shown.draft,
              mode: shown.mode,
              saved: note === "saved",
              onChange: (draft) => changeAccess(draft),
              onMode: (mode) => void save({ mode }),
            }),
            detail,
            ...(direct
              ? {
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
                              opens: true,
                              label: agentWords("agent.activity.title"),
                              lead: (
                                <ExternalAgentMark
                                  providerId={detail.row.identity.providerId}
                                  initial={line?.agent.initial ?? detail.row.identity.initial}
                                  working={line?.state === "working"}
                                />
                              ),
                              detail:
                                line && (line.state === "working" || line.state === "asking")
                                  ? phoneSentence(agentStepParts(line), { quoteNames: false })
                                  : dock
                                    ? dock.state === "stopped" && stoppingDetail
                                      ? `${agentWords("agents.row.stopping")}\n${stoppingDetail}`
                                      : phoneSentence(dock.status.parts, {
                                          quoteNames: !dock.status.plainNames,
                                        })
                                    : "",
                              onPress: () =>
                                navigation.navigate("AgentView", { deploymentId, connectionId }),
                            },
                            ...(dock?.control?.kind !== "stop"
                              ? []
                              : [
                                  {
                                    key: dock.control.kind,
                                    kind: "button" as const,
                                    label: dock.control.word,
                                    spoken: phoneSentence(dock.control.labelParts),
                                    destructive: dock.control.kind === "stop",
                                    disabled: busy || work.controlBusy,
                                    onPress: () => void work.stop(),
                                  },
                                ]),
                          ],
                        },
                      ],
                  ...(dock?.control?.kind === "resume"
                    ? {
                        resume: {
                          key: "resume",
                          kind: "button",
                          label: dock.control.word,
                          spoken: phoneSentence(dock.control.labelParts),
                          disabled: busy || work.controlBusy,
                          onPress: () => void work.resume(),
                        },
                      }
                    : {}),
                }
              : {}),
            error: agents.error,
            note: note === "saved" ? null : note,
            onDisconnect: disconnect,
            onRemove: remove,
            ...(agents.update ? { onRename: () => setRenaming(true) } : {}),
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
    </>
  );
}

/** A mode's words as the phone draws them, a name from outside as a name. */
function drawnDescription(
  description: ConnectedAgentDetail["modeDescriptions"][ThreadAccessMode],
): string {
  return typeof description === "string" ? description : phoneSentence(description);
}

/** The agent's page as Settings sections: pure, so each state is checked without a screen. */
export function connectedAgentSections(props: {
  readonly editor: readonly NativeSettingsSection[];
  readonly busy: boolean;
  readonly conflict: boolean;
  /** Why the last action didn't finish, if it didn't. */
  readonly error: string | null;
  readonly resume?: NativeSettingsRow;
  readonly directWork?: readonly NativeSettingsSection[];
  readonly detail: ConnectedAgentDetail;
  readonly note: Exclude<AgentNote, "saved"> | null;
  readonly onDisconnect: () => void;
  readonly onRemove: () => void;
  /** Opens its name to be changed; left out where it can't be. */
  readonly onRename?: () => void;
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
  const destination = agentDestinationClaim(detail.row.identity.who);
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
      : destination
        ? [
            {
              key: "who",
              title: "",
              rows: [{ key: "who", kind: "text" as const, label: phoneSentence(destination) }],
            },
          ]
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
                        ...(detail.row.identity.who.origins.length
                          ? {}
                          : addressDetail(who.detail)),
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
  // Keep Resume away from the spot a second press on Stop would hit.
  if (props.resume) sections.push({ key: "resume", title: "", rows: [props.resume] });
  if (detail.editable) {
    sections.push(...props.editor);
    if (props.note !== null)
      sections.push({
        key: "note",
        title: "",
        rows: [],
        footer: { text: props.note.message, tone: "danger" },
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
