import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import {
  accessCopy as words,
  previewAccessChange,
  setupAccessDraft,
  type AccessChange,
  type AccessDeviceView,
  type AccessView,
} from "@opensteer/client/access";
import { hostsDeployment } from "@opensteer/client/computers";
import type {
  TelemetryOnboardingAction,
  TelemetryOnboardingDetail,
} from "@opensteer/control-plane-protocol/telemetry";
import { DeviceIdSchema, type DevicePlatform } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { recordDesktopTelemetry } from "../../desktop/telemetry-store.js";
import { allowsApps, pluginsCustomized } from "../access/access-panel-model.js";
import { AccessPanel } from "../access/access-panel.js";
import { useAccessRead } from "../access/editor.js";
import {
  applySetupRules,
  ChangedElsewhere,
  setupAppSource,
  setupFolderPicker,
} from "../access/setup.js";
import { failureWords } from "../use-action.js";
import { useShell } from "../app-shell.js";
import { SetupFooter, SetupFrame, type SetupProgress } from "../first-run/setup-frame.js";
import { SetupList } from "../first-run/setup-list.js";
import { LoadingRows } from "../loading-rows.js";
import { ErrorNotice } from "../onboarding-card.js";
import { SettingsUnreadable } from "../settings/primitives.js";
import { deviceNotificationsOn } from "./device-preferences.js";
import {
  MacosPermissionRows,
  missingMacosGrant,
  readMacosGrants,
  useMacosGrants,
} from "./macos-permission-rows.js";

const title = "What can agents use on this computer?";

/**
 * Setup's step on the computer the agents run on: what they may use here, then, on a Mac that
 * hasn't allowed it yet, the two macOS permissions apps need.
 */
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
  readonly progress: SetupProgress;
}) {
  const { hostClient, snapshot } = useShell();
  const home = snapshot.machines.find(hostsDeployment) ?? null;
  const deploymentId = snapshot.deploymentId;
  const read = useAccessRead(hostClient);
  const [phase, setPhase] = useState<"choose" | "macos">("choose");
  // The person's unsaved changes, drawn over what the Home holds now, and the access they were
  // first made over. A change made elsewhere since stops setup before anything saves, and the
  // choices start again from what holds now. Once saved, what holds is what shows.
  const [edits, setEdits] = useState<readonly AccessChange[]>([]);
  const [over, setOver] = useState<AccessView | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const apps = useMemo(
    () => setupAppSource(bridge, hostClient, home?.id ?? null),
    [bridge, hostClient, home?.id],
  );
  const viewed = useRef(new Set<string>());
  const record = (
    step: "permissions_choose" | "permissions_macos",
    action: TelemetryOnboardingAction,
    detail?: TelemetryOnboardingDetail,
  ) => {
    if (!emitTelemetry) return;
    recordDesktopTelemetry(
      { name: "onboarding_step", properties: { step, action, ...(detail ? { detail } : {}) } },
      bridge.telemetry,
    );
  };

  useEffect(() => {
    const step = phase === "choose" ? "permissions_choose" : "permissions_macos";
    if (!emitTelemetry || viewed.current.has(step)) return;
    viewed.current.add(step);
    recordDesktopTelemetry(
      { name: "onboarding_step", properties: { step, action: "viewed" } },
      bridge.telemetry,
    );
  }, [bridge.telemetry, emitTelemetry, phase]);

  const held = read.data?.devices.find((device) => device.deviceId === home?.id);
  const unread = read.issue ? (
    <SettingsUnreadable label={words.read} onRetry={read.refresh} />
  ) : null;
  // Apps turned off elsewhere meanwhile need nothing from macOS: what holds now shows instead.
  if (phase === "macos" && held && allowsApps(held))
    return (
      <MacosPhase
        bridge={bridge}
        onBack={() => setPhase("choose")}
        onNext={(granted) => {
          record("permissions_macos", granted ? "completed" : "skipped");
          onNext();
        }}
        progress={progress}
        unread={unread}
      />
    );

  const current =
    home && read.data ? edits.reduce(previewAccessChange, startingDraft(held, home)) : null;
  if (!current)
    return (
      <SetupFrame progress={progress} stepKey="home-access" title={title} width="wide">
        {unread ?? <LoadingRows label="Loading access settings" rows={4} />}
      </SetupFrame>
    );
  const device = current.devices[0]!;

  async function save(view: AccessView, drawnFrom: AccessView, runnerId: string) {
    // Stays on this step until the save lands, even if it is what turns apps on again.
    setPhase("choose");
    setSaving(true);
    setError(null);
    const target = view.devices[0]!;
    const useApps = allowsApps(target);
    try {
      await applySetupRules(hostClient, view, runnerId, drawnFrom);
      setEdits([]);
      setOver(null);
      // Notifications start on; the first one is what asks the system to allow them, so it is
      // sent now, while the person is here to answer.
      if (deploymentId && deviceNotificationsOn(deploymentId))
        void bridge.testNotification().catch(() => undefined);
      record("permissions_choose", "completed", useApps ? undefined : "apps_disabled");
      const needsMacos =
        target.platform === "macos" &&
        useApps &&
        missingMacosGrant(await readMacosGrants(bridge), "apps");
      if (needsMacos) setPhase("macos");
      else onNext();
    } catch (reason) {
      record("permissions_choose", "failed", "save_failed");
      // Any other failure keeps the choices, over the access they were first made over.
      if (reason instanceof ChangedElsewhere) {
        setEdits([]);
        setOver(null);
      }
      read.refresh();
      setError(failureWords(reason) ?? "Couldn’t save your choices. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <SetupFrame
      description="You can change this any time in Devices."
      footer={
        <SetupFooter
          action={
            <button
              className="btn btn--primary"
              disabled={saving || !home}
              onClick={() => {
                if (home && read.data) void save(current, over ?? read.data, home.id);
              }}
              type="button"
            >
              {saving ? "Saving…" : "Continue"}
            </button>
          }
          onBack={saving ? undefined : onBack}
        />
      }
      progress={progress}
      stepKey="home-access"
      title={title}
      width="wide"
    >
      <AccessPanel
        apps={apps}
        device={device}
        disabled={saving}
        keepsPlugins={!!read.data && pluginsCustomized(read.data, device.deviceId)}
        onChange={(changes: readonly AccessChange[]) => {
          setOver((prior) => prior ?? read.data ?? null);
          setEdits((prior) => [...prior, ...changes]);
        }}
        pickFolder={setupFolderPicker(bridge)}
      />
      <ErrorNotice message={error} />
    </SetupFrame>
  );
}

/**
 * What this computer allows now, as the Home holds it, so setting up again starts from the truth.
 * A Home that doesn't list it yet starts from Full access. Its plugins' choices aren't shown here,
 * so they stay out of the draft and setup can't change them.
 */
function startingDraft(held: AccessDeviceView | undefined, home: MachineSummary): AccessView {
  if (held) return { devices: [held], plugins: [] };
  return setupAccessDraft({
    deviceId: DeviceIdSchema.parse(home.id),
    main: true,
    name: home.name,
    platform: home.device?.platform ?? localPlatform(),
  });
}

function localPlatform(): DevicePlatform {
  const platform = navigator.platform;
  return platform.startsWith("Mac") ? "macos" : platform.startsWith("Win") ? "windows" : "linux";
}

/** The two macOS permissions apps need, asked here only on a Mac that hasn't allowed them. */
function MacosPhase({
  bridge,
  onBack,
  onNext,
  progress,
  unread,
}: {
  readonly bridge: OpensteerDesktopBridge;
  readonly onBack: () => void;
  readonly onNext: (granted: boolean) => void;
  readonly progress: SetupProgress;
  /** Shown instead of asking, while what this computer allows can't be read. */
  readonly unread: ReactNode;
}) {
  const { grants, reload } = useMacosGrants(bridge);
  return (
    <SetupFrame
      description="macOS needs two permissions before agents can see and control apps on this Mac."
      footer={
        <SetupFooter
          action={
            <button
              className="btn btn--primary"
              onClick={() => onNext(!missingMacosGrant(grants, "apps") && grants !== null)}
              type="button"
            >
              Continue
            </button>
          }
          onBack={onBack}
        />
      }
      progress={progress}
      stepKey="home-macos"
      title="Allow Computer Use"
    >
      {unread ?? (
        <SetupList label="macOS permissions">
          <MacosPermissionRows
            apps
            bridge={bridge}
            files={false}
            grants={grants}
            onAsked={reload}
          />
        </SetupList>
      )}
      <p className="setup-frame__note">You can finish this later in Devices.</p>
    </SetupFrame>
  );
}
