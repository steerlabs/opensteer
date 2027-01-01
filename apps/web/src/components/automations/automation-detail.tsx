import { useWorkspaceView } from "../workspace/workspace-view.js";
import { act as owned, failureWords, Refusal } from "../use-action.js";
import { classifyClientFailure } from "@opensteer/client/connections";
import { presentClientIssue } from "@opensteer/client/feedback";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { TriggerRevisionId } from "@opensteer/core";
import { useSchedule } from "@opensteer/client/react";
import { useParams } from "react-router";
import {
  conversationName,
  mutationIdempotencyKey,
  schedulesClient,
  type HostClient,
  type ScheduleDetail,
  type ScheduleItem,
  type TriggerDetail,
} from "@opensteer/client/host";
import {
  TRIGGER_SCRIPT_UPDATE_REASON,
  triggerOccurrenceErrorMessage,
  type TriggerOccurrence,
} from "@opensteer/triggers/models";
import { AutomationSecretNameSchema } from "@opensteer/triggers/script";
import { useShell } from "../app-shell.js";
import { Icon } from "../icon.js";
import { LoadingRows } from "../loading-rows.js";
import { PageHeader, PageTopbar } from "../page-header.js";
import { Popover } from "../popover.js";
import { usePopUps } from "../pop-up.js";
import { conversationPath, useMinuteClock } from "../../ui-utils.js";
import {
  automationArchiveNotice,
  automationPauseNotice,
  automationRunTime,
  automationShape,
  reminderNeedsRepair,
  reminderTimeHelp,
  reminderTimePassed,
  runOutcome,
  showRunNow,
  runControl,
  describeEvent,
  describeRepeating,
  formatFullMoment,
  formatCountdown,
  formatMoment,
  inactiveWatchDescription,
  latestRun,
  placeAutomation,
  watchState,
  type Tone,
} from "@opensteer/client/host";
import { machineOf } from "./use-automations.js";
import { AreaLink, useAreaNavigate } from "../workspace/area-link.js";
import { InlineFailure, Notice } from "../notice.js";
import { AutomationAsks } from "../asks-in-place.js";

/** Routed page for one automation: what it does, when, how it has gone, and its controls. */
export function AutomationDetailPage() {
  const { triggerId = "" } = useParams();
  return <AutomationDetail key={triggerId} triggerId={triggerId} />;
}

function AutomationDetail({ triggerId }: { readonly triggerId: string }) {
  const { hostClient, openMobileNavigation, snapshot } = useShell();
  const now = useMinuteClock();
  const state = useSchedule(hostClient, triggerId);
  const detail = state.data;
  useWorkspaceView(detail && { screen: "automation", focusedId: detail.item.id });
  const error = state.error;
  const missing = state.status === "failed" && state.issue.code === "access-lost";

  return (
    <div className="page">
      <PageTopbar onOpenNavigation={openMobileNavigation} title="Automation" />
      <div className="page__inner">
        {missing ? <PageHeader back={<BackToAutomations />} title="Automation not found" /> : null}
        {error && !detail && !missing ? (
          <>
            <PageHeader back={<BackToAutomations />} title="Automation" />
            <InlineFailure>
              <span>{error}</span>
              <button
                className="btn btn--small"
                onClick={() =>
                  void schedulesClient(hostClient)
                    .detail(triggerId)
                    .refresh()
                    .catch(() => undefined)
                }
                type="button"
              >
                Try again
              </button>
            </InlineFailure>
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
            schedule={detail}
            machine={machineOf(snapshot, detail.item.anchor.threadId)}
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

function AutomationView({
  client,
  schedule: { definition: detail, item: summary, occurrences },
  machine,
  now,
}: {
  readonly client: HostClient;
  readonly schedule: ScheduleDetail;
  readonly machine: string | null;
  readonly now: number;
}) {
  const navigate = useAreaNavigate();
  const popUps = usePopUps();
  const { trigger } = detail;
  const shape = automationShape(detail.revision.source);
  const archived = trigger.status === "archived";
  const problem = archived ? null : placeAutomation(summary, now).problem;
  const schedule =
    detail.revision.source.kind === "schedule" ? detail.revision.source.schedule : null;
  const needsRepair = reminderNeedsRepair(detail);
  const onceAt = schedule?.kind === "at" && !needsRepair ? schedule.at : null;
  const elapsed = reminderTimePassed(summary.source, now);
  const [pending, setPending] = useState(false);
  const [changingTime, setChangingTime] = useState(false);
  const [timeConflicted, setTimeConflicted] = useState(false);
  const [confirmingArchive, setConfirmingArchive] = useState(false);
  const [secretsUnreadableDetected, setSecretsUnreadableDetected] = useState(false);
  const archiveRef = useRef<HTMLButtonElement | null>(null);
  const changeTimeSessionRef = useRef(0);
  const changingTimeRef = useRef(false);
  const changeTimeInFlightRef = useRef(false);
  const conversation = conversationPath(trigger.anchorThreadId);
  const conversationTitle = conversationName(detail.anchorThreadTitle);

  const setChangingTimeOpen = useCallback((open: boolean) => {
    changeTimeSessionRef.current += 1;
    changingTimeRef.current = open;
    setChangingTime(open);
    setTimeConflicted(false);
  }, []);

  useEffect(() => {
    if (changingTime && !changeTimeInFlightRef.current && (archived || onceAt === null)) {
      setChangingTimeOpen(false);
    }
  }, [archived, changingTime, onceAt, setChangingTimeOpen]);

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
      if (done) popUps.done(done);
    } catch (reason) {
      const words = failureWords(reason);
      if (words) popUps.failed(words);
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
      const { key, retry } = schedules.prepareRun(trigger.id);
      const outcome = await schedules.act(trigger.id, "run", key);
      if (outcome.kind !== "confirmed") {
        if (outcome.issue) popUps.failed(presentClientIssue(outcome.issue).title);
        return "";
      }
      if (outcome.value.type !== "trigger.run") return null;
      const run = outcome.value.occurrence;
      if (run.status === "pending") return retry ? "Already queued" : "Queued";
      if (run.status === "running" || run.status === "succeeded") return "Already started";
      const message = runOutcome(run, null, null, now);
      if (run.status === "canceled") return message;
      popUps.failed(message);
      return null;
    });

  const cancelRun = (occurrence: TriggerOccurrence) =>
    act(() => schedulesClient(client).endRun(occurrence));

  const archive = () =>
    act(async () => {
      setConfirmingArchive(false);
      await client.dispatch({
        idempotencyKey: mutationIdempotencyKey(`trigger-status:${trigger.id}`),
        status: "archived",
        triggerId: trigger.id,
        type: "trigger.status.set",
      });
      void navigate("/automations");
      return `Archived “${trigger.name}”`;
    });

  const changeTime = (at: string, expectedRevisionId: TriggerRevisionId) => {
    if (changeTimeInFlightRef.current) return;
    const session = changeTimeSessionRef.current;
    const isCurrentSession = () =>
      changeTimeSessionRef.current === session && changingTimeRef.current;
    changeTimeInFlightRef.current = true;
    void act(async () => {
      try {
        if (!schedule || schedule.kind !== "at") return null;
        let saved;
        try {
          saved = await client.dispatch({
            idempotencyKey: mutationIdempotencyKey(`trigger-update:${trigger.id}`),
            input: {
              expectedRevisionId,
              source: { kind: "schedule", schedule: { ...schedule, at } },
            },
            triggerId: trigger.id,
            type: "trigger.update",
          });
        } catch (error) {
          if (classifyClientFailure(error).code === "conflict") {
            if (isCurrentSession()) setTimeConflicted(true);
            await refresh().catch(() => undefined);
            if (!isCurrentSession()) return null;
            const latest = schedulesClient(client).detail(trigger.id).getSnapshot()
              .data?.definition;
            if (latest?.trigger.status === "archived") {
              setChangingTimeOpen(false);
              throw new Refusal("This reminder was archived.", true);
            }
            if (latest && reminderNeedsRepair(latest)) {
              setChangingTimeOpen(false);
              throw new Refusal("This reminder needs repair before its time can be changed.", true);
            }
            if (
              latest &&
              (latest.revision.source.kind !== "schedule" ||
                latest.revision.source.schedule.kind !== "at")
            ) {
              setChangingTimeOpen(false);
              throw new Refusal(
                "This reminder changed and can no longer be rescheduled here.",
                true,
              );
            }
            if (latest && latest.revision.id !== expectedRevisionId) {
              throw new Refusal(
                "This reminder changed. Cancel and reopen Change time to see the latest time.",
                true,
              );
            }
            throw new Refusal(
              "This reminder changed elsewhere. Wait for it to refresh, then Cancel and reopen Change time.",
              true,
            );
          }
          throw error;
        }
        await refresh();
        if (isCurrentSession()) setChangingTimeOpen(false);
        if (saved.type === "trigger.update" && saved.trigger.status === "paused") {
          return "Time saved. Choose Resume to turn the reminder back on.";
        }
        return `Moved to ${formatMoment(at, Date.now(), true)}`;
      } finally {
        changeTimeInFlightRef.current = false;
      }
    });
  };

  const canResume = trigger.status === "paused" && !elapsed && !needsRepair;
  const pauseNotice = automationPauseNotice(summary);
  const canRun = showRunNow(summary.source, trigger.pauseReason);
  const occupied = detail.occurrences.some(
    ({ status }) => status === "running" || status === "pending",
  );

  return (
    <>
      <PageHeader
        back={<BackToAutomations />}
        description={statusSentence({ summary, machine, now, problem })}
        title={trigger.name}
      />

      <AutomationAsks threadId={trigger.anchorThreadId} />

      {problem ? (
        <ProblemNotice
          conversation={conversation}
          conversationTitle={conversationTitle}
          detail={detail}
          problem={problem}
          timeHelp={needsRepair ? null : reminderTimeHelp(summary, now, "web")}
        />
      ) : null}

      {archived ? null : (
        <div className="automation-actions">
          {onceAt !== null ? (
            <button
              aria-expanded={changingTime}
              className={`btn btn--small${problem ? " btn--primary" : ""}`}
              disabled={pending}
              onClick={() => setChangingTimeOpen(!changingTime)}
              type="button"
            >
              <Icon name="clock" /> Change time
            </button>
          ) : null}
          {canRun ? (
            <button
              className="btn btn--small"
              disabled={pending || occupied}
              onClick={() => void runNow()}
              type="button"
            >
              Run now
            </button>
          ) : null}
          {trigger.status === "active" || canResume ? (
            <button
              aria-describedby={pauseNotice ? "automation-pause-note" : undefined}
              aria-disabled={pending}
              className={`btn btn--small${canResume && problem ? " btn--primary" : ""}`}
              onClick={(event) => {
                if (!pending && event.detail < 2) void setStatus(canResume ? "active" : "paused");
              }}
              type="button"
            >
              {canResume ? "Resume" : "Pause"}
            </button>
          ) : null}
          <button
            aria-haspopup="dialog"
            className="btn btn--small btn--ghost btn--danger"
            disabled={pending}
            onClick={() => setConfirmingArchive(true)}
            ref={archiveRef}
            type="button"
          >
            Archive
          </button>
          {confirmingArchive && archiveRef.current ? (
            <Popover
              anchor={archiveRef.current}
              className="automation-confirm"
              label={`Archive ${trigger.name}?`}
              onClose={() => setConfirmingArchive(false)}
              role="dialog"
            >
              <p className="automation-confirm__question">Archive “{trigger.name}”?</p>
              <p className="automation-confirm__detail">{automationArchiveNotice(trigger.kind)}</p>
              <div className="automation-confirm__actions">
                <button
                  className="btn btn--small btn--ghost"
                  data-autofocus
                  onClick={() => setConfirmingArchive(false)}
                  type="button"
                >
                  Keep it
                </button>
                <button
                  className="btn btn--small btn--danger"
                  onClick={() => void archive()}
                  type="button"
                >
                  Archive
                </button>
              </div>
            </Popover>
          ) : null}
          {pauseNotice ? (
            <span className="field__hint" id="automation-pause-note">
              {pauseNotice}
            </span>
          ) : null}
        </div>
      )}

      {changingTime && !archived && onceAt !== null ? (
        <ChangeTimeForm
          conflicted={timeConflicted}
          current={onceAt}
          now={now}
          onCancel={() => setChangingTimeOpen(false)}
          onRefresh={() => void refresh().catch(() => undefined)}
          onSave={(at, revisionId) => changeTime(at, revisionId)}
          pending={pending}
          revisionId={detail.revision.id}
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
            <AreaLink className="automation-facts__link" to={conversation}>
              <Icon name="message" />
              {detail.anchorThread?.title ?? conversationTitle}
            </AreaLink>
            <span className="automation-facts__note">Where it runs and talks to you</span>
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

      {shape === "watch" ? null : (
        <RecentRuns
          occurrences={occurrences}
          downstreamRunsTruncated={detail.downstreamRunsTruncated}
          disabled={pending || archived}
          now={now}
          onCancel={(occurrence) => void cancelRun(occurrence)}
        />
      )}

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
                (error as { readonly reason?: unknown }).reason === "automation-secrets-unreadable"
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
                (error as { readonly reason?: unknown }).reason === "automation-secrets-unreadable"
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
  readonly summary: ScheduleItem;
  readonly machine: string | null;
  readonly now: number;
  readonly problem: string | null;
}): string {
  const { summary, machine, now, problem } = input;
  const { latestOccurrence: latest, source } = summary;
  if (summary.status === "archived") return "Archived. No new runs can start.";
  if (latest?.status === "pending" && problem) return "Waiting to run.";
  if (latest?.status === "pending" || latest?.status === "running") {
    const run = latestRun(latest, now);
    if (run?.text === "Waiting for its computer") return "Waiting for its computer to run it.";
    if (run) return `${run.text}.`;
  }
  if (summary.status === "paused") {
    return summary.pauseReason || source.kind === "watch"
      ? `${summary.statusWord}.`
      : "Paused. It won’t run automatically.";
  }
  if (
    problem &&
    source.kind === "schedule" &&
    source.schedule.kind === "at" &&
    reminderTimePassed(source, now)
  ) {
    return `It was due ${formatMoment(source.schedule.at, now, true)}.`;
  }
  if (source.kind === "webhook") return "It runs each time its webhook is called.";
  if (source.kind === "watch") {
    return machine
      ? `It keeps running on ${machine}, watching for changes.`
      : "It keeps running, watching for changes.";
  }
  return source.schedule.kind === "cron"
    ? "It runs on its schedule until you pause or archive it."
    : "It’s scheduled to run once.";
}

/** What went wrong, the program's own words for it, and where Opensteer can help fix it. */
function ProblemNotice({
  conversation,
  conversationTitle,
  detail,
  problem,
  timeHelp,
}: {
  readonly conversation: string;
  readonly conversationTitle: string;
  readonly detail: TriggerDetail;
  readonly problem: string;
  readonly timeHelp: string | null;
}) {
  const latest = detail.occurrences[0];
  const reported =
    detail.activation?.lastError ??
    (latest?.status === "failed" ? triggerOccurrenceErrorMessage(latest.error) : null);
  return (
    <InlineFailure>
      <div className="automation-problem__body">
        <p className="automation-problem__what">{problem}</p>
        {reported ? <InlineFailure>{reported.trim()}</InlineFailure> : null}
        <p className="automation-problem__help">
          {timeHelp ?? (
            <>
              Ask Opensteer in <AreaLink to={conversation}>{conversationTitle}</AreaLink> to look
              into it, or change it here.
            </>
          )}
        </p>
      </div>
    </InlineFailure>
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
        <span style={{ whiteSpace: "pre-line" }}>
          {describeRepeating(source.schedule, "detail")}
        </span>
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
  if (shape === "watch" && detail.trigger.status !== "active") {
    return inactiveWatchDescription(detail.activation);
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
  conflicted,
  current,
  now,
  onCancel,
  onRefresh,
  onSave,
  pending,
  revisionId,
}: {
  readonly conflicted: boolean;
  readonly current: string;
  readonly now: number;
  readonly onCancel: () => void;
  readonly onRefresh: () => void;
  readonly onSave: (at: string, expectedRevisionId: TriggerRevisionId) => void;
  readonly pending: boolean;
  readonly revisionId: TriggerRevisionId;
}) {
  const [expectedRevisionId] = useState(revisionId);
  const [initialInstant] = useState(() => {
    const parsed = Date.parse(current);
    return Number.isFinite(parsed) && parsed > now
      ? current
      : new Date(nextHour(now)).toISOString();
  });
  const [edited, setEdited] = useState<TimeEdit | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const activeZone = currentTimeZone();
  const renderedZoneRef = useRef(activeZone);
  useEffect(() => {
    renderedZoneRef.current = activeZone;
  }, [activeZone]);

  const stale = revisionId !== expectedRevisionId;

  const value = edited ? edited.value : toLocalInput(Date.parse(initialInstant));
  const zoneChanged = edited !== null && edited.value.trim() !== "" && edited.zone !== activeZone;
  const activeZoneLabel = timeZoneLabel(activeZone);
  const fromZoneLabel = zoneChanged ? distinctZoneLabel(edited.zone, activeZone) : activeZoneLabel;
  const toZoneLabel = zoneChanged ? distinctZoneLabel(activeZone, edited.zone) : activeZoneLabel;
  const converted = zoneChanged ? convertLocalDateTime(edited, activeZone) : null;

  const convertToCurrentZone = () => {
    if (!edited) return;
    const next = convertLocalDateTime(edited, currentTimeZone());
    if (next === null) return;
    setEdited(next);
    setInvalid(null);
  };

  const keepInCurrentZone = () => {
    if (!edited) return;
    setEdited({ value: edited.value, zone: currentTimeZone() });
    setInvalid(null);
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const submitZone = currentTimeZone();
    if (edited !== null) {
      if (edited.value.trim() === "") {
        setInvalid("Choose a date and time.");
        return;
      }
      if (edited.zone !== submitZone) {
        setInvalid(zoneChangeMessage(edited.zone, submitZone));
        return;
      }
    }
    const atIso =
      edited === null ? initialInstant : (edited.instant ?? parseLocalDateTimeToIso(edited.value));
    const atMs = atIso === null ? Number.NaN : Date.parse(atIso);
    if (!Number.isFinite(atMs) || atIso === null) {
      setInvalid("Choose a date and time.");
      return;
    }
    if (atMs <= Date.now()) {
      setInvalid("Choose a time that hasn’t passed yet.");
      return;
    }
    setInvalid(null);
    onSave(atIso, expectedRevisionId);
  };

  const zoneActions = zoneChanged ? (
    <div className="automation-time__actions">
      {converted !== null ? (
        <button
          className="btn btn--small btn--ghost"
          disabled={pending}
          onClick={convertToCurrentZone}
          type="button"
        >
          Convert to {toZoneLabel}
        </button>
      ) : null}
      <button
        className="btn btn--small btn--ghost"
        disabled={pending}
        onClick={keepInCurrentZone}
        type="button"
      >
        Keep as {toZoneLabel}
      </button>
    </div>
  ) : null;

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
          onChange={(event) => {
            const nextValue = event.currentTarget.value;
            const shownZone = renderedZoneRef.current;
            setEdited((current) => {
              if (nextValue.trim() === "") return { value: nextValue, zone: shownZone };
              const zone =
                current !== null && current.value.trim() !== "" && current.zone !== shownZone
                  ? current.zone
                  : shownZone;
              return { value: nextValue, zone };
            });
            setInvalid(null);
          }}
          required
          type="datetime-local"
          value={value}
        />
        <span className="field__hint">
          {zoneChanged
            ? `Typed in ${fromZoneLabel}; now in ${toZoneLabel}`
            : `In ${activeZoneLabel}`}
        </span>
      </label>
      <div className="automation-time__actions">
        <button className="btn btn--small btn--ghost" onClick={onCancel} type="button">
          Cancel
        </button>
        <button className="btn btn--small btn--primary" disabled={pending} type="submit">
          {pending ? "Saving…" : "Save time"}
        </button>
      </div>
      {(stale || conflicted) && !pending ? (
        <Notice live>
          {stale ? (
            "This reminder changed. Cancel and reopen Change time to see the latest time."
          ) : (
            <>
              <span>
                This reminder changed elsewhere, and the latest time hasn’t loaded yet. Wait for it
                to refresh, then Cancel and reopen Change time.
              </span>
              <button className="btn btn--small btn--ghost" onClick={onRefresh} type="button">
                Refresh
              </button>
            </>
          )}
        </Notice>
      ) : null}
      {zoneChanged && !invalid ? (
        <Notice live>
          <span>{zoneChangeMessage(edited.zone, activeZone)}</span>
          {zoneActions}
        </Notice>
      ) : null}
      {invalid ? (
        <InlineFailure>
          <span>{invalid}</span>
          {zoneActions}
        </InlineFailure>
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

function currentTimeZone(): string {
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

/**
 * Each run, newest first: when, how it went, and where Opensteer answered.
 * A run that is still waiting can be canceled; the program's raw output is
 * folded under each run for whoever wants it.
 */
function RecentRuns({
  occurrences,
  downstreamRunsTruncated,
  disabled,
  now,
  onCancel,
}: {
  readonly occurrences: ScheduleDetail["occurrences"];
  readonly downstreamRunsTruncated: boolean;
  readonly disabled: boolean;
  readonly now: number;
  readonly onCancel: (occurrence: TriggerOccurrence) => void;
}) {
  return (
    <section aria-labelledby="automation-runs" className="automations-group">
      <h2 className="automations-group__title" id="automation-runs">
        Recent runs
      </h2>
      {downstreamRunsTruncated ? (
        <p className="automations-group__hint">Some task results aren’t listed.</p>
      ) : null}
      <div className="automations-list">
        {occurrences.length === 0 ? (
          <p className="automations-list__empty">It hasn’t run yet.</p>
        ) : (
          occurrences.map((run) => (
            <RunRow
              disabled={disabled}
              key={run.occurrence.id}
              now={now}
              run={run}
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
  now,
  run,
  onCancel,
}: {
  readonly disabled: boolean;
  readonly now: number;
  readonly run: ScheduleDetail["occurrences"][number];
  readonly onCancel: (occurrence: TriggerOccurrence) => void;
}) {
  const { occurrence, outcome, output, replies } = run;
  const glyph = runGlyph[occurrence.status];
  const { at, when, due } = automationRunTime(occurrence, now);
  const control = runControl(occurrence);
  const reply = replies.length === 1 ? replies[0] : undefined;
  const error = run.error?.trim().split("\n", 1)[0] || null;
  return (
    <div className="automation-run">
      <span className={`automation-run__glyph automation-run__glyph--${glyph.tone}`}>
        <Icon name={glyph.icon} />
      </span>
      <div className="automation-run__body">
        <span className="automation-run__head">
          <time dateTime={at} title={formatFullMoment(at)}>
            {when}
          </time>
          {due ? <span className="automation-run__source">{due}</span> : null}
          {occurrence.event.source.kind === "manual" ? (
            <span className="automation-run__source">Manual run</span>
          ) : null}
        </span>
        <span className="automation-run__outcome">
          {outcome}
          {error ? (
            occurrence.status === "canceled" ? (
              <span>{error}</span>
            ) : (
              <InlineFailure>{error}</InlineFailure>
            )
          ) : null}
        </span>
        {replies.length > 1
          ? replies.map((task) => (
              <AreaLink
                className="automation-run__reply"
                key={task.run.id}
                to={conversationPath(task.run.threadId, task.run.seedInputId)}
              >
                {task.outcome}
              </AreaLink>
            ))
          : null}
        {occurrence.outputPrunedAt ? (
          <span className="automation-run__outcome">{output}</span>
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
          Open task
        </AreaLink>
      ) : null}
      {control ? (
        <button
          className="btn btn--small"
          disabled={disabled}
          onClick={() => onCancel(occurrence)}
          type="button"
        >
          {control}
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
          {archived ? null : (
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
          <Notice live>These secrets can no longer be read.</Notice>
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
              {invalid ? <InlineFailure>{invalid}</InlineFailure> : null}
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
