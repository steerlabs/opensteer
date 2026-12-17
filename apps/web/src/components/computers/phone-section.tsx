import type { HostClient } from "@opensteer/client/host";
import {
  iphoneScreenKeepAwakeTip,
  phonePlatform,
  phoneScreenAccess,
  phoneScreenKeeps,
  phoneScreenChoices,
  phoneScreenSetupLine,
  phoneScreenStatus,
  phoneUseView,
  screenControlAttached,
  setPhoneScreenAccess,
  stopComputerUseSession,
  type IntegrationConnectionSummary,
} from "@opensteer/client/integrations";
import type { IntegrationDefinitionSummaryView } from "@opensteer/integration-core";
import type { MachineSummary } from "@opensteer/protocol";
import { useState, type ReactNode } from "react";
import { act as owned, failureWords } from "../use-action.js";
import { Icon } from "../icon.js";
import { SegmentedControl } from "../segmented-control.js";

/**
 * A phone's screen control, on its page, for every phone: how to set it up when it has none,
 * and otherwise whether agents can use the screen now, what they may do on it, which task holds
 * it, and what its owner can do from here. Pause stays on the phone.
 */
export function PhoneSection({
  apps,
  hostClient,
  hostConnected,
  machine,
  onChanged,
  onFixSetup = null,
  onOpenScreen,
  onSetUp,
  onUpdate,
  rules,
  wifiRow,
}: {
  /** The Home's apps and approvals, once read; what agents may do on the screen comes from them. */
  readonly apps: {
    readonly connections: readonly IntegrationConnectionSummary[];
    readonly definitions: readonly IntegrationDefinitionSummaryView[];
  } | null;
  readonly hostClient: HostClient;
  readonly hostConnected: boolean;
  readonly machine: MachineSummary;
  readonly onChanged: () => Promise<void>;
  /**
   * Opens iPhone setup here for this phone: setting it up again once
   * disconnected, or fixing what its setup needs. Absent where this window
   * can't reach the iPhone.
   */
  readonly onFixSetup?: (() => void) | null;
  /** Opens the phone's tab; absent where this window has no tabs. */
  readonly onOpenScreen: (() => void) | null;
  /** Sets up screen control on a phone without it; absent where this window can't. */
  readonly onSetUp: (() => void) | null;
  /** Plugs an Android phone in to update its screen control or finish setting it up. */
  readonly onUpdate: () => void;
  /** Access rules decide what agents may do, elsewhere on the page. */
  readonly rules: boolean;
  /** Same Wi‑Fi for an iPhone, where this window runs on the Mac that drives it. */
  readonly wifiRow?: ReactNode;
}) {
  const [busy, setBusy] = useState<"access" | "stop" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const titleId = `phone-screen-title-${machine.id}`;
  const screen = phoneScreenStatus(machine);
  const view = apps ? phoneUseView({ ...apps, hostConnected, machine }) : null;
  const ios = phonePlatform(machine) === "ios";

  async function act(kind: "access" | "stop", action: () => Promise<void>) {
    setBusy(kind);
    setError(null);
    try {
      await owned(
        hostClient,
        { label: "change this phone", done: "changed", happened: "this phone changed" },
        action,
      );
      await onChanged();
    } catch (reason) {
      setError(failureWords(reason));
    } finally {
      setBusy(null);
    }
  }

  if (!machine.phoneDisplay || !screen)
    return (
      <section aria-labelledby={titleId} className="settings-group device-uses">
        <h2 className="settings-group__title" id={titleId}>
          Screen control
        </h2>
        <div className="card">
          <div className="card__row">
            <span className="card__row-glyph">
              <Icon name="phone" />
            </span>
            <span className="card__row-body">
              <span className="card__row-title">Not set up</span>
              <span className="card__row-detail card__row-detail--wrap">
                {onSetUp
                  ? "Let agents see and tap this phone’s screen. Plug it into this computer to set it up."
                  : ios
                    ? "Let agents see and tap this phone’s screen. Set it up in Opensteer on a Mac: Devices › Add a device › Phone › Set up screen control by cable."
                    : "Let agents see and tap this phone’s screen. Set it up from a computer it plugs into."}
              </span>
            </span>
            {onSetUp ? (
              <span className="card__row-actions">
                <button className="btn btn--small btn--primary" onClick={onSetUp} type="button">
                  Set up
                </button>
              </span>
            ) : null}
          </div>
        </div>
      </section>
    );

  const display = machine.phoneDisplay;
  const useOn = machine.access?.policy.use !== false;
  const detached = !screenControlAttached(machine);
  const access = phoneScreenAccess(machine);
  const reason = display.control.reason?.kind;
  const statusDetail = !useOn
    ? "The screen stays off for agents while “Let agents use this phone” is off."
    : (screen.fix ??
      (screen.tone === "online" && display.driver?.attached
        ? ios
          ? `Agents use it through ${display.driver.runnerName}.`
          : "Agents use it through Opensteer Screen Control on the phone."
        : null));
  // Android's screen control is updated or finished over USB only when it says it needs that.
  const usb =
    !ios && (reason === "driver-update-required" || screen.needsSetup)
      ? reason === "driver-update-required"
        ? {
            title: "Update over USB",
            detail: `Plug ${machine.name} into this computer to update Opensteer Screen Control. It keeps its access and settings.`,
          }
        : {
            title: "Finish setting it up",
            detail: `Plug ${machine.name} into this computer to finish setup.`,
          }
      : null;
  const setupRow = onFixSetup
    ? {
        label: detached ? "Set up again on this Mac" : "Fix setup on this Mac",
        detail: `Plug ${machine.name} into this Mac with a cable and follow along. ${phoneScreenKeeps(machine)}`,
        button: detached ? "Set up again" : "Fix setup",
      }
    : phoneScreenSetupLine(machine);

  return (
    <section aria-labelledby={titleId} className="settings-group device-uses">
      <h2 className="settings-group__title" id={titleId}>
        Screen control
      </h2>
      <div className="card">
        <div className="card__row" role="status">
          <span className="card__row-glyph">
            <span
              aria-hidden
              className={`computer-status__dot computer-status__dot--${screen.tone}`}
            />
          </span>
          <span className="card__row-body">
            <span className="card__row-title">{screen.label}</span>
            {statusDetail ? (
              <span className="card__row-detail card__row-detail--wrap">{statusDetail}</span>
            ) : null}
          </span>
        </div>
        {wifiRow}
        {!rules && !detached && view ? (
          <div className="card__row phone-section__access">
            <span className="card__row-body">
              <span className="card__row-title">Access</span>
            </span>
            <SegmentedControl
              ariaLabel="Screen access"
              disabled={busy !== null || !hostConnected}
              onChange={(value) => {
                if (value !== (access ?? "none"))
                  void act("access", () =>
                    setPhoneScreenAccess(hostClient, machine, view.connectionId, value),
                  );
              }}
              options={phoneScreenChoices}
              value={access ?? "none"}
            />
          </div>
        ) : null}
        {view?.session ? (
          <div className="card__row">
            <span className="card__row-glyph">
              <Icon name="bolt" />
            </span>
            <span className="card__row-body">
              <span className="card__row-title">
                {view.session.threadTitle ?? "A task"} is using {machine.name}
              </span>
              <span className="card__row-detail">
                {view.session.actionCount === 1
                  ? "1 action so far"
                  : `${view.session.actionCount} actions so far`}
              </span>
            </span>
            <span className="card__row-actions">
              <button
                aria-label={`Stop the task using ${machine.name}`}
                className="btn btn--danger btn--small"
                disabled={busy !== null}
                onClick={() => {
                  const session = view.session;
                  if (!session) return;
                  void act("stop", () => stopComputerUseSession(hostClient, session.sessionId));
                }}
                type="button"
              >
                {busy === "stop" ? "Stopping…" : "Stop"}
              </button>
            </span>
          </div>
        ) : null}
        {onOpenScreen && view?.canView ? (
          <div className="card__row">
            <span className="card__row-glyph">
              <Icon name="phone" />
            </span>
            <span className="card__row-body">
              <span className="card__row-title">Screen</span>
              <span className="card__row-detail">
                {view.canInput ? "Watch it or use it yourself" : "Watch what it shows"}
              </span>
            </span>
            <span className="card__row-actions">
              <button className="btn btn--small" onClick={onOpenScreen} type="button">
                Open screen
              </button>
            </span>
          </div>
        ) : null}
        {usb ? (
          <div className="card__row">
            <span className="card__row-glyph">
              <Icon name="plug" />
            </span>
            <span className="card__row-body">
              <span className="card__row-title">{usb.title}</span>
              <span className="card__row-detail card__row-detail--wrap">{usb.detail}</span>
            </span>
            <span className="card__row-actions">
              <button className="btn btn--small" onClick={onUpdate} type="button">
                Plug in
              </button>
            </span>
          </div>
        ) : ios && screen.needsSetup && setupRow ? (
          <div className="card__row">
            <span className="card__row-glyph">
              <Icon name="laptop" />
            </span>
            <span className="card__row-body">
              <span className="card__row-title">{setupRow.label}</span>
              <span className="card__row-detail card__row-detail--wrap">{setupRow.detail}</span>
            </span>
            {onFixSetup && "button" in setupRow ? (
              <span className="card__row-actions">
                <button className="btn btn--small btn--primary" onClick={onFixSetup} type="button">
                  {setupRow.button}
                </button>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      {error ? (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      ) : null}
      {ios && !detached ? <p className="settings-footnote">{iphoneScreenKeepAwakeTip}</p> : null}
    </section>
  );
}
