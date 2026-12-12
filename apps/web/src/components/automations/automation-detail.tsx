import { useWorkspaceView } from "../workspace/workspace-view.js";
import { act as owned, failureWords } from "../use-action.js";
import { presentClientIssue } from "@opensteer/client/feedback";
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";
import { useParams } from "react-router";
import {
  conversationName,
  mutationIdempotencyKey,
  schedulesClient,
  type HostClient,
  type TriggerDetail,
} from "@opensteer/client/host";
import {
  AutomationSecretNameSchema,
  TRIGGER_SCRIPT_UPDATE_REASON,
  triggerOccurrenceErrorMessage,
  type TriggerOccurrence,
  type TriggerSummary,
} from "@opensteer/triggers";
import { useShell } from "../app-shell.js";
import { Icon } from "../icon.js";
import { LoadingRows } from "../loading-rows.js";
import { PageHeader, PageTopbar } from "../page-header.js";
import { Popover } from "../popover.js";
import { useToast } from "../toast.js";
import { conversationPath, useMinuteClock } from "../../ui-utils.js";
import {
  automationShape,
  prunedOutputNotice,
  runOutcome,
  runOutput,
  scheduleStatusWord,
  describeEvent,
  describeRepeating,
  formatFullMoment,
  formatCountdown,
  formatMoment,
  latestRun,
  placeAutomation,
  watchState,
  type Tone,
} from "@opensteer/client/host";
import { machineOf } from "./use-automations.js";
import { AreaLink, useAreaNavigate } from "../workspace/area-link.js";

/** Routed page for one automation: what it does, when, how it has gone, and its controls. */
export function AutomationDetailPage() {
  const { triggerId = "" } = useParams();
  return <AutomationDetail key={triggerId} triggerId={triggerId} />;
}

function AutomationDetail({ triggerId }: { readonly triggerId: string }) {
  const { hostClient, openMobileNavigation, snapshot } = useShell();
  const now = useMinuteClock();
  const resource = useMemo(
    () => schedulesClient(hostClient).detail(triggerId),
    [hostClient, triggerId],
  );
  const state = useSyncExternalStore(resource.subscribe, resource.getSnapshot);
  const detail = state.data?.definition ?? null;
  useWorkspaceView(detail && { screen: "automation", focusedId: detail.trigger.id });
  const error = state.error;
  const missing = state.status === "failed" && state.issue.code === "access-lost";

  return (
    <div className="page">
      <PageTopbar onOpenNavigation={openMobileNavigation} title="Automation" />
      <div className="page__inner">
        {missing ? (
          <>
            <PageHeader back={<BackToAutomations />} title="Automation not found" />
            <p className="card__empty">
              It was deleted, or it belongs to someone else. Its messages stay in their
              conversation.
            </p>
          </>
        ) : null}
        {error && !detail && !missing ? (
          <>
            <PageHeader back={<BackToAutomations />} title="Automation" />
            <p aria-live="assertive" className="notice notice--error" role="alert">
              <Icon name="alert-circle" />
              <span>{error}</span>
              <button
                className="btn btn--small"
                onClick={() => void resource.refresh().catch(() => undefined)}
                type="button"
              >
                Try again
              </button>
            </p>
          </>
        ) : null}
        {!detail && !missing && !error ? (
          <>
            <PageHeader back={<BackToAutomations />} title="Automation" />
            <div className="automations-list">
              <LoadingRows label="Loading automation" />
            </div>
          </>
        ) : null}
        {detail ? (
          <AutomationView
            client={hostClient}
            detail={detail}
            machine={machineOf(snapshot, detail.trigger.anchorThreadId)}
            now={now}
          />
        ) : null}
      </div>
    </div>
  );
}

function BackToAutomations() {
  return (
    <AreaLink className="page__back" to="/automations">
      <Icon name="arrow-left" />
      Automations
    </AreaLink>
  );
}

/** The detail as a list row would describe it, so both say the same thing. */
function summaryOf(detail: TriggerDetail): TriggerSummary {
  const latest = detail.occurrences[0];
  return {
    ...detail.trigger,
    anchorThreadTitle: detail.anchorThreadTitle,
    latestOccurrence: latest
      ? {
          completedAt: latest.completedAt,
          contactLostAt: latest.contactLostAt ?? null,
          createdAt: latest.createdAt,
          error: triggerOccurrenceErrorMessage(latest.error),
          id: latest.id,
          ...(latest.sent !== undefined ? { sent: latest.sent } : {}),
          source: latest.event.source.kind,
          status: latest.status,
        }
      : null,
    source: detail.revision.source,
    watch: detail.activation
      ? { lastError: detail.activation.lastError, observed: detail.activation.observed }
      : null,
  };
}

function AutomationView({
  client,
  detail,
  machine,
  now,
}: {
  readonly client: HostClient;
  readonly detail: TriggerDetail;
  readonly machine: string | null;
  readonly now: number;
}) {
  const navigate = useAreaNavigate();
  const toast = useToast();
  const { trigger } = detail;
  const managed = trigger.systemRole != null;
  const worker = detail.anchorThread;
  const summary = summaryOf(detail);
  const shape = automationShape(detail.revision.source);
  const archived = trigger.status === "archived";
  const placement = archived ? null : placeAutomation(summary, now);
  const problem = placement?.problem ?? null;
  const schedule =
    detail.revision.source.kind === "schedule" ? detail.revision.source.schedule : null;
  const onceAt = schedule?.kind === "at" ? schedule.at : null;
  const elapsed = onceAt !== null && Date.parse(onceAt) <= now;
  const [pending, setPending] = useState(false);
  const [changingTime, setChangingTime] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [secretsUnreadableDetected, setSecretsUnreadableDetected] = useState(false);
  const deleteRef = useRef<HTMLButtonElement | null>(null);
  const conversation = conversationPath(trigger.anchorThreadId);
  const conversationTitle = conversationName(detail.anchorThreadTitle);

  const refresh = useCallback(async () => {
    await schedulesClient(client).detail(trigger.id).refresh();
  }, [client, trigger.id]);

  const act = async (work: () => Promise<string | null>) => {
    setPending(true);
    try {
      const done = await owned(
        client,
        { label: "change this automation", done: "changed", happened: "this automation changed" },
        work,
      );
      if (done) toast.success(done);
    } catch (reason) {
      const words = failureWords(reason);
      if (words) toast.error(words);
    } finally {
      setPending(false);
    }
  };

  const setStatus = (status: "active" | "paused") =>
    act(async () => {
      await client.dispatch({
        idempotencyKey: mutationIdempotencyKey(`trigger-status:${trigger.id}`),
        status,
        triggerId: trigger.id,
        type: "trigger.status.set",
      });
      await refresh();
      return status === "active" ? "Resumed" : "Paused";
    });

  const runNow = () =>
    act(async () => {
      const schedules = schedulesClient(client);
      const outcome = await schedules.act(trigger.id, "run", undefined, { requestedFrom: "web" });
      if (outcome.kind !== "confirmed") {
        if (outcome.issue) toast.error(presentClientIssue(outcome.issue).title);
        return "";
      }
      return "Running now";
    });

  const cancelRun = (occurrenceId: string) =>
    act(async () => {
      await client.dispatch({
        idempotencyKey: mutationIdempotencyKey(`trigger-cancel:${trigger.id}`),
        occurrenceId,
        triggerId: trigger.id,
        type: "trigger.cancel",
      });
      await refresh();
      return "Canceled";
    });

  const remove = () =>
    act(async () => {
      setConfirmingDelete(false);
      await client.dispatch({
        idempotencyKey: mutationIdempotencyKey(`trigger-status:${trigger.id}`),
        status: "archived",
        triggerId: trigger.id,
        type: "trigger.status.set",
      });
      void navigate("/automations");
      return `Deleted “${trigger.name}”`;
    });

  // Choosing a new time is choosing that it should go off: a paused one is
  // resumed with it.
  const changeTime = (at: string) =>
    act(async () => {
      if (!schedule || schedule.kind !== "at") return null;
      await client.dispatch({
        idempotencyKey: mutationIdempotencyKey(`trigger-update:${trigger.id}`),
        input: {
          expectedRevisionId: detail.revision.id,
          source: { kind: "schedule", schedule: { ...schedule, at } },
        },
        triggerId: trigger.id,
        type: "trigger.update",
      });
      if (trigger.status === "paused") {
        await client.dispatch({
          idempotencyKey: mutationIdempotencyKey(`trigger-status:${trigger.id}`),
          status: "active",
          triggerId: trigger.id,
          type: "trigger.status.set",
        });
      }
      await refresh();
      setChangingTime(false);
      return `Moved to ${formatMoment(at, Date.now(), true)}`;
    });

  const canResume = trigger.status === "paused" && !(shape === "once" && elapsed);
  const canPause = trigger.status === "active" && shape !== "once";
  const canRun =
    shape !== "watch" && (!managed || (trigger.status === "active" && !trigger.waitingReason));

  return (
    <>
      <PageHeader
        back={<BackToAutomations />}
        description={
          managed
            ? trigger.systemRole === "memory-light"
              ? "Checks what’s new and remembers what matters."
              : "Tidies memory and prepares tomorrow."
            : statusSentence({ detail, machine, now, problem, shape })
        }
        title={
          managed
            ? trigger.systemRole === "memory-light"
              ? "Light memory pass"
              : "Nightly memory pass"
            : trigger.name
        }
      />

      {managed && (trigger.status === "paused" ? trigger.pauseReason : trigger.waitingReason) ? (
        <p className="notice">
          {trigger.status === "paused" ? trigger.pauseReason : trigger.waitingReason}
        </p>
      ) : null}

      {problem && (!managed || worker) ? (
        <ProblemNotice
          conversation={conversation}
          conversationTitle={conversationTitle}
          detail={detail}
          problem={problem}
        />
      ) : null}

      {archived ? null : (
        <div className="automation-actions">
          {shape === "once" ? (
            <button
              aria-expanded={changingTime}
              className={`btn btn--small${problem ? " btn--primary" : ""}`}
              disabled={pending}
              onClick={() => setChangingTime(!changingTime)}
              type="button"
            >
              <Icon name="clock" /> Change time
            </button>
          ) : null}
          {managed && worker && (worker.doneAt || worker.inputQueuePaused) ? (
            <button
              className="btn btn--small"
              disabled={pending}
              type="button"
              onClick={() =>
                void act(async () => {
                  if (worker.doneAt) await client.setTaskDone(worker.id, false);
                  else await client.resumeThreadInputQueue(worker.id);
                  await refresh();
                  return worker.doneAt
                    ? "Worker reopened. Resume the memory pass when ready."
                    : "Worker resumed";
                })
              }
            >
              {worker.doneAt ? "Reopen worker" : "Resume worker"}
            </button>
          ) : null}
          {canResume ? (
            <button
              className={`btn btn--small${problem ? " btn--primary" : ""}`}
              disabled={pending}
              onClick={() => void setStatus("active")}
              type="button"
            >
              Resume
            </button>
          ) : null}
          {canRun ? (
            <button
              className="btn btn--small"
              disabled={pending}
              onClick={() => void runNow()}
              type="button"
            >
              Run now
            </button>
          ) : null}
          {canPause ? (
            <button
              className="btn btn--small"
              disabled={pending}
              onClick={() => void setStatus("paused")}
              type="button"
            >
              Pause
            </button>
          ) : null}
          {managed ? null : (
            <button
              aria-haspopup="dialog"
              className="btn btn--small btn--ghost btn--danger"
              disabled={pending}
              onClick={() => setConfirmingDelete(true)}
              ref={deleteRef}
              type="button"
            >
              Delete
            </button>
          )}
          {confirmingDelete && deleteRef.current ? (
            <Popover
              anchor={deleteRef.current}
              className="automation-confirm"
              label={`Delete ${trigger.name}?`}
              onClose={() => setConfirmingDelete(false)}
              role="dialog"
            >
              <p className="automation-confirm__question">Delete “{trigger.name}”?</p>
              <p className="automation-confirm__detail">
                It won’t run again, and this can’t be undone. What it already said stays in its
                conversation.
              </p>
              <div className="automation-confirm__actions">
                <button
                  className="btn btn--small btn--ghost"
                  data-autofocus
                  onClick={() => setConfirmingDelete(false)}
                  type="button"
                >
                  Keep it
                </button>
                <button
                  className="btn btn--small btn--danger"
                  onClick={() => void remove()}
                  type="button"
                >
                  Delete
                </button>
              </div>
            </Popover>
          ) : null}
        </div>
      )}

      {changingTime && onceAt !== null ? (
        <ChangeTimeForm
          current={onceAt}
          now={now}
          onCancel={() => setChangingTime(false)}
          onSave={(at) => void changeTime(at)}
          pending={pending}
        />
      ) : null}

      <dl className="automation-facts">
        <div className="automation-facts__row">
          <dt>When</dt>
          <dd>
            <When detail={detail} machine={machine} now={now} shape={shape} />
          </dd>
        </div>
        <div className="automation-facts__row">
          <dt>Conversation</dt>
          <dd>
            {!managed || worker ? (
              <AreaLink className="automation-facts__link" to={conversation}>
                <Icon name="message" />
                {worker?.title ?? conversationTitle}
              </AreaLink>
            ) : (
              <span>Worker unavailable</span>
            )}
            <span className="automation-facts__note">
              {managed
                ? "Runs here; findings go into your agent’s memory"
                : "Where it runs and talks to you"}
            </span>
          </dd>
        </div>
        {machine ? (
          <div className="automation-facts__row">
            <dt>Computer</dt>
            <dd>{machine}</dd>
          </div>
        ) : null}
        <div className="automation-facts__row">
          <dt>Created</dt>
          <dd>{formatMoment(trigger.createdAt, now)}</dd>
        </div>
        {trigger.createdByThreadId !== null ? (
          <div className="automation-facts__row">
            <dt>Created by</dt>
            <dd>
              <AreaLink
                className="automation-facts__link"
                to={conversationPath(trigger.createdByThreadId)}
              >
                <Icon name="message" />
                {conversationName(detail.createdByThreadTitle ?? "Untitled task")}
              </AreaLink>
            </dd>
          </div>
        ) : null}
      </dl>

      {managed ? null : (
        <AutomationSecretsSection
          archived={archived}
          disabled={pending}
          names={detail.secretNames ?? []}
          onClearAll={() => {
            void act(async () => {
              await client.dispatch({
                clearAll: true,
                idempotencyKey: mutationIdempotencyKey(`trigger-secrets:${trigger.id}`),
                triggerId: trigger.id,
                type: "trigger.secrets.set",
              });
              setSecretsUnreadableDetected(false);
              await refresh();
              return "Cleared all secrets";
            });
          }}
          onRemove={(name) => {
            void act(async () => {
              try {
                await client.dispatch({
                  idempotencyKey: mutationIdempotencyKey(`trigger-secrets:${trigger.id}`),
                  remove: [name],
                  triggerId: trigger.id,
                  type: "trigger.secrets.set",
                });
              } catch (error) {
                if (
                  typeof error === "object" &&
                  error !== null &&
                  "reason" in error &&
                  (error as { readonly reason?: unknown }).reason ===
                    "automation-secrets-unreadable"
                ) {
                  setSecretsUnreadableDetected(true);
                }
                throw error;
              }
              await refresh();
              return `Removed ${name}`;
            });
          }}
          onSave={(name, value, mode) =>
            act(async () => {
              try {
                await client.dispatch({
                  idempotencyKey: mutationIdempotencyKey(`trigger-secrets:${trigger.id}`),
                  set: { [name]: value },
                  triggerId: trigger.id,
                  type: "trigger.secrets.set",
                });
              } catch (error) {
                if (
                  typeof error === "object" &&
                  error !== null &&
                  "reason" in error &&
                  (error as { readonly reason?: unknown }).reason ===
                    "automation-secrets-unreadable"
                ) {
                  setSecretsUnreadableDetected(true);
                }
                throw error;
              }
              await refresh();
              return mode === "add" ? `Added ${name}` : `Replaced ${name}`;
            })
          }
          unreadable={detail.secretsUnreadable === true || secretsUnreadableDetected}
        />
      )}

      {shape === "watch" ? null : (
        <RecentRuns
          detail={detail}
          disabled={pending || archived}
          now={now}
          onCancel={(occurrenceId) => void cancelRun(occurrenceId)}
        />
      )}

      <Advanced archived={archived} detail={detail} shape={shape} />
    </>
  );
}

/**
 * One sentence under the title: how this automation behaves, so a first-time
 * reader learns what it will do. When something is wrong, the notice below
 * says what; this sentence still says what the automation is.
 */
function statusSentence(input: {
  readonly detail: TriggerDetail;
  readonly machine: string | null;
  readonly now: number;
  readonly problem: string | null;
  readonly shape: ReturnType<typeof automationShape>;
}): string {
  const { detail, machine, now, problem, shape } = input;
  const { trigger } = detail;
  const latest = detail.occurrences[0];
  const source = detail.revision.source;
  if (trigger.status === "archived") {
    return shape === "once" && latest?.status === "succeeded"
      ? `It ran ${formatMoment(latest.completedAt ?? latest.createdAt, now, true)} and is finished.`
      : "It was deleted and won’t run again.";
  }
  if (latest?.status === "pending" || latest?.status === "running") {
    const run = latestRun(summaryOf(detail).latestOccurrence, now);
    if (run?.text === "Waiting for its computer") return "Waiting for its computer to run it.";
    if (run) return `${run.text}.`;
  }
  if (problem && source.kind === "schedule" && source.schedule.kind === "at") {
    return `It was due ${formatMoment(source.schedule.at, now, true)}.`;
  }
  if (trigger.status === "paused") {
    return trigger.pauseReason
      ? `${scheduleStatusWord(trigger.status, trigger.pauseReason)}.`
      : "Paused. It won’t run until you resume it.";
  }
  if (source.kind === "webhook") return "It runs each time its webhook is called.";
  if (source.kind === "watch") {
    return machine
      ? `It keeps running on ${machine}, watching for changes.`
      : "It keeps running, watching for changes.";
  }
  return source.schedule.kind === "cron"
    ? "It runs on its schedule until you pause or delete it."
    : "It runs once, then it’s done.";
}

/** What went wrong, the program's own words for it, and where Opensteer can help fix it. */
function ProblemNotice({
  conversation,
  conversationTitle,
  detail,
  problem,
}: {
  readonly conversation: string;
  readonly conversationTitle: string;
  readonly detail: TriggerDetail;
  readonly problem: string;
}) {
  const latest = detail.occurrences[0];
  const reported =
    detail.activation?.lastError ??
    (latest?.status === "failed" ? triggerOccurrenceErrorMessage(latest.error) : null);
  return (
    <div className="notice notice--error automation-problem" role="status">
      <Icon name="alert-circle" />
      <div className="automation-problem__body">
        <p className="automation-problem__what">{problem}</p>
        {reported ? <pre className="automation-problem__error">{reported.trim()}</pre> : null}
        <p className="automation-problem__help">
          Ask Opensteer in <AreaLink to={conversation}>{conversationTitle}</AreaLink> to look into
          it, or change it here.
        </p>
      </div>
    </div>
  );
}

/** When it runs, in words, with the next time when there is one. */
function When({
  detail,
  machine,
  now,
  shape,
}: {
  readonly detail: TriggerDetail;
  readonly machine: string | null;
  readonly now: number;
  readonly shape: ReturnType<typeof automationShape>;
}) {
  const source = detail.revision.source;
  const next = detail.trigger.nextFireAt;
  if (source.kind === "schedule" && source.schedule.kind === "at") {
    const countdown =
      detail.trigger.nextFireAt === null ? null : formatCountdown(detail.trigger.nextFireAt, now);
    return (
      <>
        <time dateTime={source.schedule.at} title={formatFullMoment(source.schedule.at)}>
          Once, {formatMoment(source.schedule.at, now, true)}
        </time>
        {countdown ? <span className="automation-facts__note">{countdown}</span> : null}
      </>
    );
  }
  if (source.kind === "schedule" && source.schedule.kind === "cron") {
    return (
      <>
        {describeRepeating(source.schedule)}
        {next ? (
          <span className="automation-facts__note">
            Next{" "}
            <time dateTime={next} title={formatFullMoment(next)}>
              {formatMoment(next, now, true)}
            </time>
          </span>
        ) : null}
      </>
    );
  }
  if (shape === "watch" && detail.activation) {
    const state = watchState(detail.activation.observed, detail.activation.contactLostAt, now);
    return (
      <>
        {describeEvent("watch", machine)}
        <span className="automation-facts__note">
          <State text={state.text} tone={state.tone} />
        </span>
      </>
    );
  }
  return <>{describeEvent(shape === "watch" ? "watch" : "webhook", machine)}</>;
}

function State({ text, tone }: { readonly text: string; readonly tone: Tone }) {
  return (
    <span className={`automation-state automation-state--${tone}`}>
      <span aria-hidden className="automation-state__dot" />
      {text}
    </span>
  );
}

/** The new time for a one-time automation, chosen in the reader's own clock. */
function ChangeTimeForm({
  current,
  now,
  onCancel,
  onSave,
  pending,
}: {
  readonly current: string;
  readonly now: number;
  readonly onCancel: () => void;
  readonly onSave: (at: string) => void;
  readonly pending: boolean;
}) {
  const [value, setValue] = useState(() =>
    toLocalInput(Date.parse(current) > now ? Date.parse(current) : nextHour(now)),
  );
  const [invalid, setInvalid] = useState<string | null>(null);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const at = new Date(value);
    if (!Number.isFinite(at.getTime())) {
      setInvalid("Choose a date and time.");
      return;
    }
    if (at.getTime() <= Date.now()) {
      setInvalid("Choose a time that hasn’t passed yet.");
      return;
    }
    setInvalid(null);
    onSave(at.toISOString());
  };
  return (
    // The picker greys out the past; the form says why a past time is refused
    // in its own words rather than the browser's.
    <form className="automation-time" noValidate onSubmit={submit}>
      <label className="field">
        <span className="field__label">New time</span>
        <input
          aria-describedby={invalid ? "automation-time-error" : undefined}
          aria-invalid={invalid !== null}
          className="text-input"
          min={toLocalInput(now)}
          onChange={(event) => setValue(event.currentTarget.value)}
          required
          type="datetime-local"
          value={value}
        />
      </label>
      <div className="automation-time__actions">
        <button className="btn btn--small btn--ghost" onClick={onCancel} type="button">
          Cancel
        </button>
        <button className="btn btn--small btn--primary" disabled={pending} type="submit">
          {pending ? "Saving…" : "Save time"}
        </button>
      </div>
      {invalid ? (
        <p className="form-actions__error" id="automation-time-error" role="alert">
          {invalid}
        </p>
      ) : null}
    </form>
  );
}

function nextHour(now: number): number {
  const date = new Date(now + 60 * 60 * 1_000);
  date.setMinutes(0, 0, 0);
  return date.getTime();
}

/** A `datetime-local` value: the reader's wall clock, to the minute. */
function toLocalInput(time: number): string {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Each run, newest first: when, how it went, and where Opensteer answered.
 * A run that is still waiting can be canceled; the program's raw output is
 * folded under each run for whoever wants it.
 */
function RecentRuns({
  detail,
  disabled,
  now,
  onCancel,
}: {
  readonly detail: TriggerDetail;
  readonly disabled: boolean;
  readonly now: number;
  readonly onCancel: (occurrenceId: string) => void;
}) {
  return (
    <section aria-labelledby="automation-runs" className="automations-group">
      <h2 className="automations-group__title" id="automation-runs">
        Recent runs
      </h2>
      <div className="automations-list">
        {detail.occurrences.length === 0 ? (
          <p className="automations-list__empty">It hasn’t run yet.</p>
        ) : (
          detail.occurrences.map((occurrence) => (
            <RunRow
              disabled={disabled}
              downstream={detail.downstreamRuns.filter(
                ({ occurrenceId }) => occurrenceId === occurrence.id,
              )}
              key={occurrence.id}
              now={now}
              occurrence={occurrence}
              onCancel={onCancel}
            />
          ))
        )}
      </div>
    </section>
  );
}

const runGlyph = {
  canceled: { icon: "close", tone: "muted" },
  failed: { icon: "alert-circle", tone: "bad" },
  pending: { icon: "clock", tone: "warn" },
  running: { icon: "activity", tone: "accent" },
  succeeded: { icon: "check-circle", tone: "ok" },
  unknown: { icon: "help-circle", tone: "warn" },
} as const satisfies Record<TriggerOccurrence["status"], { icon: string; tone: Tone }>;

function RunRow({
  disabled,
  downstream,
  now,
  occurrence,
  onCancel,
}: {
  readonly disabled: boolean;
  readonly downstream: TriggerDetail["downstreamRuns"];
  readonly now: number;
  readonly occurrence: TriggerOccurrence;
  readonly onCancel: (occurrenceId: string) => void;
}) {
  const glyph = runGlyph[occurrence.status];
  const reply = downstream[0];
  const error = triggerOccurrenceErrorMessage(occurrence.error);
  const output = runOutput(occurrence);
  const started = occurrence.event.source.kind === "manual" ? "You ran it" : null;
  return (
    <div className="automation-run">
      <span className={`automation-run__glyph automation-run__glyph--${glyph.tone}`}>
        <Icon name={glyph.icon} />
      </span>
      <div className="automation-run__body">
        <span className="automation-run__head">
          <time dateTime={occurrence.createdAt} title={formatFullMoment(occurrence.createdAt)}>
            {formatMoment(occurrence.createdAt, now)}
          </time>
          {started ? <span className="automation-run__source">{started}</span> : null}
        </span>
        <span className="automation-run__outcome">
          {runOutcome(
            occurrence,
            reply ? conversationName(reply.threadTitle) : null,
            reply?.run.status ?? null,
            now,
          )}
          {error ? <q className="automation-run__error">{error.trim().split("\n", 1)[0]}</q> : null}
        </span>
        {occurrence.outputPrunedAt ? (
          <span className="automation-run__outcome">{prunedOutputNotice}</span>
        ) : output ? (
          <details className="automation-run__output">
            <summary>Output</summary>
            <pre>{output}</pre>
          </details>
        ) : null}
      </div>
      {reply ? (
        <AreaLink
          className="btn btn--small btn--ghost"
          to={conversationPath(reply.run.threadId, reply.run.seedInputId)}
        >
          Open
        </AreaLink>
      ) : null}
      {occurrence.status === "pending" ||
      (occurrence.status === "running" && occurrence.contactLostAt) ? (
        <button
          className="btn btn--small"
          disabled={disabled}
          onClick={() => onCancel(occurrence.id)}
          type="button"
        >
          {occurrence.status === "running" ? "Mark unknown" : "Cancel"}
        </button>
      ) : null}
    </div>
  );
}

/**
 * The program, its logs and code editing: everything a reader never needs to
 * understand what an automation does, folded away for those who want it.
 */
function Advanced({
  archived,
  detail,
  shape,
}: {
  readonly archived: boolean;
  readonly detail: TriggerDetail;
  readonly shape: ReturnType<typeof automationShape>;
}) {
  const { activation, revision } = detail;
  return (
    <details className="automation-advanced">
      <summary>
        Advanced
        <span className="automation-advanced__hint">Its script, logs and code</span>
      </summary>
      <div className="automation-advanced__body">
        <div className="automation-advanced__head">
          <span>
            {revision.script
              ? revision.script.interpreter
                ? `${revision.script.interpreter.join(" ")} script`
                : "Node.js script"
              : TRIGGER_SCRIPT_UPDATE_REASON}
            , version {revision.ordinal}
          </span>
          {archived || detail.trigger.systemRole != null ? null : (
            <AreaLink
              className="btn btn--small"
              to={`/automations/${encodeURIComponent(detail.trigger.id)}/edit`}
            >
              <Icon name="pencil" /> Edit code
            </AreaLink>
          )}
        </div>
        <pre className="automation-advanced__code">
          {revision.script?.text ?? revision.legacySource ?? ""}
        </pre>
        {shape === "watch" && activation ? (
          <>
            <p className="automation-advanced__head">
              Restarted {activation.restartCount} {activation.restartCount === 1 ? "time" : "times"}
            </p>
            {activation.stdoutTail ? (
              <>
                <p className="automation-advanced__label">Latest output</p>
                <pre className="automation-advanced__code">{activation.stdoutTail}</pre>
              </>
            ) : null}
            {activation.stderrTail ? (
              <>
                <p className="automation-advanced__label">Latest errors</p>
                <pre className="automation-advanced__code">{activation.stderrTail}</pre>
              </>
            ) : null}
          </>
        ) : null}
        {shape === "webhook" ? (
          detail.webhook?.url ? (
            <>
              <p className="automation-advanced__label">
                Webhook address ({detail.webhook.scope === "public" ? "public" : "local only"})
              </p>
              <pre className="automation-advanced__code">{detail.webhook.url}</pre>
            </>
          ) : (
            <p className="automation-advanced__label">Webhook address is unavailable.</p>
          )
        ) : null}
      </div>
    </details>
  );
}

/** Write-only secrets for one automation: names are listed; values are never shown again. */
function AutomationSecretsSection({
  archived,
  disabled,
  names,
  onClearAll,
  onRemove,
  onSave,
  unreadable,
}: {
  readonly archived: boolean;
  readonly disabled: boolean;
  readonly names: readonly string[];
  readonly onClearAll: () => void;
  readonly onRemove: (name: string) => void;
  readonly onSave: (name: string, value: string, mode: "add" | "replace") => Promise<void>;
  readonly unreadable: boolean;
}) {
  const [editing, setEditing] = useState<{
    readonly mode: "add" | "replace";
    readonly name: string;
  } | null>(null);
  const [confirmingRemove, setConfirmingRemove] = useState<string | null>(null);
  const [confirmingClearAll, setConfirmingClearAll] = useState(false);
  const [nameInput, setNameInput] = useState("");
  const [valueInput, setValueInput] = useState("");
  const [invalid, setInvalid] = useState<string | null>(null);

  const openAdd = () => {
    setConfirmingRemove(null);
    setConfirmingClearAll(false);
    setEditing({ mode: "add", name: "" });
    setNameInput("");
    setValueInput("");
    setInvalid(null);
  };
  const openReplace = (name: string) => {
    setConfirmingRemove(null);
    setConfirmingClearAll(false);
    setEditing({ mode: "replace", name });
    setNameInput(name);
    setValueInput("");
    setInvalid(null);
  };
  const close = () => {
    setEditing(null);
    setNameInput("");
    setValueInput("");
    setInvalid(null);
  };
  const trimmedAddName = editing?.mode === "add" ? nameInput.trim() : "";
  const existingMatch =
    trimmedAddName.length > 0
      ? (names.find((existing) => existing.toLowerCase() === trimmedAddName.toLowerCase()) ?? null)
      : null;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editing || unreadable) return;
    const targetName = editing.mode === "add" ? nameInput.trim() : editing.name;
    const parsedName = AutomationSecretNameSchema.safeParse(targetName);
    if (!parsedName.success) {
      setInvalid(
        "Use 1 to 64 letters, digits, or underscores starting with a letter or underscore.",
      );
      return;
    }
    if (valueInput.length === 0) {
      setInvalid("Enter a value.");
      return;
    }
    setInvalid(null);
    const valueToSave = valueInput;
    setValueInput("");
    await onSave(parsedName.data, valueToSave, editing.mode);
    close();
  };

  return (
    <section aria-labelledby="automation-secrets" className="automations-group" id="secrets">
      <div className="automation-secrets__head">
        <h2 className="automations-group__title" id="automation-secrets">
          Secrets
        </h2>
        {archived || editing || unreadable ? null : (
          <button className="btn btn--small" disabled={disabled} onClick={openAdd} type="button">
            Add
          </button>
        )}
      </div>
      <p className="automation-secrets__note">
        Values are added to the script’s environment as <code>OPENSTEER_SECRET_&lt;NAME&gt;</code>{" "}
        and aren’t shown again. The script, and any agent that can change it, can read them there. A
        script that prints a secret puts it in its run’s record, where agents that can read this
        automation can see it.
      </p>
      {unreadable ? (
        <div className="automations-list">
          <p className="notice" role="alert">
            These secrets can no longer be read.
          </p>
          <div className="automation-secret-row">
            <div className="automation-secret-row__actions">
              {confirmingClearAll ? (
                <>
                  <button
                    className="btn btn--small btn--ghost"
                    disabled={disabled}
                    onClick={() => setConfirmingClearAll(false)}
                    type="button"
                  >
                    Cancel
                  </button>
                  <button
                    className="btn btn--small btn--danger"
                    disabled={disabled}
                    onClick={() => {
                      setConfirmingClearAll(false);
                      onClearAll();
                    }}
                    type="button"
                  >
                    Confirm clear all
                  </button>
                </>
              ) : (
                <button
                  className="btn btn--small btn--danger"
                  disabled={disabled}
                  onClick={() => {
                    close();
                    setConfirmingClearAll(true);
                  }}
                  type="button"
                >
                  Clear all secrets
                </button>
              )}
            </div>
          </div>
        </div>
      ) : (
        <>
          {editing ? (
            <form className="automation-time" noValidate onSubmit={(event) => void submit(event)}>
              {editing.mode === "add" ? (
                <label className="field">
                  <span className="field__label">Name</span>
                  <input
                    autoComplete="off"
                    className="text-input"
                    name="secret-name"
                    onChange={(event) => setNameInput(event.currentTarget.value)}
                    placeholder="API_TOKEN"
                    required
                    type="text"
                    value={nameInput}
                  />
                  {existingMatch ? (
                    <span className="field__hint">
                      {existingMatch === trimmedAddName
                        ? `Saving replaces the existing ${existingMatch} secret.`
                        : `Conflicts with existing ${existingMatch} (names are case-insensitive).`}
                    </span>
                  ) : null}
                </label>
              ) : (
                <p className="automation-secrets__target">
                  Replacing <code>{editing.name}</code>
                </p>
              )}
              <label className="field">
                <span className="field__label">Value</span>
                <input
                  autoComplete="off"
                  className="text-input"
                  name="secret-value"
                  onChange={(event) => setValueInput(event.currentTarget.value)}
                  required
                  type="password"
                  value={valueInput}
                />
              </label>
              <div className="automation-time__actions">
                <button className="btn btn--small btn--ghost" onClick={close} type="button">
                  Cancel
                </button>
                <button className="btn btn--small btn--primary" disabled={disabled} type="submit">
                  {disabled ? "Saving…" : "Save"}
                </button>
              </div>
              {invalid ? (
                <p className="form-actions__error" role="alert">
                  {invalid}
                </p>
              ) : null}
            </form>
          ) : null}
          <div className="automations-list">
            {names.length === 0 ? (
              <p className="automations-list__empty">No secrets yet.</p>
            ) : (
              names.map((name) => (
                <div className="automation-secret-row" key={name}>
                  <code className="automation-secret-row__name">{name}</code>
                  <div className="automation-secret-row__actions">
                    {confirmingRemove === name ? (
                      <>
                        <button
                          className="btn btn--small btn--ghost"
                          disabled={disabled}
                          onClick={() => setConfirmingRemove(null)}
                          type="button"
                        >
                          Cancel
                        </button>
                        <button
                          className="btn btn--small btn--danger"
                          disabled={disabled}
                          onClick={() => {
                            setConfirmingRemove(null);
                            onRemove(name);
                          }}
                          type="button"
                        >
                          Confirm remove
                        </button>
                      </>
                    ) : (
                      <>
                        {archived ? null : (
                          <button
                            className="btn btn--small btn--ghost"
                            disabled={disabled}
                            onClick={() => openReplace(name)}
                            type="button"
                          >
                            Replace
                          </button>
                        )}
                        <button
                          className="btn btn--small btn--ghost btn--danger"
                          disabled={disabled}
                          onClick={() => {
                            close();
                            setConfirmingRemove(name);
                          }}
                          type="button"
                        >
                          Remove
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </>
      )}
    </section>
  );
}
