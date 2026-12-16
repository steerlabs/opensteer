import { AgentRules } from "../../access/agent.js";
import { useSearchParams } from "react-router";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import {
  grantDevices,
  agentBrowserOptions,
  agentHomeName,
  agentWords,
  agentSentence,
  chatFacts,
  chatTasksNow,
  connectedAgentConnected,
  connectedAgentDistinctions,
  connectedAgentLabelMaxLength,
  connectedAgentRosterName,
  renameConnectedAgent,
  namedAgent,
  showConnectedAgentStatus,
  connectionsRead,
  connectedAgentDetail,
  chatScreenHost,
  createDedicatedProfile,
  chatDraftRefusal,
  draftFromGrant,
  connectionAccessLabel,
  grantFromDraft,
  grantSummary,
  sameGrant,
  type AgentGrantDraft,
  type ConnectedAgentStatus,
  type HostClient,
} from "@opensteer/client/host";
import type { AgentConnection } from "@opensteer/protocol";
import { useConnectedAgents, useLiveTasks } from "@opensteer/client/react";
import { type ChatGrantShape, type ThreadAccessMode } from "@opensteer/core";
import { useShell } from "../../app-shell.js";
import { Dialog } from "../../dialog.js";
import { ReadGate } from "../../read-gate.js";
import { Icon } from "../../icon.js";
import { AgentGrantEditor, ConnectionModeChoices } from "../agent-grant-editor.js";
import { AgentMark } from "../agent-mark.js";
import { AgentWhoLine, AgentWithdrawnNotice } from "../agent-who.js";
import { ChatFactsSection } from "./chat-facts.js";
import { agentViewPath } from "../../workspace/navigation.js";
import { useOptionalWorkspace } from "../../workspace/workspace-context.js";
import { SectionHeader, SettingsError, SettingsGroup, SettingsRow } from "../primitives.js";
import { SentenceText } from "../../../ui/address-text.js";

interface Edit {
  readonly revision: number;
  readonly draft: AgentGrantDraft;
  readonly mode: ThreadAccessMode;
}

/**
 * One connected agent: where it stands, what it can use and how freely, what it did,
 * who it says it is beside what the Home proved, and Disconnect.
 */
export function ConnectedAgentPage({
  client,
  connectionId,
}: {
  readonly client: HostClient;
  readonly connectionId: string;
}) {
  const shell = useShell();
  const [search] = useSearchParams();
  const workspace = useOptionalWorkspace();
  const navigate = useNavigate();
  const agents = useConnectedAgents(client);
  // What this page sends is what the chat parity script covers.
  const chatHost = chatScreenHost(client);
  const liveTasks = useLiveTasks(client);
  const { snapshot } = shell;
  const connection = agents.connections?.find((row) => row.id === connectionId) ?? null;
  // A chat's tasks as the Home's live task updates say they are now; its list is read again
  // when one of them moved past it, so a Stop names the Run that is at work.
  const chatTasks = chatTasksNow(connection?.bridge?.tasks ?? [], liveTasks);
  const refreshAgents = agents.refresh;
  useEffect(() => {
    if (chatTasks.behind !== null) void refreshAgents?.();
  }, [chatTasks.behind, refreshAgents]);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [confirming, setConfirming] = useState<"disconnect" | "narrow" | null>(null);
  const [saved, setSaved] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // What it can use and how freely read as one line each until the person asks to change them.
  const [rulesReady, setRulesReady] = useState(false);
  const [editingAccess, setEditingAccess] = useState(false);
  const back = (
    <Link className="settings-link connected-agent__back" to="..">
      <Icon name="chevron-left" />
      {agentWords("agent.back")}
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
          <p className="notice notice--error" role="alert">
            {agentWords("agent.readFailed")}{" "}
            <button
              className="btn btn--small"
              onClick={() => void agents.refresh?.()}
              type="button"
            >
              {agentWords("common.tryAgain")}
            </button>
          </p>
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
  const detail = connectedAgentDetail(connection, names, {
    revoked: agents.revoked,
    grantsAvailable: agents.grantsAvailable,
  });
  const who = detail.row.identity.who;
  // A withdrawn verification offers Disconnect once, in its own notice.
  const withdrawn = detail.row.phase === "active" && who.withdrawnSince !== null;
  const agent = detail.row.identity.label;
  // A chat is a connected agent with two facts of its own: where it listens, who may speak.
  const chat = chatFacts(connection, detail.row.phase);
  // What a chat's grant may hold, as the Home says; the editor offers only that.
  const rules = client.accessRulesAvailable?.() && !connection.bridge;
  const chatShape = connection.bridge?.grantShape as ChatGrantShape | undefined;
  const connected = connectedAgentConnected(detail.row.phase);
  // An edit belongs to the revision it was made against; a newer one shows what is set now.
  const current = edit && edit.revision === detail.revision ? edit : null;
  const draft = current?.draft ?? draftFromGrant(detail.grant, chatShape);
  const mode = current?.mode ?? detail.accessMode;
  const dirty =
    current !== null &&
    (current.mode !== detail.accessMode ||
      current.draft.newProfile !== null ||
      !sameGrant(grantFromDraft(current.draft), detail.grant));
  const pending = agents.pending === connection.id ? agents.pendingAction : null;
  const busy = pending !== null || creating;
  const browser = agentBrowserOptions(snapshot);
  const change = (next: Partial<Omit<Edit, "revision">>) => {
    setSaved(false);
    setEdit({ revision: detail.revision, draft: next.draft ?? draft, mode: next.mode ?? mode });
  };
  const save = async () => {
    if (!current || !agents.update) return;
    let draftToSave = current.draft;
    let created: string | undefined;
    // Nothing is created for a grant the Home would refuse: asked of the Home's own rule first.
    const refusal = chatShape ? chatDraftRefusal(chatShape, draftToSave) : null;
    if (refusal) {
      setProfileError(refusal.message);
      return;
    }
    if (draftToSave.scope === "selected" && draftToSave.newProfile) {
      setCreating(true);
      setProfileError(null);
      try {
        created = await createDedicatedProfile(chatHost, {
          name: agent,
          homeRunnerId: draftToSave.newProfile.homeRunnerId,
        });
      } catch {
        setProfileError(agentWords("consent.error.newProfile"));
        return;
      } finally {
        setCreating(false);
      }
      draftToSave = { ...draftToSave, newProfile: null };
    }
    const grant = grantFromDraft(draftToSave, created);
    const result = await agents.update(connection.id, {
      expectedRevision: detail.revision,
      ...(sameGrant(grant, detail.grant) ? {} : { grant }),
      ...(current.mode === detail.accessMode ? {} : { accessMode: current.mode }),
    });
    if (result.kind === "saved") {
      setEdit(null);
      setSaved(true);
      setEditingAccess(false);
    } else if (result.kind === "conflict" || result.kind === "gone") setEdit(null);
  };
  const requestSave = () => {
    if (detail.grant.scope === "everything" && draft.scope === "selected") setConfirming("narrow");
    else void save();
  };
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
        {chat ? null : <AgentWhoLine nameShown={agent !== who.heading} who={who} />}
        <AgentWithdrawnNotice
          onDisconnect={withdrawn && !busy ? () => setConfirming("disconnect") : null}
          who={who}
        />
        {showConnectedAgentStatus(detail.row) ? <StatusNotice status={detail.status} /> : null}
        {detail.uncertain ? (
          <p className="notice connected-agent__uncertain" role="alert">
            <Icon name="alert-circle" />
            <span>
              <strong>{detail.uncertain.label}</strong>
              <br />
              {detail.uncertain.detailParts ? (
                <SentenceText parts={detail.uncertain.detailParts} />
              ) : (
                detail.uncertain.detail
              )}
            </span>
          </p>
        ) : null}
        {agents.conflict === connection.id ? (
          <p className="notice" role="status">
            {agentWords("agent.conflict")}
          </p>
        ) : null}
        {detail.legacy && detail.row.phase === "active" ? (
          <p className="notice" role="note">
            {agentWords("agent.legacy")}
          </p>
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
        {chat ? null : (
          <SettingsGroup heading={null} headingId="connected-agent-view">
            <SettingsRow
              title="Activity"
              detail={`Everything ${agent} did here, what it asks, and Stop or Resume.`}
              action={
                <Link
                  className="btn btn--small"
                  onClick={(event) => {
                    // Its view opens in the workspace beneath Settings, keeping its place.
                    if (!workspace) return;
                    event.preventDefault();
                    workspace.nav.openConversation(agentViewPath(connection.id));
                  }}
                  to={agentViewPath(connection.id)}
                >
                  Open
                </Link>
              }
            />
          </SettingsGroup>
        )}
        {detail.editable && !rules && !(editingAccess || dirty || profileError !== null) ? (
          <SettingsGroup heading={null} headingId="connected-agent-access">
            <SettingsRow
              title={agentWords("agent.canUse.title")}
              detail={grantSummary(detail.grant, names)}
              action={
                <button
                  aria-label={`${agentWords("agent.access.edit")} ${agentWords("agent.canUse.title")}`}
                  className="btn btn--small"
                  disabled={busy}
                  onClick={() => setEditingAccess(true)}
                  type="button"
                >
                  {agentWords("agent.access.edit")}
                </button>
              }
            />
            <SettingsRow
              title={agentWords("agent.access.safety")}
              detail={connectionAccessLabel(detail.accessMode)}
              action={
                <button
                  aria-label={`${agentWords("agent.access.edit")} ${agentWords("agent.access.safety")}`}
                  className="btn btn--small"
                  disabled={busy}
                  onClick={() => setEditingAccess(true)}
                  type="button"
                >
                  {agentWords("agent.access.edit")}
                </button>
              }
            />
          </SettingsGroup>
        ) : null}
        {detail.editable && saved && !(editingAccess || dirty) ? (
          <p className="settings-footnote" role="status">
            <SentenceText parts={agentSentence("agent.saved", { agent: { name: agent } })} />
          </p>
        ) : null}
        {detail.editable && (rules || editingAccess || dirty || profileError !== null) ? (
          <>
            {rules ? (
              <AgentRules
                onReady={setRulesReady}
                client={client}
                draft={draft}
                mode={mode}
                disabled={busy}
                browser={browser}
                initialPlugin={search.get("plugin")}
                onChange={(next) => change({ draft: next })}
                onMode={(next) => change({ mode: next })}
              />
            ) : (
              <>
                <AgentGrantEditor
                  chat={chatShape}
                  agent={{ name: agent }}
                  browser={browser}
                  client={client}
                  disabled={busy}
                  draft={draft}
                  home={agentHomeName(snapshot)}
                  onChange={(next) => change({ draft: next })}
                />
                <ConnectionModeChoices
                  descriptions={detail.modeDescriptions}
                  disabled={busy}
                  mode={mode}
                  onChange={(next) => change({ mode: next })}
                  options={detail.modeOptions}
                  showSettingsNote={draft.scope === "everything"}
                />
              </>
            )}
            {!rules || dirty ? (
              <div className="form-actions">
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    setEdit(null);
                    setProfileError(null);
                    setEditingAccess(false);
                  }}
                  type="button"
                >
                  {agentWords("common.cancel")}
                </button>
                <button
                  className="btn btn--primary"
                  disabled={busy || !dirty || (rules && !rulesReady)}
                  onClick={requestSave}
                  type="button"
                >
                  {pending === "update" || creating
                    ? agentWords("common.saving")
                    : agentWords("common.save")}
                </button>
              </div>
            ) : null}
            <SettingsError message={profileError} />
          </>
        ) : null}
        <SettingsGroup heading={agentWords("agent.about.title")} headingId="connected-agent-about">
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
        <SettingsError message={agents.error} />
        <div className="connected-agent__end">
          {connected && withdrawn ? null : connected ? (
            <button
              className="btn btn--danger"
              disabled={busy}
              onClick={() => setConfirming("disconnect")}
              type="button"
            >
              {pending === "revoke" ? (
                agentWords("agent.disconnecting")
              ) : (
                <SentenceText
                  parts={agentSentence("agent.disconnect", { agent: { name: agent } })}
                />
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
          <Dialog
            title={
              <SentenceText
                parts={agentSentence("agent.disconnect.title", { agent: { name: agent } })}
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
                  className="btn btn--danger"
                  onClick={() => {
                    setConfirming(null);
                    setEdit(null);
                    void agents.revoke?.(connection.id);
                  }}
                  type="button"
                >
                  {agentWords("agent.disconnect.confirm")}
                </button>
              </>
            }
          >
            <p>{agentWords("agent.disconnect.body")}</p>
          </Dialog>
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
                    void save();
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

function StatusNotice({ status }: { readonly status: ConnectedAgentStatus }) {
  return (
    <div className="notice connected-agent__status" role="status">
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
    </div>
  );
}

function dotTone(tone: ConnectedAgentStatus["tone"]): string {
  return tone === "good" ? "ok" : tone === "attention" || tone === "bad" ? "warn" : "idle";
}
