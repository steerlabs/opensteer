import { MacSetup, applySetupRules } from "../access/setup.js";
import type { DeviceSetupChoice } from "./this-device.js";
import { useEffect, useId, useRef, useState } from "react";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { recordDesktopTelemetry } from "../../desktop/telemetry-store.js";
import { deviceAccess } from "@opensteer/protocol";
import { hostsDeployment, withDeviceSwitch } from "@opensteer/client/computers";
import { mutationIdempotencyKey } from "@opensteer/client/host";
import { act, failureWords } from "../use-action.js";
import { useShell } from "../app-shell.js";
import { SetupFooter, SetupFrame } from "../first-run/setup-frame.js";
import { SetupList, SetupRow } from "../first-run/setup-list.js";
import { AddChrome } from "../chrome/add-chrome.js";
import { Dialog } from "../dialog.js";
import { ErrorNotice } from "../onboarding-card.js";
import { capabilityDetailHere } from "./device-access.js";
import { deviceNotificationsOn, setDeviceNotifications } from "./device-preferences.js";
import { MacosPermissionRows, useMacosGrants } from "./macos-permission-rows.js";
import { SetupGroup, SwitchRow } from "./set-up-this-mac.js";

export function HomeSetupStep({
  bridge,
  emitTelemetry = true,
  onBack,
  onNext,
  progress,
}: {
  readonly bridge: OpensteerDesktopBridge;
  readonly emitTelemetry?: boolean | undefined;
  readonly onBack?: (() => void) | undefined;
  readonly onNext: () => void;
  readonly progress: { readonly count: number; readonly index: number };
}) {
  const { hostClient, snapshot } = useShell();
  const home = snapshot.machines.find(hostsDeployment) ?? null;
  const deploymentId = snapshot.deploymentId;
  const [phase, setPhase] = useState<"choose" | "macos">("choose");
  const [name, setName] = useState(home?.name ?? "");
  const [apps, setApps] = useState(home?.access ? deviceAccess(home.access.policy).apps : true);
  const [notifications, setNotifications] = useState(
    deploymentId ? deviceNotificationsOn(deploymentId) : true,
  );
  const [savedChoice, setSavedChoice] = useState<DeviceSetupChoice>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { grants, reload } = useMacosGrants(bridge);
  const nameId = useId();
  const chromeTitleId = useId();
  const [connectingChrome, setConnectingChrome] = useState(false);
  const switchable = snapshot.devicesAvailable === true;
  const viewedPhasesRef = useRef(new Set<string>());

  useEffect(() => {
    if (!emitTelemetry) return;
    const step = phase === "choose" ? "permissions_choose" : "permissions_macos";
    if (viewedPhasesRef.current.has(step)) return;
    viewedPhasesRef.current.add(step);
    recordDesktopTelemetry(
      { name: "onboarding_step", properties: { step, action: "viewed" } },
      bridge.telemetry,
    );
  }, [bridge.telemetry, emitTelemetry, phase]);

  const rules = hostClient.accessRulesAvailable?.();
  async function save(choice?: DeviceSetupChoice) {
    setSaving(true);
    setError(null);
    try {
      const next = choice?.name ?? name.trim();
      const notificationsOn = choice?.notifications ?? notifications;
      const useApps = choice?.rules ? choice.rules.devices[0]?.apps?.rule !== "refuse" : apps;
      if (home && next && next !== home.name) {
        const result = await act(
          hostClient,
          { label: "rename this Mac", done: "renamed", happened: "this Mac was renamed" },
          () =>
            hostClient.dispatch({
              idempotencyKey: mutationIdempotencyKey("device-rename"),
              machineId: home.id,
              name: next,
              type: "machine.rename",
            }),
        );
        if (result.type !== "machine.rename") {
          setError("The rename didn’t finish.");
          return;
        }
      }
      const access = home?.access;
      if (home && choice?.rules) {
        setSavedChoice(choice);
        await applySetupRules(hostClient, choice.rules, home.id);
      } else if (switchable && home && access && deviceAccess(access.policy).apps !== apps) {
        const result = await act(hostClient, { label: "change this", done: "changed" }, () =>
          hostClient.updateMachineAccess({
            expectedRevision: access.revision,
            policy: withDeviceSwitch(access.policy, "apps", apps),
            runnerId: home.id,
          }),
        );
        if (result.outcome === "conflict") {
          await hostClient.refresh({ resources: ["machine"] });
          setError("Apps changed on another device. Check it and continue.");
          return;
        }
      }
      if (deploymentId) setDeviceNotifications(deploymentId, notificationsOn);
      if (notificationsOn) void bridge.testNotification().catch(() => undefined);
      if (emitTelemetry) {
        recordDesktopTelemetry(
          {
            name: "onboarding_step",
            properties: {
              step: "permissions_choose",
              action: "completed",
              ...(!useApps && switchable ? { detail: "apps_disabled" as const } : {}),
            },
          },
          bridge.telemetry,
        );
      }
      if (useApps || !switchable) setPhase("macos");
      else onNext();
    } catch (reason) {
      if (emitTelemetry) {
        recordDesktopTelemetry(
          {
            name: "onboarding_step",
            properties: { step: "permissions_choose", action: "failed", detail: "save_failed" },
          },
          bridge.telemetry,
        );
      }
      setError(failureWords(reason) ?? "Couldn’t save your choices. Try again.");
    } finally {
      setSaving(false);
    }
  }

  if (phase === "macos")
    return (
      <SetupFrame
        description={
          rules
            ? "macOS needs two permissions before agents can see and control apps on this Mac."
            : "Apps need macOS’s permission. Each one turns green as soon as you allow it."
        }
        footer={
          <SetupFooter
            action={
              <button
                className="btn btn--primary"
                onClick={() => {
                  if (emitTelemetry) {
                    recordDesktopTelemetry(
                      {
                        name: "onboarding_step",
                        properties: { step: "permissions_macos", action: "completed" },
                      },
                      bridge.telemetry,
                    );
                  }
                  onNext();
                }}
                type="button"
              >
                Continue
              </button>
            }
            onBack={() => setPhase("choose")}
            onSkip={() => {
              if (emitTelemetry) {
                recordDesktopTelemetry(
                  {
                    name: "onboarding_step",
                    properties: { step: "permissions_macos", action: "skipped" },
                  },
                  bridge.telemetry,
                );
              }
              onNext();
            }}
            skipLabel={rules ? "Finish later in Devices" : "Do this later"}
          />
        }
        progress={progress}
        stepKey="home-macos"
        title={rules ? "Allow Computer Use" : "Let macOS allow it"}
      >
        <SetupList label="macOS permissions">
          <MacosPermissionRows
            apps
            bridge={bridge}
            files={false}
            grants={grants}
            onAsked={reload}
          />
        </SetupList>
      </SetupFrame>
    );

  if (rules && !home)
    return (
      <SetupFrame title="Set up this Mac">
        <p role="status">Waiting for this Mac…</p>
      </SetupFrame>
    );
  if (rules && home)
    return (
      <MacSetup
        bridge={bridge}
        mainName={home.name}
        mainId={home.id}
        initialName={savedChoice?.name ?? (name || home.name)}
        initialDraft={savedChoice?.rules}
        busy={saving}
        notifications={savedChoice?.notifications ?? notifications}
        error={error}
        progress={progress}
        onBack={onBack}
        onConfirm={(choice) => void save(choice)}
      />
    );
  return (
    <SetupFrame
      description="Your Opensteer runs here, so your agent always has this Mac’s browser and files."
      footer={
        <SetupFooter
          action={
            <button
              className="btn btn--primary"
              disabled={saving}
              onClick={() => void save()}
              type="button"
            >
              {saving ? "Saving…" : "Continue"}
            </button>
          }
          onBack={onBack}
        />
      }
      progress={progress}
      stepKey="home-choose"
      title="Your agent on this Mac"
    >
      {home ? (
        <label className="field" htmlFor={nameId}>
          <span className="field__label">Name</span>
          <input
            className="text-input"
            disabled={saving}
            id={nameId}
            maxLength={120}
            onChange={(event) => setName(event.target.value)}
            value={name}
          />
        </label>
      ) : null}
      {switchable ? (
        <SetupGroup title="Agents can use">
          <SwitchRow
            checked={apps}
            detail={capabilityDetailHere.apps}
            disabled={saving}
            label="Apps"
            onChange={setApps}
          />
        </SetupGroup>
      ) : null}
      <SetupGroup title="On this Mac">
        <SwitchRow
          checked={notifications}
          detail="Tell you when your agent asks something or finishes"
          disabled={saving}
          label="Notifications"
          onChange={setNotifications}
        />
        {/* Optional: nothing about Chrome runs unless the person opens it. */}
        <SetupRow
          detail="Use sign-ins from the Chrome you already use."
          title="Connect your Chrome"
          trailing={
            <button
              className="btn btn--small"
              disabled={saving}
              onClick={() => setConnectingChrome(true)}
              type="button"
            >
              Connect
            </button>
          }
        />
      </SetupGroup>
      {connectingChrome ? (
        <Dialog
          footer={
            <button className="btn" onClick={() => setConnectingChrome(false)} type="button">
              Done
            </button>
          }
          labelledBy={chromeTitleId}
          onClose={() => setConnectingChrome(false)}
          title={<span id={chromeTitleId}>Connect your Chrome</span>}
        >
          <AddChrome />
        </Dialog>
      ) : null}
      <ErrorNotice message={error} />
      <p className="setup-frame__note">Change any of these later in Devices.</p>
    </SetupFrame>
  );
}
