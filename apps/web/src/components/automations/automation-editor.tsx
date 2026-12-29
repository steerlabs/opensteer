import { useWorkspaceView } from "../workspace/workspace-view.js";
import { act, failureWords } from "../use-action.js";
import { useReturn } from "../use-return.js";
import { useSettingsOpen } from "../workspace/navigation.js";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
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
import { automationPath, useMinuteClock } from "../../ui-utils.js";
import { describeRepeating } from "@opensteer/client/host";
import { AreaLink, useAreaNavigate } from "../workspace/area-link.js";
import { InlineFailure, Notice } from "../notice.js";

interface Draft {
  anchorThreadId: string;
  atAnchor: string;
  atEdit: TimeEdit | null;
  expression: string;
  interpreterArgs: readonly string[];
  kind: "schedule" | "webhook" | "watch";
  name: string;
  scheduleKind: "at" | "cron";
  source: string;
  timezone: string | null;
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
  useMinuteClock();
  const [draft, setDraft] = useState<Draft>(() => draftFrom(editing));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const activeZone = browserTimeZone();
  const renderedZoneRef = useRef(activeZone);
  useEffect(() => {
    renderedZoneRef.current = activeZone;
  }, [activeZone]);
  const originalSchedule =
    editing.revision.source.kind === "schedule" ? editing.revision.source.schedule : null;
  const originalAt = originalSchedule?.kind === "at" ? originalSchedule.at : null;
  const effectiveCronZone = (draft.timezone ?? activeZone).trim();
  const cronError =
    draft.kind === "schedule" &&
    draft.scheduleKind === "cron" &&
    (originalSchedule?.kind !== "cron" ||
      draft.expression.trim() !== originalSchedule.expression ||
      effectiveCronZone !== originalSchedule.timezone)
      ? cronSaveReason(draft.expression.trim())
      : null;

  const set = <Key extends keyof Draft>(key: Key, value: Draft[Key]) => {
    onDirty();
    if ((error && error === cronError) || key === "scheduleKind") setError(null);
    setDraft((current) => {
      if (
        key === "scheduleKind" &&
        value === "at" &&
        current.atEdit === null &&
        originalAt === null
      ) {
        return { ...current, atAnchor: defaultAtIso(), scheduleKind: "at" };
      }
      if (key === "scheduleKind" && value === "cron" && current.timezone === null) {
        return { ...current, scheduleKind: "cron", timezone: renderedZoneRef.current };
      }
      return { ...current, [key]: value };
    });
  };

  const setAt = (value: string) => {
    const shownZone = renderedZoneRef.current;
    onDirty();
    setError(null);
    setDraft((current) => {
      if (value.trim() === "") return { ...current, atEdit: { value, zone: shownZone } };
      const zone =
        current.atEdit !== null &&
        current.atEdit.value.trim() !== "" &&
        current.atEdit.zone !== shownZone
          ? current.atEdit.zone
          : shownZone;
      return { ...current, atEdit: { value, zone } };
    });
  };

  const convertAtToCurrentZone = () => {
    setError(null);
    setDraft((current) => {
      if (!current.atEdit) return current;
      const converted = convertLocalDateTime(current.atEdit, browserTimeZone());
      if (converted === null) return current;
      return { ...current, atEdit: converted };
    });
  };

  const keepAtInCurrentZone = () => {
    setError(null);
    setDraft((current) => {
      if (!current.atEdit) return current;
      return { ...current, atEdit: { value: current.atEdit.value, zone: browserTimeZone() } };
    });
  };

  const resetAt = () => {
    if (originalAt === null) return;
    setError(null);
    setDraft((current) => ({ ...current, atAnchor: originalAt, atEdit: null }));
  };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (cronError) {
      setError(cronError);
      return;
    }
    const submitZone = browserTimeZone();
    if (
      draft.kind === "schedule" &&
      draft.scheduleKind === "at" &&
      draft.atEdit !== null &&
      draft.atEdit.value.trim() !== "" &&
      draft.atEdit.zone !== submitZone
    ) {
      setError(zoneChangeMessage(draft.atEdit.zone, submitZone));
      return;
    }
    const source = sourceFrom(draft, editing, submitZone);
    if (source === null) {
      setError("Choose a date and time.");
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
      const sourceUnchanged = sameSource(source, editing.revision.source);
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
            <ScheduleFields
              activeZone={activeZone}
              canResetAt={originalAt !== null}
              cronError={cronError}
              draft={draft}
              onAtChange={setAt}
              onConvertAt={convertAtToCurrentZone}
              onKeepAt={keepAtInCurrentZone}
              onResetAt={resetAt}
              pending={pending}
              set={set}
            />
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
  activeZone,
  canResetAt,
  cronError,
  draft,
  onAtChange,
  onConvertAt,
  onKeepAt,
  onResetAt,
  pending,
  set,
}: {
  readonly activeZone: string;
  readonly canResetAt: boolean;
  readonly cronError: string | null;
  readonly draft: Draft;
  readonly onAtChange: (value: string) => void;
  readonly onConvertAt: () => void;
  readonly onKeepAt: () => void;
  readonly onResetAt: () => void;
  readonly pending: boolean;
  readonly set: <Key extends keyof Draft>(key: Key, value: Draft[Key]) => void;
}) {
  const atValue = draft.atEdit ? draft.atEdit.value : toLocalDateTime(draft.atAnchor);
  const mismatchedAt =
    draft.atEdit !== null && draft.atEdit.value.trim() !== "" && draft.atEdit.zone !== activeZone
      ? draft.atEdit
      : null;
  const activeZoneLabel = timeZoneLabel(activeZone);
  const fromZoneLabel = mismatchedAt
    ? distinctZoneLabel(mismatchedAt.zone, activeZone)
    : activeZoneLabel;
  const toZoneLabel = mismatchedAt
    ? distinctZoneLabel(activeZone, mismatchedAt.zone)
    : activeZoneLabel;
  const convertedAt = mismatchedAt ? convertLocalDateTime(mismatchedAt, activeZone) : null;
  const cronZone = draft.timezone ?? activeZone;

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
        <>
          <label className="field">
            <span className="field__label">Time</span>
            <input
              className="text-input"
              onChange={(event) => onAtChange(event.target.value)}
              required
              type="datetime-local"
              value={atValue}
            />
            <span className="field__hint">
              {mismatchedAt
                ? `Typed in ${fromZoneLabel}; now in ${toZoneLabel}`
                : `In ${activeZoneLabel}`}
            </span>
          </label>
          {mismatchedAt ? (
            <Notice live>
              <span>{zoneChangeMessage(mismatchedAt.zone, activeZone)}</span>
              <div className="automation-time__actions">
                {convertedAt !== null ? (
                  <button
                    className="btn btn--small btn--ghost"
                    disabled={pending}
                    onClick={onConvertAt}
                    type="button"
                  >
                    Convert to {toZoneLabel}
                  </button>
                ) : null}
                <button
                  className="btn btn--small btn--ghost"
                  disabled={pending}
                  onClick={onKeepAt}
                  type="button"
                >
                  Keep as {toZoneLabel}
                </button>
                {canResetAt ? (
                  <button
                    className="btn btn--small btn--ghost"
                    disabled={pending}
                    onClick={onResetAt}
                    type="button"
                  >
                    Reset time
                  </button>
                ) : null}
              </div>
            </Notice>
          ) : null}
        </>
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
                      timezone: cronZone.trim() || activeZone,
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
              value={cronZone}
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

function sourceFrom(
  draft: Draft,
  editing: TriggerDetail,
  fallbackTimeZone: string,
): TriggerSource | null {
  if (draft.kind === "webhook") return { kind: "webhook" };
  if (draft.kind === "watch") return { kind: "watch" };
  // A schedule's payload is not editable here; editing keeps what it carried.
  const previous =
    editing.revision.source.kind === "schedule" ? editing.revision.source.schedule : null;
  const payload = previous?.payload === undefined ? {} : { payload: previous.payload };
  if (draft.scheduleKind === "at") {
    const at =
      draft.atEdit === null
        ? draft.atAnchor
        : (draft.atEdit.instant ?? parseLocalDateTimeToIso(draft.atEdit.value));
    if (at === null) return null;
    return {
      kind: "schedule",
      schedule: { at, kind: "at", ...payload },
    };
  }
  return {
    kind: "schedule",
    schedule: {
      expression: draft.expression.trim(),
      kind: "cron",
      timezone: (draft.timezone ?? fallbackTimeZone).trim(),
      ...payload,
    },
  };
}

function sameSource(left: TriggerSource, right: TriggerSource): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind !== "schedule" || right.kind !== "schedule") return true;
  if (left.schedule.kind !== right.schedule.kind) return false;
  if (left.schedule.kind === "at" && right.schedule.kind === "at") {
    return left.schedule.at === right.schedule.at;
  }
  if (left.schedule.kind === "cron" && right.schedule.kind === "cron") {
    return (
      left.schedule.expression === right.schedule.expression &&
      left.schedule.timezone === right.schedule.timezone
    );
  }
  return false;
}

function draftFrom(detail: TriggerDetail): Draft {
  const schedule =
    detail.revision.source.kind === "schedule" ? detail.revision.source.schedule : null;
  return {
    anchorThreadId: detail.trigger.anchorThreadId,
    atAnchor: schedule?.kind === "at" ? schedule.at : defaultAtIso(),
    atEdit: null,
    expression: schedule?.kind === "cron" ? schedule.expression : "0 9 * * *",
    interpreterArgs: detail.revision.script?.interpreter?.length
      ? [...detail.revision.script.interpreter]
      : [""],
    kind: detail.trigger.kind,
    name: detail.trigger.name,
    scheduleKind: schedule?.kind ?? "cron",
    source: detail.revision.script?.text ?? "",
    timezone: schedule?.kind === "cron" ? schedule.timezone : null,
  };
}

function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function timeZoneLabel(timeZone: string): string {
  try {
    return (
      new Intl.DateTimeFormat(undefined, { timeZone, timeZoneName: "longGeneric" })
        .formatToParts(Date.now())
        .find(({ type }) => type === "timeZoneName")?.value ?? timeZone
    );
  } catch {
    return timeZone;
  }
}

function distinctZoneLabel(timeZone: string, otherZone: string): string {
  const label = timeZoneLabel(timeZone);
  return label === timeZoneLabel(otherZone) ? timeZone : label;
}

function zoneChangeMessage(fromZone: string, toZone: string): string {
  const from = distinctZoneLabel(fromZone, toZone);
  const to = distinctZoneLabel(toZone, fromZone);
  return `Your time zone changed from ${from} to ${to}. Confirm or convert this time before saving.`;
}

function defaultAtIso(): string {
  return new Date(Date.now() + 60 * 60 * 1_000).toISOString();
}

function toLocalDateTime(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseLocalDateTimeParts(value: string): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly hasSeconds: boolean;
} | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const hasSeconds = match[6] !== undefined;
  const second = hasSeconds ? Number(match[6]) : 0;
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }
  return { year, month, day, hour, minute, second, hasSeconds };
}

function parseLocalDateTimeToIso(value: string): string | null {
  const parsed = parseLocalDateTimeParts(value);
  if (!parsed) return null;
  const date = new Date(
    parsed.year,
    parsed.month - 1,
    parsed.day,
    parsed.hour,
    parsed.minute,
    parsed.second,
    0,
  );
  if (
    !Number.isFinite(date.getTime()) ||
    date.getFullYear() !== parsed.year ||
    date.getMonth() !== parsed.month - 1 ||
    date.getDate() !== parsed.day ||
    date.getHours() !== parsed.hour ||
    date.getMinutes() !== parsed.minute ||
    date.getSeconds() !== parsed.second
  ) {
    return null;
  }
  return date.toISOString();
}

function zonedWallAsUtc(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
    month: "2-digit",
    second: "2-digit",
    timeZone,
    year: "numeric",
  }).formatToParts(utcMs);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value ?? Number.NaN);
  return Date.UTC(
    pick("year"),
    pick("month") - 1,
    pick("day"),
    pick("hour") % 24,
    pick("minute"),
    pick("second"),
  );
}

interface TimeEdit {
  // The same wall time can occur twice. Only Convert carries the exact instant forward.
  readonly instant?: string;
  readonly value: string;
  readonly zone: string;
}

function convertLocalDateTime(edit: TimeEdit, toZone: string): TimeEdit | null {
  const parsed = parseLocalDateTimeParts(edit.value);
  if (!parsed) return null;
  const wallUtc = Date.UTC(
    parsed.year,
    parsed.month - 1,
    parsed.day,
    parsed.hour,
    parsed.minute,
    parsed.second,
  );
  try {
    let utcMs: number;
    if (edit.instant !== undefined) {
      utcMs = Date.parse(edit.instant);
    } else {
      const offset1 = zonedWallAsUtc(wallUtc, edit.zone) - wallUtc;
      const guess1 = wallUtc - offset1;
      const offset2 = zonedWallAsUtc(guess1, edit.zone) - guess1;
      utcMs = wallUtc - offset2;
    }
    if (!Number.isFinite(utcMs) || zonedWallAsUtc(utcMs, edit.zone) !== wallUtc) return null;
    const parts = new Intl.DateTimeFormat("en-US", {
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
      minute: "2-digit",
      month: "2-digit",
      second: "2-digit",
      timeZone: toZone,
      year: "numeric",
    }).formatToParts(utcMs);
    const pick = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((part) => part.type === type)?.value ?? "";
    const hour = pick("hour") === "24" ? "00" : pick("hour");
    const base = `${pick("year")}-${pick("month")}-${pick("day")}T${hour}:${pick("minute")}`;
    return {
      instant: new Date(utcMs).toISOString(),
      value: parsed.hasSeconds ? `${base}:${pick("second")}` : base,
      zone: toZone,
    };
  } catch {
    return null;
  }
}
