import { DesktopPointRows } from "./desktop-point.js";
import { DesktopUpdatesRow } from "./desktop-updates.js";
import { DesktopTelemetryGroup } from "./desktop-telemetry.js";
import { RemoteDesktopUpdateSection } from "./remote-desktop-update.js";
import { InterfaceGroup } from "./interface.js";
import { ProblemsGroup } from "./problems.js";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { QuietTaskDaysSchema, type QuietTaskDays } from "@opensteer/core";
import {
  chatStanding,
  managerWords,
  taskMark,
  type HostSnapshot,
  type TaskRow,
} from "@opensteer/client/host";
import { usePageVisible } from "../../../ui-utils.js";
import {
  useHostSelector,
  useMinuteClock,
  useSuggestsManager,
  useProblemReport,
} from "@opensteer/client/react";
import {
  requestNotificationPermission,
  resolveNotificationAvailability,
  type NotificationAvailability,
} from "../../../desktop/notifications.js";
import { act, failureWords } from "../../use-action.js";
import { useShell } from "../../app-shell.js";
import { useDesktopUpdateActivity } from "../../../desktop/update-store.js";
import { desktopUpdateSummary } from "../../../desktop/app-update-model.js";
import { useDesktopUpdatesBridge } from "../../app-update.js";
import { Icon } from "../../icon.js";
import { useFocusRescue } from "../../workspace/occupant-marks.js";
import { ContactAvatar } from "../../workspace/task-mark.js";
import { personTasks } from "../../workspace/task-switcher.js";
import {
  SectionHeader,
  SettingsError,
  SettingsGroup,
  SettingsRow,
  SettingsDisclosure,
  SettingsSelect,
  SettingsSwitch,
  type SettingsView,
} from "../primitives.js";

export function GeneralSection({ view }: { readonly view: SettingsView }) {
  const { desktopBridge } = useShell();
  return (
    <>
      <SectionHeader title="General" />
      <SettingsGroup heading="Behavior" headingId="settings-general-behavior">
        <QuietTasksRow />
        <ManagerRows />
        <SearchSuggestionsRow />
        <NotificationsRow />
        <DesktopPointRows bridge={desktopBridge?.point} />
      </SettingsGroup>
      <DesktopTelemetryGroup bridge={desktopBridge?.telemetry} />
      <SettingsGroup heading="System" headingId="settings-general-system">
        <InterfaceGroup />
        <DiagnosticsAndAbout mainComputer={view.facts.onThisComputer} />
      </SettingsGroup>
      <RemoteDesktopUpdateSection view={view} />
    </>
  );
}

export function DiagnosticsAndAbout({ mainComputer }: { readonly mainComputer: boolean }) {
  const { hostClient } = useShell();
  const read = useProblemReport(hostClient, usePageVisible());
  const cloud = read.cloudVersion;
  const updates = useDesktopUpdatesBridge();
  const summary = desktopUpdateSummary(useDesktopUpdateActivity(updates));
  return (
    <>
      <ProblemsGroup read={read} />
      <SettingsDisclosure
        id="settings-general-about"
        icon="download"
        title={summary || cloud ? "About & updates" : "About Opensteer"}
        status={cloud && summary ? `This app · ${summary.label}` : summary?.label}
        attention={summary?.attention ?? false}
      >
        {updates && summary ? (
          <DesktopUpdatesRow mainComputer={mainComputer} withCloud={!!cloud} />
        ) : null}
        {cloud && <SettingsRow title={cloud.title} detail={cloud.detail} />}
        <a
          className="settings-website"
          href="https://github.com/steerlabs/opensteer"
          target="_blank"
          rel="noreferrer"
        >
          Website <Icon name="external-link" />
        </a>
      </SettingsDisclosure>
    </>
  );
}

/* ------------------------------------------------------------------------- *
 * Notifications
 * ------------------------------------------------------------------------- */

/**
 * The browser's notification permission, asked for here and nowhere else.
 *
 * A permission prompt that appears on its own, in the middle of reading, is
 * the thing people click Block on — so it is behind a button whose only job is
 * to raise it. Whether the desktop can notify at all is the main process's
 * answer, so the row waits for it rather than assuming either way.
 */
export function NotificationsRow() {
  const [availability, setAvailability] = useState<NotificationAvailability | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    let live = true;
    void resolveNotificationAvailability().then(
      (resolved) => {
        if (live) setAvailability(resolved);
      },
      () => {
        if (live) setFailure("Couldn’t check whether this app can notify you.");
      },
    );
    return () => {
      live = false;
    };
  }, []);
  if (failure !== null) {
    return <SettingsRow id="settings-notifications" detail={failure} title="Notifications" />;
  }
  // Nothing is claimed while the answer is outstanding.
  if (availability === null) return null;
  const detail = {
    denied: "Blocked. Allow them in your browser’s site settings.",
    desktop: "Managed in System Settings",
    granted: "On, while Opensteer is open in this browser",
    prompt: "Replies and requests, while Opensteer is open in this browser",
    unsupported: "Not available here",
  }[availability];
  return (
    <SettingsRow
      id="settings-notifications"
      action={
        availability === "prompt" ? (
          <button
            className="btn"
            disabled={asking}
            onClick={() => {
              setAsking(true);
              setRefused(false);
              void requestNotificationPermission()
                .then(setAvailability, () => setRefused(true))
                .finally(() => setAsking(false));
            }}
            type="button"
          >
            {asking ? "Asking…" : "Turn on"}
          </button>
        ) : undefined
      }
      detail={refused ? "Couldn’t ask to turn on notifications." : detail}
      title="Notifications"
    />
  );
}

function SearchSuggestionsRow() {
  const { hostClient } = useShell();
  const preferences = hostClient.browserPreferences;
  const enabled = useSyncExternalStore(
    preferences.subscribe,
    () => preferences.showSearchSuggestions,
  );
  return (
    <SettingsRow
      id="settings-suggestions"
      title="Search suggestions"
      detail="Show suggestions from Google as you type."
      action={
        <SettingsSwitch
          label="Show search suggestions"
          checked={enabled}
          onChange={(next) => {
            preferences.showSearchSuggestions = next;
          }}
        />
      }
    />
  );
}

/**
 * Everyone the person texts, each with the way to end it; with nobody yet, whether this device
 * suggests a manager.
 */
function ManagerRows() {
  const { hostClient } = useShell();
  const { chats } = useHostSelector(hostClient, useMemo(personTasks, []));
  const suggested = useSuggestsManager(hostClient, chats);
  const known = useHostSelector(
    hostClient,
    (snapshot) => snapshot.chatTasksAvailable === true && snapshot.tasks !== null,
  );
  if (!known) return null;
  if (chats.length > 0)
    return chats.map((row, index) => (
      <ManagerRow key={row.threadId} row={row} {...(index === 0 ? { id: managerRowId } : {})} />
    ));
  return (
    <SettingsRow
      action={
        <SettingsSwitch
          checked={suggested}
          label={managerWords.suggest}
          onChange={(on) => {
            hostClient.browserPreferences.suggestsManager = on;
          }}
        />
      }
      detail={managerWords.suggestDetail}
      id={managerRowId}
      title={managerWords.suggest}
    />
  );
}

const managerRowId = "settings-manager";

function ManagerRow({ id, row }: { readonly id?: string; readonly row: TaskRow }) {
  const { setTaskDone } = useShell();
  const now = useMinuteClock(row.usageLimit !== undefined);
  const button = useRef<HTMLButtonElement | null>(null);
  // It leaves with its row: the keyboard goes on from what stands here then.
  const next = useRef(() =>
    document.querySelector<HTMLElement>(`#${managerRowId} :is(button, input)`),
  );
  useFocusRescue(button, next);
  return (
    <SettingsRow
      action={
        <button
          aria-label={`${managerWords.turnOff} ${row.title}`}
          className="btn btn--secondary btn--small"
          onClick={() => setTaskDone(row.threadId, true)}
          ref={button}
          type="button"
        >
          {managerWords.turnOff}
        </button>
      }
      detail={chatStanding(row, now)}
      mark={<ContactAvatar mark={taskMark(row)} name={row.title} size={30} />}
      title={row.title}
      {...(id ? { id } : {})}
    />
  );
}

const quietTaskChoices = [
  { value: "0", label: "Off" },
  { value: "1", label: "After 1 day" },
  { value: "3", label: "After 3 days" },
  { value: "7", label: "After 1 week" },
] as const;

const selectQuietTaskDays = (snapshot: HostSnapshot) => snapshot.quietTaskDays;

/** When the Host moves this person's untouched tasks to Done, for every device they use. */
function QuietTasksRow() {
  const { hostClient } = useShell();
  const [pending, setPending] = useState<QuietTaskDays | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The shell's own snapshot doesn't follow this field.
  const saved = useHostSelector(hostClient, selectQuietTaskDays);
  if (saved === null) return null;
  const choose = (value: string) => {
    const days = QuietTaskDaysSchema.parse(Number(value));
    setPending(days);
    setError(null);
    void act(hostClient, { label: "change this", done: "changed" }, () =>
      hostClient.setQuietTaskDays(days),
    )
      .catch((cause: unknown) => setError(failureWords(cause)))
      .finally(() => setPending(null));
  };
  return (
    <>
      <SettingsRow
        action={
          <SettingsSelect
            disabled={pending !== null}
            label="Move quiet tasks to Done"
            onChange={choose}
            options={quietTaskChoices}
            value={String(pending ?? saved)}
          />
        }
        id="settings-quiet-tasks"
        detail="For finished tasks you’ve read with no pending requests."
        title="Move quiet tasks to Done"
      />
      <SettingsError message={error} />
    </>
  );
}
