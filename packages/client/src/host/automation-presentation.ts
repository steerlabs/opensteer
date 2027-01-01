import type { TriggerOccurrence } from "@opensteer/triggers/models";
import { tasksOffLabel } from "./thread-activity.js";
import type { EnvironmentSummary, TriggerDetail } from "./client.js";
import cronstrue from "cronstrue";
import { cronLimitReason, shortCronFields } from "@opensteer/triggers/bounds";
import type { TriggerSchedule, TriggerSource, TriggerSummary } from "@opensteer/triggers/models";

/** A pending invocation stays on the computer chosen when it was queued,
 * even if the task has since moved. A sent command may already be running. */
function pendingScriptWait(
  occurrence: {
    status: string;
    sent?: boolean | undefined;
    environmentId?: string | undefined;
  } | null,
  environments: readonly EnvironmentSummary[],
) {
  if (occurrence?.status !== "pending" || occurrence.sent !== false || !occurrence.environmentId)
    return null;
  return tasksOffLabel(environments.find(({ id }) => id === occurrence.environmentId));
}
export function withAutomationWait(
  summary: TriggerSummary,
  environments: readonly EnvironmentSummary[],
): TriggerSummary {
  if (summary.status !== "active" || summary.waitingReason) return summary;
  const waitingReason = pendingScriptWait(summary.latestOccurrence, environments);
  return waitingReason ? { ...summary, waitingReason } : summary;
}

/** What an automation is, told by when it runs. */
export type AutomationShape = "once" | "repeating" | "webhook" | "watch";

export function automationShape(source: TriggerSource): AutomationShape {
  if (source.kind === "webhook") return "webhook";
  if (source.kind === "watch") return "watch";
  return source.schedule.kind === "at" ? "once" : "repeating";
}

/** A manual run is separate from a scheduled reminder and would leave it armed. */
export function showRunNow(source: TriggerSource, pauseReason: string | null): boolean {
  if (pauseReason) return false;
  const shape = automationShape(source);
  return shape === "repeating" || shape === "webhook";
}

export const automationGlyph = {
  once: "clock",
  repeating: "repeat",
  webhook: "bolt",
  watch: "eye",
} as const satisfies Record<AutomationShape, string>;

export type AutomationGroup = "attention" | "upcoming" | "repeating" | "events" | "paused";

export const upcomingReminderNote =
  "A reminder leaves this list when its scheduled run succeeds. Any messages stay in their conversations.";

/** The page's sections, in the order a person reads them. */
export const automationGroups: readonly { readonly id: AutomationGroup; readonly title: string }[] =
  [
    { id: "attention", title: "Needs attention" },
    { id: "upcoming", title: "Coming up" },
    { id: "repeating", title: "Repeating" },
    { id: "events", title: "When something happens" },
    { id: "paused", title: "Paused" },
  ];

/** What placing an automation reads, so the web's summaries and the phone's items share it. */
export type PlaceableAutomation = Pick<
  TriggerSummary,
  "latestOccurrence" | "name" | "nextFireAt" | "pauseReason" | "source" | "status" | "updatedAt"
> & {
  readonly waitingReason?: string | null | undefined;
  readonly watch?: TriggerSummary["watch"] | undefined;
};

export interface AutomationPlacement {
  readonly group: AutomationGroup;
  /** What is wrong, in plain words; set exactly when the group is "attention". */
  readonly problem: string | null;
}

/**
 * Where one automation belongs. Something needs its owner when Opensteer
 * paused it, when its last run failed, or when a reminder missed its scheduled time.
 */
export function placeAutomation(summary: PlaceableAutomation, now: number): AutomationPlacement {
  const shape = automationShape(summary.source);
  if (summary.status === "paused") {
    if (reminderTimePassed(summary.source, now)) {
      return attention([reminderTimeWarning, summary.pauseReason].filter(Boolean).join(" "));
    }
    if (summary.pauseReason) return attention(summary.pauseReason);
    return { group: "paused", problem: null };
  }
  if (summary.waitingReason) return attention(summary.waitingReason);
  // Any active automation whose computer lost contact mid-firing needs its owner's attention
  // rather than looking healthy (AA12 / AB6).
  if (summary.latestOccurrence?.status === "running" && summary.latestOccurrence.contactLostAt) {
    return attention(
      `Running as far as Opensteer knows — contact lost ${formatMoment(summary.latestOccurrence.contactLostAt, now, true)}.`,
    );
  }
  if (summary.watch?.observed === "halted") {
    return attention(
      "Stopped and will not restart until you pause and resume it — check its computer for leftover processes.",
    );
  }
  if (
    summary.watch?.contactLostAt &&
    summary.watch.observed !== "stopped" &&
    summary.watch.observed !== "expired"
  ) {
    return attention(
      `Computer out of contact since ${formatMoment(summary.watch.contactLostAt, now, true)} — the script may still be running there.`,
    );
  }
  // Its task hears once that it started failing; the list says so for as long as it fails.
  if (shape !== "once" && summary.latestOccurrence?.status === "failed")
    return attention(
      `It failed the last time it ran${exitCodeSuffix(summary.latestOccurrence.exitCode)}.`,
    );
  if (shape === "repeating") return { group: "repeating", problem: null };
  if (shape === "webhook" || shape === "watch") return { group: "events", problem: null };
  if (summary.nextFireAt) return { group: "upcoming", problem: null };
  switch (summary.latestOccurrence?.status) {
    case "pending":
      return { group: "upcoming", problem: null };
    case "running":
      return { group: "upcoming", problem: null };
    case "failed":
      return attention(
        `It failed when it ran${exitCodeSuffix(summary.latestOccurrence.exitCode)}.`,
      );
    case "unknown":
      return attention(
        summary.latestOccurrence.exitCode !== null &&
          summary.latestOccurrence.exitCode !== undefined
          ? `It ended without saying whether its effect happened${exitCodeSuffix(summary.latestOccurrence.exitCode)}.`
          : summary.latestOccurrence.error &&
              /computer was removed/iu.test(summary.latestOccurrence.error)
            ? "Its computer was removed while it was running."
            : "We don’t know whether this reminder ran.",
      );
    case "canceled":
      return attention(
        summary.latestOccurrence.sent
          ? `It was stopped while running${exitCodeSuffix(summary.latestOccurrence.exitCode)}.`
          : "It was canceled before it ran.",
      );
    case "succeeded":
    case undefined:
      return attention(reminderTimeWarning);
  }
}

function attention(problem: string): AutomationPlacement {
  return { group: "attention", problem };
}

const reminderTimeWarning = "Its scheduled time has passed.";

export function reminderTimePassed(source: TriggerSource, now: number): boolean {
  return (
    source.kind === "schedule" &&
    source.schedule.kind === "at" &&
    Date.parse(source.schedule.at) <= now
  );
}

/** A reminder without a script needs repair before the Home accepts a time edit or Resume. */
export function reminderNeedsRepair({ revision }: TriggerDetail): boolean {
  return revision.script === null && automationShape(revision.source) === "once";
}

/** An elapsed reminder can still be queued or running. Only suggest a new time
 * for a missed or failed reminder, or one that can't resume at its original time. */
export function reminderTimeHelp(
  reminder: PlaceableAutomation,
  now: number,
  surface: "web" | "mobile",
): string | null {
  if (
    reminder.status === "archived" ||
    reminder.nextFireAt ||
    !reminderTimePassed(reminder.source, now)
  )
    return null;
  if (
    reminder.status === "active" &&
    reminder.latestOccurrence &&
    reminder.latestOccurrence.status !== "failed"
  )
    return null;
  const action =
    surface === "mobile" ? "Use Change time on the web or your Mac" : "Choose Change time";
  return reminder.status === "paused"
    ? `${action}, then choose Resume.`
    : `${action} to set a new time.`;
}

export interface AutomationSection<Item extends PlaceableAutomation = TriggerSummary> {
  readonly id: AutomationGroup;
  readonly items: readonly { readonly item: Item; readonly problem: string | null }[];
  readonly title: string;
}

/** The non-empty sections, each ordered the way a person scans it. */
export function sectionAutomations<Item extends PlaceableAutomation>(
  items: readonly Item[],
  now: number,
): readonly AutomationSection<Item>[] {
  const placed = items.map((item) => {
    const { group, problem } = placeAutomation(item, now);
    // The warning takes the place of the status in a list row.
    if (item.status === "paused" && reminderTimePassed(item.source, now)) {
      return {
        group,
        item,
        problem: `${scheduleStatusWord(item.status, item.pauseReason)}. ${problem}`,
      };
    }
    return { group, item, problem };
  });
  return automationGroups.flatMap(({ id, title }) => {
    const members = placed
      .filter(({ group }) => group === id)
      .sort((left, right) => compareWithin(id, left.item, right.item))
      .map(({ item, problem }) => ({ item, problem }));
    return members.length > 0 ? [{ id, items: members, title }] : [];
  });
}

function compareWithin(
  group: AutomationGroup,
  left: PlaceableAutomation,
  right: PlaceableAutomation,
): number {
  if (group === "upcoming" || group === "repeating") {
    // What is happening now comes first, then the soonest.
    const when = (item: PlaceableAutomation) =>
      item.nextFireAt ? Date.parse(item.nextFireAt) : Number.NEGATIVE_INFINITY;
    return when(left) - when(right) || left.name.localeCompare(right.name);
  }
  if (group === "attention") return right.updatedAt.localeCompare(left.updatedAt);
  return left.name.localeCompare(right.name);
}

const dayMilliseconds = 86_400_000;

export function startOfDay(time: number): number {
  const day = new Date(time);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

// Intl captures the default zone at construction. A tab can outlive a change of zone,
// so resolve it when formatting, just as startOfDay does for the relative day.
function localFormatter(options: Intl.DateTimeFormatOptions) {
  return (time: number) => new Intl.DateTimeFormat(undefined, options).format(time);
}

const clock = localFormatter({ hour: "numeric", minute: "2-digit" });
const weekday = localFormatter({ weekday: "short" });
const monthDay = localFormatter({ day: "numeric", month: "short" });
const monthDayYear = localFormatter({
  day: "numeric",
  month: "short",
  year: "numeric",
});
const fullDate = localFormatter({
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  month: "long",
  weekday: "long",
  year: "numeric",
  timeZoneName: "short",
});

/**
 * A moment as people say it: "Today, 6:00 PM", "Tomorrow, 9:00 AM",
 * "Fri, 10:00 AM" within the week, then the date. Mid-sentence, the relative
 * days are lowercase: "last ran today, 8:00 AM".
 */
export function formatMoment(iso: string, now: number, midSentence = false): string {
  const time = Date.parse(iso);
  const days = Math.round((startOfDay(time) - startOfDay(now)) / dayMilliseconds);
  const at = clock(time);
  const relative =
    days === 0 ? "Today" : days === 1 ? "Tomorrow" : days === -1 ? "Yesterday" : null;
  if (relative) return `${midSentence ? relative.toLowerCase() : relative}, ${at}`;
  if (Math.abs(days) < 7) return `${weekday(time)}, ${at}`;
  const date =
    new Date(time).getFullYear() === new Date(now).getFullYear()
      ? monthDay(time)
      : monthDayYear(time);
  return `${date}, ${at}`;
}

/** The unambiguous moment, for a title attribute or a detail line. */
export function formatFullMoment(iso: string): string {
  return fullDate(Date.parse(iso));
}

/** How long until a moment within the next day: "in 12 min", "in 2 h 14 min". */
export function formatCountdown(iso: string, now: number): string | null {
  const minutes = Math.ceil((Date.parse(iso) - now) / 60_000);
  if (minutes <= 0) return "due now";
  if (minutes < 60) return `in ${minutes} min`;
  if (minutes >= 24 * 60) return null;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `in ${hours} h` : `in ${hours} h ${rest} min`;
}

/**
 * When it runs next, for a list's narrow right-hand column: the countdown
 * while it is today ("in 4 min" over "4:35 PM"), then the day over the time.
 */
export function formatNextRun(
  iso: string,
  now: number,
): { readonly day: string; readonly time: string } {
  const time = Date.parse(iso);
  const at = clock(time);
  const days = Math.round((startOfDay(time) - startOfDay(now)) / dayMilliseconds);
  if (days <= 0) return { day: formatCountdown(iso, now) ?? "Today", time: at };
  if (days === 1) return { day: "Tomorrow", time: at };
  if (days < 7) return { day: weekday(time), time: at };
  return {
    day:
      new Date(time).getFullYear() === new Date(now).getFullYear()
        ? monthDay(time)
        : monthDayYear(time),
    time: at,
  };
}

/** How often or on what it runs, as a row's second line says it. */
export function describeCadence(source: TriggerSource, machine: string | null): string {
  if (source.kind !== "schedule") return describeEvent(source.kind, machine);
  return source.schedule.kind === "cron" ? describeRepeating(source.schedule) : "Once";
}

const viewerUses24Hours =
  new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12 === false;

/** The name people know it by; as it is written while it is still being typed, or unknown here. */
function timeZoneName(timeZone: string): string {
  try {
    return (
      new Intl.DateTimeFormat(undefined, { timeZone, timeZoneName: "longGeneric" })
        .formatToParts()
        .find(({ type }) => type === "timeZoneName")?.value ?? timeZone
    );
  } catch {
    return timeZone;
  }
}

/**
 * When a repeating schedule runs, in words: "At 8:00 AM, Monday through
 * Friday". The schedule keeps its own time zone; it is named only when it is
 * not the reader's, so "8:00 AM" never silently means someone else's morning.
 */
export function describeRepeating(
  schedule: Extract<TriggerSchedule, { kind: "cron" }>,
  view?: "detail",
): string {
  const reason = cronLimitReason(schedule.expression);
  if (reason) return reason;
  let words: string;
  try {
    words = cronstrue.toString(schedule.expression, {
      trimHoursLeadingZero: true,
      use24HourTimeFormat: viewerUses24Hours,
      verbose: false,
    });
  } catch {
    // The Host validated the expression with its own parser; one this library
    // cannot put into words is still shown exactly as written.
    words = `On the schedule ${schedule.expression}`;
  }
  const viewerTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zone = timeZoneName(schedule.timezone);
  const description = zone === timeZoneName(viewerTimeZone) ? words : `${words} (${zone})`;
  return view === "detail" && shortCronFields(schedule.expression)
    ? `${description}\nThis schedule is missing a part, so it runs once at the first matching time. Check it.`
    : description;
}

/** How an event-driven automation starts, in words. */
export function describeEvent(shape: "webhook" | "watch", machine: string | null): string {
  if (shape === "webhook") return "When its webhook is called";
  return machine ? `Watching continuously on ${machine}` : "Watching continuously";
}

export type Tone = "ok" | "warn" | "bad" | "accent" | "muted";

/**
 * What a watch is doing right now. It restarts on its own after a crash and
 * pauses after repeated ones, so only those states need words beyond "Watching".
 */
export function watchState(
  observed: NonNullable<TriggerSummary["watch"]>["observed"],
  contactLostAt?: string | null,
  now?: number,
): {
  readonly text: string;
  readonly tone: Tone;
} {
  if (
    contactLostAt &&
    (observed === "starting" || observed === "running" || observed === "backoff")
  ) {
    return {
      text:
        now !== undefined
          ? `Computer out of contact since ${formatMoment(contactLostAt, now, true)} — may still be running`
          : "Computer out of contact — may still be running",
      tone: "warn",
    };
  }
  switch (observed) {
    case "running":
      return { text: "Watching", tone: "ok" };
    case "starting":
      return { text: "Starting", tone: "muted" };
    case "backoff":
      return { text: "Restarting after it stopped", tone: "warn" };
    case "halted":
      return { text: "Stopped — needs attention", tone: "bad" };
    case "expired":
      return { text: "Waiting for its computer", tone: "warn" };
    case "stopped":
      return { text: "Stopped", tone: "muted" };
  }
}

/** After a minute, say what a queued run is waiting for. */
function pendingRun(createdAt: string, now: number): { text: string; tone: Tone } {
  return now - Date.parse(createdAt) < 60_000
    ? { text: "Queued", tone: "accent" }
    : { text: "Waiting for its computer", tone: "warn" };
}

function exitCodeSuffix(exitCode: number | null | undefined): string {
  return exitCode !== null && exitCode !== undefined ? ` (exit ${exitCode})` : "";
}

/** How the latest run went, in a few words, for a row's second line. */
export function latestRun(
  occurrence: TriggerSummary["latestOccurrence"],
  now: number,
): { readonly text: string; readonly tone: Tone } | null {
  if (!occurrence) return null;
  const exit = exitCodeSuffix(occurrence.exitCode);
  switch (occurrence.status) {
    case "succeeded":
      return {
        text: `Last ran ${formatMoment(occurrence.completedAt ?? occurrence.createdAt, now, true)}`,
        tone: "ok",
      };
    case "failed":
      return { text: `Last run failed${exit}`, tone: "bad" };
    case "unknown":
      return { text: `Last run outcome unknown${exit}`, tone: "warn" };
    case "canceled":
      return {
        text: occurrence.sent ? `Last run stopped${exit}` : "Last run canceled",
        tone: "muted",
      };
    case "running":
      return occurrence.contactLostAt
        ? {
            text: `Running — contact lost ${formatMoment(occurrence.contactLostAt, now, true)}`,
            tone: "warn",
          }
        : { text: "Running now", tone: "accent" };
    case "pending":
      return pendingRun(occurrence.createdAt, now);
  }
}

export function runControl(
  occurrence: TriggerOccurrence,
): "Stop" | "Cancel" | "Mark unknown" | null {
  if (occurrence.status === "pending") return "Cancel";
  if (occurrence.status !== "running") return null;
  if (occurrence.contactLostAt) return "Mark unknown";
  if (
    occurrence.error &&
    typeof occurrence.error === "object" &&
    "stopRequested" in occurrence.error
  )
    return null;
  return occurrence.canStop && occurrence.event.source.kind === "manual" ? "Stop" : null;
}

/** The queue time can be well before a sleeping computer starts its run. */
export function automationRunTime(occurrence: TriggerOccurrence, now: number) {
  const at = occurrence.startedAt ?? occurrence.createdAt;
  const source = occurrence.event.source;
  const due =
    occurrence.ranLate && source.kind === "schedule"
      ? `Due ${formatMoment(source.scheduledFor, now, true)}`
      : null;
  return { at, when: formatMoment(at, now), due };
}

export function runOutcome(
  occurrence: TriggerOccurrence,
  replyIn: string | null,
  replyStatus: TriggerDetail["downstreamRuns"][number]["run"]["status"] | null,
  now: number,
  environments: readonly EnvironmentSummary[] = [],
): string {
  const wait = pendingScriptWait(occurrence, environments);
  if (wait) return wait;
  const exit = exitCodeSuffix(occurrence.exitCode);
  switch (occurrence.status) {
    case "pending":
      return pendingRun(occurrence.createdAt, now).text;
    case "running":
      return occurrence.contactLostAt
        ? `Running as far as Opensteer knows — contact lost ${formatMoment(occurrence.contactLostAt, now, true)}`
        : "Running now";
    case "canceled":
      return occurrence.sent ? `Stopped${exit}` : "Canceled";
    case "failed":
      return `Failed${exit}`;
    case "unknown":
      return `Outcome unknown${exit}`;
    case "succeeded":
      if (replyIn === null || replyStatus === null) return "Finished";
      return automationReplyOutcome(replyIn, replyStatus);
  }
}

export function automationReplyOutcome(
  replyIn: string,
  replyStatus: TriggerDetail["downstreamRuns"][number]["run"]["status"],
): string {
  switch (replyStatus) {
    case "queued":
      return `Queued in ${replyIn}`;
    case "starting":
      return `Starting in ${replyIn}`;
    case "waiting":
      return `Waiting in ${replyIn}`;
    case "completed":
      return `Opensteer replied in ${replyIn}`;
    case "failed":
    case "interrupted":
      return `Opensteer couldn’t finish in ${replyIn}`;
    case "running":
      return `Opensteer is working in ${replyIn}`;
  }
}

export const prunedOutputNotice = "Opensteer no longer keeps this firing's output.";

/** A firing's own output: what it printed or returned, or a notice when Opensteer no longer keeps it. */
export function runOutput(occurrence: TriggerOccurrence): string | null {
  if (occurrence.outputPrunedAt) return prunedOutputNotice;
  const parts = [
    occurrence.stdout.trim(),
    occurrence.stderr.trim(),
    occurrence.result === null ? "" : JSON.stringify(occurrence.result, null, 2),
  ].filter(Boolean);
  return parts.length > 0 ? parts.join("\n\n") : null;
}

const watchStopWarning = "The watch may still be running.";

/** A stop request can reach the Home before its computer confirms the stop. */
export function watchStopUnconfirmed(activation: TriggerDetail["activation"]): boolean {
  return (
    activation !== null && activation.observed !== "stopped" && activation.observed !== "expired"
  );
}

export function inactiveWatchDescription(activation: TriggerDetail["activation"]): string {
  return watchStopUnconfirmed(activation) ? watchStopWarning : "Continuous watch";
}

/** A watch runs continuously and has no queue of individual runs. */
function stopEffects(kind: TriggerSummary["kind"]): string {
  return kind === "watch"
    ? `asks the watch to stop and closes its pending approval requests. ${watchStopWarning}`
    : "cancels queued runs, asks running ones to stop and closes this automation’s pending approval requests.";
}

export function automationPauseNotice(
  automation: Pick<TriggerSummary, "kind" | "status" | "source">,
): string | undefined {
  if (automation.status !== "active") return undefined;
  return showRunNow(automation.source, null)
    ? "Pausing stops everything it's doing now. You can still run it once yourself."
    : `Pausing ${stopEffects(automation.kind)}`;
}

export function automationArchiveNotice(kind: TriggerSummary["kind"]): string {
  const history = kind === "watch" ? "logs" : "run history";
  return `Archiving removes it from the list and permanently prevents new runs. It ${stopEffects(kind)} The script, ${history}, messages and saved secrets stay. You can still remove secrets.`;
}

export function scheduleStatusWord(
  status: TriggerSummary["status"],
  pauseReason: string | null,
): string {
  return status === "paused"
    ? pauseReason
      ? "Paused by Opensteer"
      : "Paused"
    : status === "archived"
      ? "Archived"
      : "Active";
}
