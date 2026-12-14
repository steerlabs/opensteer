import { DesktopPointRows } from "./desktop-point.js";
import { DesktopUpdatesRow } from "./desktop-updates.js";
import { DesktopTelemetryGroup } from "./desktop-telemetry.js";
import { RemoteDesktopUpdateSection } from "./remote-desktop-update.js";
import { InterfaceGroup } from "./interface.js";
import { ProblemsGroup } from "./problems.js";
import { useEffect, useState } from "react";
import { QuietTaskDaysSchema, type QuietTaskDays } from "@opensteer/core";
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
      <SettingsGroup plain heading="Behavior" headingId="settings-general-behavior">
        <QuietTasksRow />
        <SearchSuggestionsRow />
        <NotificationsRow />
        <DesktopPointRows bridge={desktopBridge?.point} />
      </SettingsGroup>
      <DesktopTelemetryGroup bridge={desktopBridge?.telemetry} />
      <SettingsGroup heading="System" headingId="settings-general-system">
        <InterfaceGroup />
        <ProblemsGroup />
        <AboutOpensteer mainComputer={view.facts.onThisComputer} />
      </SettingsGroup>
      <RemoteDesktopUpdateSection view={view} />
    </>
  );
}

function AboutOpensteer({ mainComputer }: { readonly mainComputer: boolean }) {
  const updates = useDesktopUpdatesBridge();
  const summary = desktopUpdateSummary(useDesktopUpdateActivity(updates));
  return (
    <SettingsDisclosure
      id="settings-general-about"
      icon="download"
      title={summary ? "About & updates" : "About Opensteer"}
      status={summary?.label}
      attention={summary?.attention ?? false}
    >
      {updates && summary ? <DesktopUpdatesRow mainComputer={mainComputer} /> : null}
      <a
        className="settings-website"
        href="https://github.com/steerlabs/opensteer"
        target="_blank"
        rel="noreferrer"
      >
        Website <Icon name="external-link" />
      </a>
    </SettingsDisclosure>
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
function NotificationsRow() {
  const [availability, setAvailability] = useState<NotificationAvailability | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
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
    granted: "On",
    prompt: "Replies and requests for you",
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
              void requestNotificationPermission()
                .then(setAvailability, () => setFailure("Couldn’t ask to turn on notifications."))
                .finally(() => setAsking(false));
            }}
            type="button"
          >
            {asking ? "Asking…" : "Turn on"}
          </button>
        ) : undefined
      }
      detail={detail}
      title="Notifications"
    />
  );
}

function SearchSuggestionsRow() {
  const { hostClient, snapshot } = useShell();
  const [enabled, setEnabled] = useState(hostClient.browserPreferences.showSearchSuggestions);
  if (!snapshot.searchSuggestionsAvailable) return null;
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
            hostClient.browserPreferences.showSearchSuggestions = next;
            setEnabled(next);
          }}
        />
      }
    />
  );
}

const quietTaskChoices = [
  { value: "0", label: "Off" },
  { value: "1", label: "After 1 day" },
  { value: "3", label: "After 3 days" },
  { value: "7", label: "After 1 week" },
] as const;

/** When the Host moves this person's untouched tasks to Done, for every device they use. */
function QuietTasksRow() {
  const { hostClient, snapshot } = useShell();
  const [pending, setPending] = useState<QuietTaskDays | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!snapshot.quietTasksAvailable || snapshot.quietTaskDays === null) return null;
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
            value={String(pending ?? snapshot.quietTaskDays)}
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
