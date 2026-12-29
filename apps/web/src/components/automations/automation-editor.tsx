import { useWorkspaceView } from "../workspace/workspace-view.js";
import { act, failureWords } from "../use-action.js";
import { useReturn } from "../use-return.js";
import { useSettingsOpen } from "../workspace/navigation.js";
import { useMemo, useState, useSyncExternalStore, type FormEvent } from "react";
import { useParams } from "react-router";
import {
  conversationName,
  mutationIdempotencyKey,
  schedulesClient,
  type ThreadSummary,
  type TriggerDetail,
} from "@opensteer/client/host";
import { cronSaveReason } from "@opensteer/triggers/bounds";
import { TRIGGER_SCRIPT_UPDATE_REASON, type TriggerSource } from "@opensteer/triggers/models";
import type { AutomationScript } from "@opensteer/triggers/script";
import { useShell } from "../app-shell.js";
import { Icon } from "../icon.js";
import { LoadingRows } from "../loading-rows.js";
import { PageHeader, PageTopbar } from "../page-header.js";
import { automationPath } from "../../ui-utils.js";
import { describeRepeating } from "@opensteer/client/host";
import { AreaLink, useAreaNavigate } from "../workspace/area-link.js";
import { InlineFailure, Notice } from "../notice.js";

interface Draft {
  anchorThreadId: string;
  at: string;
  expression: string;
  interpreterArgs: readonly string[];
  kind: "schedule" | "webhook" | "watch";
  name: string;
  scheduleKind: "at" | "cron";
  source: string;
  timezone: string;
}

/**
 * Routed page for changing an automation's program by hand, at
 * `/automations/:triggerId/edit`. Most people never come here; they ask their agent in a task.
 */
export function AutomationEditorPage() {
  const { triggerId = "" } = useParams();
  const { hostClient, openMobileNavigation } = useShell();
  // The automation page's own read: it waits through an outage and reloads on recovery.
  const resource = useMemo(
    () => schedulesClient(hostClient).detail(triggerId),
    [hostClient, triggerId],
  );
  const state = useSyncExternalStore(resource.subscribe, resource.getSnapshot);
  const editing = state.data?.definition ?? null;
  useWorkspaceView(editing && { screen: "automation-editor", focusedId: editing.trigger.id });
  const loadError = editing ? null : state.error;
  const archived = editing?.trigger.status === "archived";
  const navigate = useAreaNavigate();
  const onSaved = useReturn(useSettingsOpen() ? null : triggerId, () =>
    navigate(automationPath(triggerId)),
  );
  const [held, setHeld] = useState<TriggerDetail | null>(null);
  if (held && (held.trigger.id !== triggerId || archived)) setHeld(null);
  const heldBase = held && editing && held.trigger.id === editing.trigger.id ? held : null;
  const base = heldBase ?? editing;
  const stale = base !== null && editing !== null && editing.revision.id !== base.revision.id;
  const markDirty = () => {
    if (base) setHeld((current) => (current?.trigger.id === base.trigger.id ? current : base));
  };
  const finishSave = () => {
    setHeld(null);
    onSaved();
  };

  const back = (
    <AreaLink className="page__back" to={automationPath(triggerId)}>
      <Icon name="arrow-left" />
      {editing?.trigger.name ?? "Automation"}
    </AreaLink>
  );
  return (
    <div className="page">
      <PageTopbar onOpenNavigation={openMobileNavigation} title="Edit code" />
      <div className="page__inner">
        <PageHeader
          back={back}
          description={
            archived
              ? "You can’t edit the code of an archived automation."
              : "Changes apply from its next run."
          }
          title="Edit code"
        />
        {loadError ? (
          <InlineFailure>
            <span>{loadError}</span>
            <button
              className="btn btn--small"
              onClick={() => void resource.refresh().catch(() => undefined)}
              type="button"
            >
              Try again
            </button>
          </InlineFailure>
        ) : null}
        {!editing && !loadError ? (
          <div className="automations-list">
            <LoadingRows label="Loading automation" />
          </div>
        ) : null}
        {base && !archived ? (
          <EditorForm
            editing={base}
            key={base.revision.id}
            onDirty={markDirty}
            onSaved={finishSave}
            stale={stale}
          />
        ) : null}
      </div>
    </div>
  );
}

function EditorForm({
  editing,
  onDirty,
  onSaved,
  stale,
}: {
  readonly editing: TriggerDetail;
  readonly onDirty: () => void;
  readonly onSaved: () => void;
  readonly stale: boolean;
}) {
  const { hostClient, snapshot } = useShell();
  const [initial] = useState<Draft>(() => draftFrom(editing));
  const [draft, setDraft] = useState<Draft>(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cronError =
    draft.kind === "schedule" &&
    draft.scheduleKind === "cron" &&
    (initial.scheduleKind !== "cron" ||
      draft.expression.trim() !== initial.expression ||
      draft.timezone.trim() !== initial.timezone)
      ? cronSaveReason(draft.expression.trim())
      : null;
  const set = <Key extends keyof Draft>(key: Key, value: Draft[Key]) => {
    onDirty();
    if (error && error === cronError) setError(null);
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (cronError) {
      setError(cronError);
      return;
    }
    setPending(true);
    setError(null);
    try {
      const interpreterArgs = draft.interpreterArgs.filter((arg) => arg.trim().length > 0);
      const script: AutomationScript = {
        interpreter: interpreterArgs.length > 0 ? interpreterArgs : null,
        text: draft.source,
      };
      const source = sourceFrom(draft, editing);
      const sourceUnchanged =
        JSON.stringify(source) === JSON.stringify(sourceFrom(initial, editing));
      await act(
        hostClient,
        { label: "save this automation", done: "saved", happened: "this automation was saved" },
        () =>
          hostClient.dispatch({
            idempotencyKey: mutationIdempotencyKey(`trigger-update:${editing.trigger.id}`),
            input: {
              expectedRevisionId: editing.revision.id,
              name: draft.name.trim(),
              script,
              ...(sourceUnchanged ? {} : { source }),
            },
            triggerId: editing.trigger.id,
            type: "trigger.update",
          }),
      );
      onSaved();
    } catch (reason) {
      setError(failureWords(reason));
    } finally {
      setPending(false);
    }
  };

  const conversations = snapshot.threads.filter(({ id }) => id === editing.trigger.anchorThreadId);
  return (
    <form className="section" onSubmit={(event) => void save(event)}>
      {stale && !pending ? (
        <Notice>
          This automation was changed since you began. Copy your code, then open it again to save.
        </Notice>
      ) : null}
      <div className="card">
        <div className="card__form">
          <label className="field">
            <span className="field__label">Name</span>
            <input
              className="text-input"
              maxLength={160}
              onChange={(event) => set("name", event.target.value)}
              placeholder="Reminder: buy groceries"
              required
              value={draft.name}
            />
          </label>
          <label className="field">
            <span className="field__label">Conversation</span>
            <select className="select-input" disabled value={draft.anchorThreadId}>
              {conversations.length === 0 ? (
                <option value={editing.trigger.anchorThreadId}>{editing.anchorThreadTitle}</option>
              ) : null}
              {conversations.map((thread) => (
                <option key={thread.id} value={thread.id}>
                  {conversationLabel(thread)}
                </option>
              ))}
            </select>
            <span className="field__hint">
              It runs on this conversation’s computer and talks to you there.
            </span>
          </label>
          <label className="field">
            <span className="field__label">Runs</span>
            <select className="select-input" disabled value={draft.kind}>
              <option value="schedule">On a schedule</option>
              <option value="webhook">When its webhook is called</option>
              <option value="watch">Continuously, watching for changes</option>
            </select>
          </label>
          {draft.kind === "schedule" ? (
            <ScheduleFields cronError={cronError} draft={draft} set={set} />
          ) : draft.kind === "webhook" ? null : (
            <p className="field__hint">
              The script keeps running on the conversation’s computer until paused or stopped.
            </p>
          )}
          <fieldset className="field">
            <legend className="field__label">Interpreter (optional, defaults to Node.js)</legend>
            {draft.interpreterArgs.map((arg, index) => (
              <div key={index} style={{ display: "flex", gap: "0.5rem" }}>
                <input
                  aria-label={
                    index === 0 ? "Interpreter executable" : `Interpreter argument ${index}`
                  }
                  className="text-input"
                  onChange={(event) => {
                    const next = [...draft.interpreterArgs];
                    next[index] = event.target.value;
                    set("interpreterArgs", next);
                  }}
                  placeholder={index === 0 ? "python3 or /Applications/My App/python3" : "e.g. -u"}
                  value={arg}
                />
                {index > 0 ? (
                  <button
                    className="btn btn--small"
                    onClick={() =>
                      set(
                        "interpreterArgs",
                        draft.interpreterArgs.filter((_, i) => i !== index),
                      )
                    }
                    type="button"
                  >
                    Remove
                  </button>
                ) : null}
              </div>
            ))}
            <div>
              <button
                className="btn btn--small"
                onClick={() => set("interpreterArgs", [...draft.interpreterArgs, ""])}
                type="button"
              >
                Add argument
              </button>
            </div>
          </fieldset>
          {editing.revision.script === null ? (
            <div className="field">
              <Notice>{TRIGGER_SCRIPT_UPDATE_REASON}</Notice>
              {editing.revision.legacySource ? (
                <>
                  <span className="field__label">Previous code (read-only)</span>
                  <pre className="automation-advanced__code">{editing.revision.legacySource}</pre>
                </>
              ) : null}
            </div>
          ) : null}
          <label className="field">
            <span className="field__label">Script</span>
            <textarea
              className="code-editor"
              onChange={(event) => set("source", event.target.value)}
              required
              spellCheck={false}
              value={draft.source}
            />
          </label>
        </div>
      </div>
      {error ? (
        <InlineFailure>
          <span>{error}</span>
        </InlineFailure>
      ) : null}
      <div className="form-actions">
        <AreaLink className="btn" to={automationPath(editing.trigger.id)}>
          Cancel
        </AreaLink>
        <button className="btn btn--primary" disabled={pending} type="submit">
          {pending ? "Saving…" : "Save changes"}
        </button>
      </div>
    </form>
  );
}

function ScheduleFields({
  cronError,
  draft,
  set,
}: {
  readonly cronError: string | null;
  readonly draft: Draft;
  readonly set: <Key extends keyof Draft>(key: Key, value: Draft[Key]) => void;
}) {
  return (
    <>
      <label className="field">
        <span className="field__label">Schedule</span>
        <select
          className="select-input"
          onChange={(event) => set("scheduleKind", event.target.value as Draft["scheduleKind"])}
          value={draft.scheduleKind}
        >
          <option value="at">Once, at a set time</option>
          <option value="cron">Repeating</option>
        </select>
      </label>
      {draft.scheduleKind === "at" ? (
        <label className="field">
          <span className="field__label">Time</span>
          <input
            className="text-input"
            onChange={(event) => set("at", event.target.value)}
            required
            type="datetime-local"
            value={draft.at}
          />
        </label>
      ) : (
        <>
          <label className="field">
            <span className="field__label">Cron expression</span>
            <input
              aria-invalid={cronError !== null}
              className="text-input"
              onChange={(event) => set("expression", event.target.value)}
              placeholder="0 9 * * 1-5"
              required
              spellCheck={false}
              value={draft.expression}
            />
            <span aria-live="polite" className="field__hint">
              {cronError ??
                (draft.expression.trim()
                  ? describeRepeating({
                      expression: draft.expression.trim(),
                      kind: "cron",
                      timezone: draft.timezone.trim() || browserTimeZone(),
                    })
                  : "Minute, hour, day of month, month and day of week.")}
            </span>
          </label>
          <label className="field">
            <span className="field__label">Time zone</span>
            <input
              className="text-input"
              onChange={(event) => set("timezone", event.target.value)}
              required
              spellCheck={false}
              value={draft.timezone}
            />
          </label>
        </>
      )}
    </>
  );
}

function conversationLabel(thread: ThreadSummary): string {
  return conversationName(thread.title);
}

function sourceFrom(draft: Draft, editing: TriggerDetail): TriggerSource {
  if (draft.kind === "webhook") return { kind: "webhook" };
  if (draft.kind === "watch") return { kind: "watch" };
  // A schedule's payload is not editable here; editing keeps what it carried.
  const previous =
    editing.revision.source.kind === "schedule" ? editing.revision.source.schedule : null;
  const payload = previous?.payload === undefined ? {} : { payload: previous.payload };
  if (draft.scheduleKind === "at") {
    return {
      kind: "schedule",
      schedule: { at: new Date(draft.at).toISOString(), kind: "at", ...payload },
    };
  }
  return {
    kind: "schedule",
    schedule: {
      expression: draft.expression.trim(),
      kind: "cron",
      timezone: draft.timezone.trim(),
      ...payload,
    },
  };
}

function draftFrom(detail: TriggerDetail): Draft {
  const schedule =
    detail.revision.source.kind === "schedule" ? detail.revision.source.schedule : null;
  return {
    anchorThreadId: detail.trigger.anchorThreadId,
    at: schedule?.kind === "at" ? toLocalDateTime(schedule.at) : defaultAt(),
    expression: schedule?.kind === "cron" ? schedule.expression : "0 9 * * *",
    interpreterArgs: detail.revision.script?.interpreter?.length
      ? [...detail.revision.script.interpreter]
      : [""],
    kind: detail.trigger.kind,
    name: detail.trigger.name,
    scheduleKind: schedule?.kind ?? "cron",
    source: detail.revision.script?.text ?? "",
    timezone: schedule?.kind === "cron" ? schedule.timezone : browserTimeZone(),
  };
}

function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function defaultAt(): string {
  return toLocalDateTime(new Date(Date.now() + 60 * 60 * 1_000).toISOString());
}

function toLocalDateTime(value: string): string {
  const date = new Date(value);
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return shifted.toISOString().slice(0, 16);
}
