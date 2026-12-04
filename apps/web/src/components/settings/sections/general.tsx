import { resolveDesktopAppBranding } from "@opensteer/protocol/desktop";
import { useDesktopUpdate } from "../../../desktop/update-store.js";
import { Dialog } from "../../dialog.js";
import { useDesktopPlaces } from "../../../desktop/places-context.js";
import { PlaceMenuPlaces } from "../../places/place-menu.js";
import { DesktopUpdatesRow } from "./desktop-updates.js";
import { DesktopTelemetryGroup } from "./desktop-telemetry.js";
import { RemoteDesktopUpdateSection } from "./remote-desktop-update.js";
import { ProblemsGroup } from "./problems.js";
import { useEffect, useState } from "react";
import {
  QuietTaskDaysSchema,
  UiThemeIdSchema,
  uiThemeErrorText,
  type QuietTaskDays,
  type UiThemeId,
} from "@opensteer/core";
import { setCustomThemePaused, useCustomThemePaused } from "../../theme/ui-theme-controller.js";
import {
  requestNotificationPermission,
  resolveNotificationAvailability,
  type NotificationAvailability,
} from "../../../desktop/notifications.js";
import { act, failureWords } from "../../use-action.js";
import { useShell } from "../../app-shell.js";
import { settingsPlaceDetail } from "../copy.js";
import { desktopBridge } from "../../../desktop/desktop-bridge.js";
import {
  SectionHeader,
  SettingsError,
  SettingsGroup,
  SettingsRow,
  SettingsSegmented,
  SettingsSwitch,
  type SettingsView,
} from "../primitives.js";

export function GeneralSection({ view }: { readonly view: SettingsView }) {
  const places = useDesktopPlaces();
  const update = useDesktopUpdate();
  const [switching, setSwitching] = useState(false);
  const { desktopBridge: shellDesktopBridge, snapshot } = useShell();
  const placeDetail = settingsPlaceDetail({
    facts: view.facts,
    kind: view.kind,
    publicOrigin: snapshot.identityConfig?.publicOrigin,
  });
  return (
    <>
      <SectionHeader title="General" />
      <SettingsGroup heading={null} headingId="settings-general-place">
        <SettingsRow
          action={
            places ? (
              <button className="btn" type="button" onClick={() => setSwitching(true)}>
                Switch…
              </button>
            ) : undefined
          }
          detail={view.deployment?.onThisComputer ? "Running here" : placeDetail}
          title={view.name}
        />
      </SettingsGroup>
      <SettingsGroup heading="Behavior" headingId="settings-general-behavior">
        <QuietTasksRow />
        <SearchSuggestionsRow />
        <NotificationsRow />
      </SettingsGroup>
      <AppearanceGroup />
      <ProblemsGroup />
      <UpdatesGroup view={view} />
      <DesktopTelemetryGroup bridge={shellDesktopBridge?.telemetry} />
      <SettingsGroup heading="About" headingId="settings-general-about">
        <SettingsRow
          title={
            update
              ? `${resolveDesktopAppBranding(update.currentVersion).displayName} ${update.currentVersion}`
              : "Opensteer"
          }
          action={
            <a
              className="btn"
              href="https://github.com/steerlabs/opensteer"
              target="_blank"
              rel="noreferrer"
            >
              Website
            </a>
          }
        />
      </SettingsGroup>
      {switching && places ? (
        <Dialog
          labelledBy="switch-opensteer"
          title="Switch Opensteer"
          onClose={() => setSwitching(false)}
        >
          <PlaceMenuPlaces places={places} onClose={() => setSwitching(false)} />
        </Dialog>
      ) : null}
    </>
  );
}

/** Active UI theme from `<Agent home>/themes/<id>.json`, plus per-revision CSS consent and local pause. */
function AppearanceGroup() {
  const { hostClient, snapshot } = useShell();
  const uiTheme = snapshot.uiTheme ?? null;
  const paused = useCustomThemePaused();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = uiTheme?.active ?? null;
  const available = uiTheme?.available ?? [];
  const hasCustomCss = Boolean(active?.css?.trim());
  const customCssEnabled = hasCustomCss && uiTheme?.approvedCssRevision === active?.revision;

  const applyTheme = async (
    next: UiThemeId | null,
    options?: { readonly approveCssRevision?: string | null },
  ) => {
    if (!hostClient.setUiTheme || saving) return;
    setSaving(true);
    setError(null);
    try {
      const updatingCssOnly = options?.approveCssRevision !== undefined && next === active?.id;
      await act(
        hostClient,
        updatingCssOnly
          ? options.approveCssRevision
            ? {
                label: "enable custom theme CSS",
                done: "enabled",
                happened: "custom theme CSS enabled",
              }
            : {
                label: "disable custom theme CSS",
                done: "disabled",
                happened: "custom theme CSS disabled",
              }
          : {
              label: next ? `switch to theme ${next}` : "reset to the default theme",
              done: next ? "switched" : "reset",
              happened: next ? `theme changed to ${next}` : "theme reset to default",
            },
        () => hostClient.setUiTheme!(next, options),
      );
      if (next !== null && paused) setCustomThemePaused(false);
    } catch (caught) {
      setError(failureWords(caught) ?? "Could not update theme.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsGroup heading="Appearance" headingId="settings-general-appearance">
      <SettingsRow
        action={
          <div className="appearance-actions">
            {available.length > 0 && hostClient.setUiTheme ? (
              <select
                aria-label="Active UI theme"
                className="btn"
                disabled={saving}
                onChange={(event) => {
                  const value = event.target.value;
                  if (value === "") {
                    void applyTheme(null);
                    return;
                  }
                  const parsed = UiThemeIdSchema.safeParse(value);
                  if (parsed.success) void applyTheme(parsed.data);
                }}
                value={active?.id ?? ""}
              >
                <option value="">Default (Opensteer)</option>
                {available.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name} ({item.appearance})
                  </option>
                ))}
              </select>
            ) : null}
            {(active || uiTheme?.error) && hostClient.setUiTheme ? (
              <button
                className="btn"
                disabled={saving}
                onClick={() => void applyTheme(null)}
                type="button"
              >
                Reset to default
              </button>
            ) : null}
          </div>
        }
        detail={
          active
            ? `${active.name} (${active.appearance}) — from themes/${active.id}.json in Agent home`
            : available.length > 0
              ? "Default Opensteer theme"
              : "Ask an agent to restyle Opensteer, or add themes/<id>.json in Agent home"
        }
        title="Theme"
      />
      {active && hasCustomCss && hostClient.setUiTheme ? (
        <>
          <SettingsRow
            action={
              <button
                className="btn"
                disabled={saving}
                onClick={() =>
                  void applyTheme(active.id, {
                    approveCssRevision: customCssEnabled ? null : active.revision,
                  })
                }
                type="button"
              >
                {customCssEnabled ? "Disable custom CSS" : "Enable custom CSS"}
              </button>
            }
            detail={
              customCssEnabled
                ? "Enabled for this revision. Theme edits require re-enabling; press Cmd/Ctrl+Alt+Shift+T anytime to pause."
                : "Palette colors are active. Custom CSS can restyle dialogs and controls — review it below before enabling for this revision."
            }
            title="Custom CSS"
          />
          <details className="appearance-css-preview">
            <summary>
              Inspect custom CSS ({active.css!.length.toLocaleString()} chars · revision{" "}
              <code>{active.revision.slice(0, 12)}</code>)
            </summary>
            <pre>
              <code>{active.css}</code>
            </pre>
          </details>
        </>
      ) : null}
      {active || paused ? (
        <SettingsRow
          action={
            <SettingsSwitch
              checked={paused}
              label="Pause custom theme on this device"
              onChange={(checked) => setCustomThemePaused(checked)}
            />
          }
          detail="Temporarily shows the stock Opensteer look on this device (shortcut: Cmd/Ctrl+Alt+Shift+T)"
          title="Pause custom theme here"
        />
      ) : null}
      {uiTheme?.error ? (
        <SettingsError
          message={`Active theme file is invalid: ${uiThemeErrorText(uiTheme.error)}`}
        />
      ) : null}
      {error ? <SettingsError message={error} /> : null}
    </SettingsGroup>
  );
}

/** This app's own updates on Desktop, or the hosting computer's when opened remotely. */
function UpdatesGroup({ view }: { readonly view: SettingsView }) {
  const local = useDesktopUpdate();
  const showsLocal = desktopBridge()?.updates?.setChannel !== undefined && local !== null;
  return (
    <>
      {showsLocal ? (
        <SettingsGroup heading="Updates" headingId="settings-general-updates">
          <DesktopUpdatesRow />
        </SettingsGroup>
      ) : null}
      <RemoteDesktopUpdateSection view={view} />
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
    return <SettingsRow detail={failure} title="Notifications" />;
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
      title="Search suggestions"
      detail="Uses Google"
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
  { value: "1", label: "1 day" },
  { value: "3", label: "3 days" },
  { value: "7", label: "1 week" },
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
          <SettingsSegmented
            label="Move quiet tasks to Done"
            onChange={choose}
            options={quietTaskChoices}
            value={String(pending ?? snapshot.quietTaskDays)}
          />
        }
        className="card__row--choice"
        detail="Finished tasks you’ve read, with nothing waiting on you"
        title="Move quiet tasks to Done"
      />
      <SettingsError message={error} />
    </>
  );
}
