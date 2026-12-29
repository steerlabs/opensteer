import { agentUseWords } from "@opensteer/client/access";
import { AgentDisconnectDialog } from "../../agent-disconnect-dialog.js";
import { AgentControl } from "../../agent-control.js";
import { AgentRules } from "../../access/agent.js";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import {
  agentStepParts,
  agentDestinationClaim,
  grantDevices,
  agentBrowserOptions,
  agentWords,
  agentSentence,
  chatFacts,
  chatTasksNow,
  connectedAgentConnected,
  connectedAgentDistinctions,
  connectedAgentLabelMaxLength,
  connectedAgentRoster,
  connectedAgentRosterName,
  renameConnectedAgent,
  namedAgent,
  showConnectedAgentStatus,
  connectionsRead,
  connectedAgentDetail,
  chatScreenHost,
  makeDraftProfile,
  isProfileRoomError,
  browserOnUpdate,
  chatDraftRefusal,
  draftFromGrant,
  grantFromDraft,
  sameGrant,
  shownDraft,
  type AgentGrantDraft,
  type BrowserRefusal,
  type ConnectedAgentStatus,
  type ConnectionModeDescription,
  type HostClient,
} from "@opensteer/client/host";
import type { AgentConnection } from "@opensteer/protocol";
import {
  useAgentStoppingDetail,
  useConnectedAgentRoster,
  useConnectedAgents,
  useLiveTasks,
} from "@opensteer/client/react";
import { AgentGrantSchema, type ChatGrantShape, type ThreadAccessMode } from "@opensteer/core";
import { useShell } from "../../app-shell.js";
import { Dialog } from "../../dialog.js";
import { ReadGate } from "../../read-gate.js";
import { Icon } from "../../icon.js";
import { AgentMark } from "../agent-mark.js";
import { AgentWhoLine, AgentWithdrawnNotice } from "../agent-who.js";
import { ChatFactsSection } from "./chat-facts.js";
import { agentViewPath } from "../../workspace/navigation.js";
import { useOptionalWorkspace } from "../../workspace/workspace-context.js";
import { restoreFocus } from "../../restore-focus.js";
import { SectionHeader, SettingsError, SettingsGroup, SettingsRow } from "../primitives.js";
import { SentenceText } from "../../../ui/address-text.js";
import { InlineFailure, Notice } from "../../notice.js";

/** What the person chose last, shown while it is saved. */
interface Preview {
  readonly revision: number;
  readonly draft: AgentGrantDraft;
  readonly mode: ThreadAccessMode;
}

function sentenceOrWords(description: ConnectionModeDescription): ReactNode {
  return typeof description === "string" ? description : <SentenceText parts={description} />;
}

/**
 * One connected agent: where it stands, what it can use and how freely, what it did,
 * who it says it is beside what the Home proved, and Disconnect. Each change saves as it is made,
 * against the revision it was made on.
 */
export function ConnectedAgentPage({
  client,
  connectionId,
}: {
  readonly client: HostClient;
  readonly connectionId: string;
}) {
  const shell = useShell();
  const workspace = useOptionalWorkspace();
  const navigate = useNavigate();
  const agents = useConnectedAgents(client);
  const roster = useConnectedAgentRoster(client);
  // What this page sends is what the chat parity script covers.
  const chatHost = chatScreenHost(client);
  const liveTasks = useLiveTasks(client);
  const { snapshot } = shell;
  const connection = agents.connections?.find((row) => row.id === connectionId) ?? null;
  const stoppingDetail = useAgentStoppingDetail(connection);
  // A chat's tasks as the Home's live task updates say they are now; its list is read again
  // when one of them moved past it, so a Stop names the Run that is at work.
  const chatTasks = chatTasksNow(connection?.bridge?.tasks ?? [], liveTasks);
  const refreshAgents = agents.refresh;
  useEffect(() => {
    if (chatTasks.behind !== null) void refreshAgents?.();
  }, [chatTasks.behind, refreshAgents]);
  const [preview, setPreview] = useState<Preview | null>(null);
  /** The person's last choice, which keeps a list they emptied open (`shownDraft`). */
  const [last, setLast] = useState<AgentGrantDraft | null>(null);
  const [confirming, setConfirming] = useState<"disconnect" | "narrow" | null>(null);
  const [browserRefusal, setBrowserRefusal] = useState<BrowserRefusal | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** One change at a time, also for a second press before the first one shows. */
  const saving = useRef(false);
  const status = useRef<HTMLDivElement>(null);
  const back = (
    <Link className="settings-link connected-agent__back" to="..">
      <Icon name="chevron-left" />
      Agents
    </Link>
  );
  if (!connection) {
    // Only a read answer may say it is gone: still reading, or a read that failed, says so.
    const read = connectionsRead(agents);
    if (read === "loading")
      return (
        <>
          {back}
          <p role="status">{agentWords("common.loading")}</p>
        </>
      );
    if (read === "failed")
      return (
        <>
          {back}
          <InlineFailure>
            {agentWords("agent.readFailed")}{" "}
            <button
              className="btn btn--small"
              onClick={() => void agents.refresh?.()}
              type="button"
            >
              {agentWords("common.tryAgain")}
            </button>
          </InlineFailure>
        </>
      );
    return (
      <>
        {back}
        <SectionHeader title={agentWords("agent.notFound")} />
      </>
    );
  }
  const names = { profiles: snapshot.browserProfiles, devices: grantDevices(snapshot.machines) };
  const detail = connectedAgentDetail(connection, names, { revoked: agents.revoked });
  const who = detail.row.identity.who;
  const destination = agentDestinationClaim(who);
  // A withdrawn verification offers Disconnect once, in its own notice.
  const withdrawn = detail.row.phase === "active" && who.withdrawnSince !== null;
  const agent = detail.row.identity.label;
  // A chat is a connected agent with two facts of its own: where it listens, who may speak.
  const chat = chatFacts(connection, detail.row.phase);
  // What a chat's grant may hold, as the Home says; the editor offers only that.
  const chatShape = connection.bridge?.grantShape as ChatGrantShape | undefined;
  const connected = connectedAgentConnected(detail.row.phase);
  const line =
    connected && !chat
      ? (roster?.find((item) => item.connectionId === connectionId) ??
        connectedAgentRoster({ connections: [connection], now: [] })[0])
      : undefined;
  const active = line?.state === "working" || line?.state === "asking";
  const stopped = line?.state === "stopped" && !line.connection.refused;
  const held = shownDraft(last, detail.grant, chatShape);
  const shown =
    preview?.revision === detail.revision ? preview : { draft: held, mode: detail.accessMode };
  const pending = agents.pending === connection.id ? agents.pendingAction : null;
  const busy = pending !== null || preview !== null;
  const browser = agentBrowserOptions(snapshot, browserRefusal);
  const save = async (next: Partial<Omit<Preview, "revision">>) => {
    if (!agents.update || busy || saving.current) return;
    const mode = next.mode ?? detail.accessMode;
    let draft = next.draft ?? held;
    // Nothing is created for a grant the Home would refuse: asked of the Home's own rule first.
    const refusal = chatShape ? chatDraftRefusal(chatShape, draft) : null;
    const invalid = !AgentGrantSchema.safeParse(grantFromDraft(draft)).success;
    if (refusal || invalid) {
      setSaveError(refusal?.message ?? agentWords("agent.tooLarge"));
      return;
    }
    setSaveError(null);
    saving.current = true;
    const show = (shown: AgentGrantDraft) =>
      setPreview({ revision: detail.revision, draft: shown, mode });
    show(draft);
    function noRoom() {
      if (draft.newProfile)
        setBrowserRefusal({
          runnerId: draft.newProfile.homeRunnerId,
          placements: snapshot.browserPlacements,
        });
    }
    try {
      const making = draft.scope === "selected" && draft.newProfile !== null;
      try {
        draft = await makeDraftProfile(chatHost, agent, draft);
      } catch (error) {
        if (isProfileRoomError(error)) noRoom();
        else setSaveError(agentWords("consent.error.newProfile"));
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
      if (!Object.keys(changes).length) return;
      const result = await agents.update(connection.id, {
        expectedRevision: detail.revision,
        ...changes,
      });
      if (result.kind === "failed" && result.noRoom) noRoom();
      else if (making && !newBrowser && result.kind !== "saved")
        setSaveError(agentWords("agent.profileKept"));
    } finally {
      saving.current = false;
      setPreview(null);
    }
  };
  // Taking most of what it may use away at once is asked first.
  const changeAccess = (draft: AgentGrantDraft) => {
    if (held.scope === "everything" && draft.scope === "selected") setConfirming("narrow");
    else void save({ draft });
  };
  const activity = (children: ReactNode) => (
    <Link
      className="settings-link"
      onClick={(event) => {
        if (!workspace) return;
        event.preventDefault();
        workspace.nav.openConversation(agentViewPath(connection.id));
      }}
      to={agentViewPath(connection.id)}
    >
      {children}
    </Link>
  );
  const historyRow = !chat && (
    <div className="rule-heading agent-history">
      {activity(
        <>
          {agentUseWords.activity}
          <Icon name="chevron-right" />
        </>,
      )}
    </div>
  );
  return (
    <>
      {back}
      {/* A refresh that failed after the page was read: only Try again works until it is read. */}
      <ReadGate
        failed={agents.readFailed}
        message={agentWords("agent.readFailed")}
        onRetry={() => void agents.refresh?.()}
      >
        <div className="connected-agent__header">
          <AgentMark identity={detail.row.identity} size={44} />
          <AgentName
            connection={connection}
            distinction={
              connectedAgentDistinctions(agents.connections ?? []).get(connection.id) ?? null
            }
            onRename={connected && !connection.bridge && agents.update ? agents.update : null}
          />
        </div>
        {line && (active || stopped) && (
          <div
            className={
              active
                ? "rule-heading agent-current agent-current--working"
                : "rule-heading agent-current"
            }
          >
            <span aria-live="polite">
              {active ? (
                activity(
                  <>
                    <SentenceText parts={agentStepParts(line)} quoteNames={false} />
                    <Icon name="chevron-right" />
                  </>,
                )
              ) : stoppingDetail ? (
                <>
                  {agentWords("agents.row.stopping")}
                  <span className="connected-agent__status-detail card__row-detail">
                    {stoppingDetail}
                  </span>
                </>
              ) : (
                agentWords("agent.status.stoppedUntilResume")
              )}
            </span>
            <AgentControl client={client} line={line} />
          </div>
        )}
        {chat ? null : destination ? (
          <p className="agent-who">
            <span>
              <SentenceText parts={destination} />
            </span>
          </p>
        ) : (
          <AgentWhoLine nameShown={agent !== who.heading} who={who} />
        )}
        <AgentWithdrawnNotice
          onDisconnect={withdrawn && !busy ? () => setConfirming("disconnect") : null}
          who={who}
        />
        {showConnectedAgentStatus(detail.row) ? (
          <StatusNotice notice={status} status={detail.status} />
        ) : null}
        {detail.uncertain ? (
          <Notice live>
            <span>
              <strong>{detail.uncertain.label}</strong>
              <br />
              {detail.uncertain.detailParts ? (
                <SentenceText parts={detail.uncertain.detailParts} />
              ) : (
                detail.uncertain.detail
              )}
            </span>
          </Notice>
        ) : null}
        {agents.conflict === connection.id ? (
          <Notice live>{agentWords("agent.conflict")}</Notice>
        ) : null}
        {chat ? (
          <ChatFactsSection
            client={chatHost}
            facts={chat}
            live={connected}
            tasks={chatTasks.tasks}
            onRunEnded={() => void agents.refresh?.()}
          />
        ) : null}
        {!chat && detail.editable && (
          <div className="rule-heading agent-may-use">
            <h2 className="settings-group__title">May use{stopped ? " when resumed" : ""}</h2>
            <span className="settings-footnote" role="status">
              {preview ? "Saving…" : null}
            </span>
          </div>
        )}
        <SettingsError message={saveError ?? agents.error} />
        {detail.editable ? (
          <AgentRules
            client={client}
            appearance="connected"
            activity={historyRow}
            draft={shown.draft}
            madeFor={{ id: connection.id, name: agent }}
            connectionId={connectionId}
            mode={shown.mode}
            disabled={busy}
            browser={browser}
            browserRefusal={browserRefusal}
            {...(chatShape
              ? {
                  chat: {
                    shape: chatShape,
                    modes: detail.modeOptions,
                    modeNote: sentenceOrWords(detail.modeDescriptions[shown.mode]),
                  },
                }
              : {})}
            onChange={changeAccess}
            onMode={(mode) => void save({ mode })}
          />
        ) : (
          historyRow
        )}
        <details className="agent-activity">
          <summary>
            {chat ? agentWords("agent.about.title") : agentUseWords.connectionDetails}
          </summary>
          <SettingsGroup heading={null} headingId="connected-agent-about">
            {detail.about.map((row) => (
              <SettingsRow
                key={row.label}
                title={row.label}
                action={
                  <span className="card__row-value">
                    <SentenceText parts={row.valueParts} />
                  </span>
                }
              />
            ))}
          </SettingsGroup>
        </details>
        <div className="connected-agent__end">
          {!chat && line && !stopped && !active && (
            <AgentControl client={client} line={line} quiet />
          )}
          {connected && withdrawn ? null : connected ? (
            // Its own key: "Remove from list" takes its place, and not the keyboard that was on it.
            <button
              key="disconnect"
              aria-disabled={busy}
              className="btn btn--danger"
              onClick={() => {
                if (!busy) setConfirming("disconnect");
              }}
              type="button"
            >
              {pending === "revoke" ? (
                agentWords("agent.disconnecting")
              ) : (
                <span>
                  <SentenceText
                    parts={agentSentence("agent.disconnect", { agent: { name: agent } })}
                  />
                </span>
              )}
            </button>
          ) : detail.row.removable ? (
            <button
              className="btn"
              disabled={busy}
              onClick={() =>
                // Leaves the page only once it is gone; otherwise the page says why it is not.
                void agents.remove?.(connection.id).then((removed) => {
                  if (removed) void navigate("..");
                })
              }
              type="button"
            >
              {pending === "remove"
                ? agentWords("disconnect.stopped.removing")
                : agentWords("disconnect.stopped.remove")}
            </button>
          ) : null}
        </div>
        {confirming === "disconnect" ? (
          <AgentDisconnectDialog
            agent={{ name: agent }}
            onClose={() => setConfirming(null)}
            onConfirm={() => {
              setConfirming(null);
              // Disconnected, there is nothing left to press: what it says now goes on.
              void agents
                .revoke?.(connection.id)
                .then(() => restoreFocus(null, () => status.current));
            }}
          />
        ) : null}
        {confirming === "narrow" ? (
          <Dialog
            title={
              <SentenceText
                parts={agentSentence("agent.narrow.title", { agent: { name: agent } })}
              />
            }
            onClose={() => setConfirming(null)}
            footer={
              <>
                <button
                  className="btn btn--ghost"
                  onClick={() => setConfirming(null)}
                  type="button"
                >
                  {agentWords("common.cancel")}
                </button>
                <button
                  className="btn btn--primary"
                  onClick={() => {
                    setConfirming(null);
                    // A chat always holds Tasks: limiting it keeps that.
                    void save({
                      draft: draftFromGrant(
                        { scope: "selected", tasks: false, resources: [] },
                        chatShape,
                      ),
                    });
                  }}
                  type="button"
                >
                  {agentWords("agent.narrow.confirm")}
                </button>
              </>
            }
          >
            <p>{agentWords("agent.narrow.body")}</p>
          </Dialog>
        ) : null}
      </ReadGate>
    </>
  );
}

/**
 * The agent's name, plain as in the person's own list, beside the quiet word that tells it from a
 * same-named one. Pressing it renames the connection in place: Enter or leaving the field saves,
 * Escape keeps the name it had.
 */
function AgentName({
  connection,
  distinction,
  onRename,
}: {
  readonly connection: AgentConnection;
  readonly distinction: string | null;
  readonly onRename: Parameters<typeof renameConnectedAgent>[0]["update"] | null;
}) {
  const agent = namedAgent(connection, connection.verificationWithdrawnAt);
  const name = connectedAgentRosterName(agent);
  // A name the person gave that is not already what it is called reads beside it.
  const own = connection.label.trim();
  const quiet =
    distinction ??
    (own && own.toLocaleLowerCase() !== agent.name.trim().toLocaleLowerCase() ? own : null);
  const [renaming, setRenaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const nameRef = useRef<HTMLButtonElement | null>(null);
  // Enter saves, and the field leaving with it must not save a second time.
  const settled = useRef(false);
  const finish = () => {
    setRenaming(false);
    requestAnimationFrame(() => nameRef.current?.focus());
  };
  const save = async (value: string) => {
    if (!onRename || settled.current) return;
    settled.current = true;
    setSaving(true);
    const result = await renameConnectedAgent({ update: onRename }, connection, value);
    setSaving(false);
    if (result.kind === "invalid") {
      settled.current = false;
      setError(`A name needs 1 to ${connectedAgentLabelMaxLength} characters.`);
      return;
    }
    if (result.kind === "failed") {
      settled.current = false;
      setError("Couldn’t rename it. Try again.");
      return;
    }
    setError(null);
    finish();
  };
  if (renaming && onRename)
    return (
      <div className="connected-agent__rename">
        <span className="text-input">
          <input
            aria-describedby={error ? "connected-agent-rename-error" : undefined}
            aria-invalid={error ? true : undefined}
            aria-label="Name"
            autoFocus
            defaultValue={own || agent.name}
            disabled={saving}
            maxLength={connectedAgentLabelMaxLength}
            onBlur={(event) => void save(event.currentTarget.value)}
            onFocus={(event) => event.currentTarget.select()}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void save(event.currentTarget.value);
              } else if (event.key === "Escape") {
                // Escape leaves the field, not the Settings around it.
                event.preventDefault();
                event.stopPropagation();
                settled.current = true;
                setError(null);
                finish();
              }
            }}
          />
        </span>
        {error ? (
          <div id="connected-agent-rename-error">
            <SettingsError message={error} />
          </div>
        ) : null}
      </div>
    );
  const label = (
    <>
      <SentenceText parts={name.parts} quoteNames={false} />
      {quiet ? <span className="connected-agent__distinction"> · {quiet}</span> : null}
    </>
  );
  return (
    <h1 className="settings-section__title">
      {onRename ? (
        <button
          aria-label={`Rename ${name.text}`}
          className="connected-agent__name"
          onClick={() => {
            settled.current = false;
            setError(null);
            setRenaming(true);
          }}
          ref={nameRef}
          title="Rename"
          type="button"
        >
          {label}
          <Icon className="connected-agent__pencil" name="pencil" />
        </button>
      ) : (
        label
      )}
    </h1>
  );
}

function StatusNotice({
  notice,
  status,
}: {
  readonly notice: React.Ref<HTMLDivElement>;
  readonly status: ConnectedAgentStatus;
}) {
  return (
    <div ref={notice} tabIndex={-1}>
      <Notice live>
        <span aria-hidden className={`status-dot status-dot--${dotTone(status.tone)}`} />
        <div>
          <strong className="connected-agent__status-label">
            {status.labelParts ? <SentenceText parts={status.labelParts} /> : status.label}
          </strong>
          <span className="connected-agent__status-detail">
            {status.detailParts ? <SentenceText parts={status.detailParts} /> : status.detail}
          </span>
          {status.steps.length ? (
            <ol className="connected-agent__steps">
              {status.steps.map((step) => (
                <li data-state={step.state} key={step.label}>
                  {step.state === "done" ? <Icon name="check" /> : <span aria-hidden />}
                  {step.label}
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      </Notice>
    </div>
  );
}

function dotTone(tone: ConnectedAgentStatus["tone"]): string {
  return tone === "good" ? "ok" : tone === "attention" || tone === "bad" ? "warn" : "idle";
}
