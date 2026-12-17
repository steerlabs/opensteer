import { useId, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { DeviceIdSchema, type DevicePlatform } from "@opensteer/core";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import {
  accessCopy as words,
  setupAccessDraft,
  setupEnrollmentAccess,
} from "@opensteer/client/access";
import {
  computerGlyph,
  deviceWords,
  hostsDeployment,
  homeNeverSleeps,
  joinDeviceRows,
  type JoinDeviceRow,
} from "@opensteer/client/computers";
import { AccessPanel } from "../access/access-panel.js";
import { useAccessRead } from "../access/editor.js";
import { accessSummary, allowsApps } from "../access/access-panel-model.js";
import { setupAppSource, setupFolderPicker, useAccessDraft } from "../access/setup.js";
import { useShell } from "../app-shell.js";
import { computerIcon } from "../computers/device-art.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { SetupFooter, SetupFrame } from "../first-run/setup-frame.js";
import { SetupList, SetupRow } from "../first-run/setup-list.js";
import { ErrorNotice } from "../onboarding-card.js";
import { SettingsUnreadable } from "../settings/primitives.js";
import { MacosPermissionRows, useMacosGrants } from "./macos-permission-rows.js";
import { finishSetupLine } from "./device-setup.js";
import { useHomeKind } from "./home-facts.js";
import { homeAllows, homeDefaults, type ThisDevice } from "./this-device.js";

const progress = { journey: "join", step: 1 } as const;

export function SwitchRow({
  checked,
  detail,
  disabled = false,
  label,
  onChange,
}: {
  readonly checked: boolean;
  readonly detail: ReactNode;
  readonly disabled?: boolean;
  readonly label: string;
  readonly onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <SetupRow
      detail={<span id={`${id}-detail`}>{detail}</span>}
      title={<label htmlFor={id}>{label}</label>}
      trailing={
        <input
          aria-describedby={`${id}-detail`}
          checked={checked}
          className="switch"
          disabled={disabled}
          id={id}
          onChange={(event) => onChange(event.currentTarget.checked)}
          role="switch"
          type="checkbox"
        />
      }
    />
  );
}

/** A computer joining the account's agents: one screen, then macOS's permissions where needed. */
export function SetUpThisMac({
  bridge,
  device,
}: {
  readonly bridge: OpensteerDesktopBridge;
  readonly device: ThisDevice;
}) {
  const { hostClient } = useShell();
  const access = useAccessRead(hostClient);
  const held = access.data?.devices.find((entry) => entry.deviceId === device.machineId);
  // Read as it stands now: what was chosen may have been turned off elsewhere since. Until that is
  // known nothing is asked of macOS, and the Added screen says it is checking or offers to try
  // again. Access rules ask macOS only for apps; a Home without them also asks for files.
  const allowed =
    device.rulesAvailable === true
      ? held && { apps: allowsApps(held), files: false }
      : homeAllows(device.machine);
  if (device.step === "macos" && allowed && (allowed.apps || allowed.files))
    return (
      <MacosStep
        apps={allowed.apps}
        bridge={bridge}
        device={device}
        files={allowed.files}
        unread={
          device.rulesAvailable === true && access.issue ? (
            <SettingsUnreadable label={words.read} onRetry={access.refresh} />
          ) : null
        }
      />
    );
  return <AddComputer bridge={bridge} device={device} />;
}

/**
 * Add this computer: the account's devices with this one among them, what agents may use here,
 * and the one button that adds it. New, Adding… and Added all happen in place.
 */
function AddComputer({
  bridge,
  device,
}: {
  readonly bridge: OpensteerDesktopBridge;
  readonly device: ThisDevice;
}) {
  const { hostClient, snapshot } = useShell();
  const home = useHomeKind();
  const rules = device.rulesAvailable === true;
  const [draft, change] = useAccessDraft(
    () =>
      device.choice?.rules ??
      setupAccessDraft({
        // Stands in until the Home gives this computer its own ID; setup rebinds every choice.
        deviceId: DeviceIdSchema.parse(`rnr_${crypto.randomUUID()}`),
        main: false,
        name: device.computerName,
        platform: draftPlatform(device.platform),
      }),
  );
  const target = draft.devices[0]!;
  const apps = useMemo(() => setupAppSource(bridge, hostClient, null), [bridge, hostClient]);
  const [choosing, setChoosing] = useState(false);
  const devicesId = useId();
  const accessId = useId();
  const dialogId = useId();
  const phase = device.step !== "choose" ? "added" : device.settingUp ? "adding" : "new";
  // Once added, what the Home holds for this computer, never the draft: it may have been on
  // already, or changed in Devices since.
  const access = useAccessRead(hostClient);
  const shown =
    phase === "added"
      ? access.data?.devices.find((entry) => entry.deviceId === device.machineId)
      : target;
  const name = device.machine?.name ?? device.choice?.name ?? device.computerName;
  // A Cloud Computer or a server the agents run on is On or Not responding, never asleep.
  const rows = joinDeviceRows(snapshot.machines, device.machineId, {
    alwaysOn: homeNeverSleeps(home),
  });
  // Named only when the account's devices say which computer that is; never the account's name.
  const runsOn = snapshot.machines.find(hostsDeployment)?.name ?? null;
  const failure =
    phase === "new" && device.cause && device.cause.kind !== "use-from-anywhere"
      ? device.cause.detail || null
      : null;
  const add = () =>
    void device.setUp(
      rules
        ? { name: device.computerName, access: setupEnrollmentAccess(target), rules: draft }
        : { name: device.computerName, access: homeDefaults },
    );
  return (
    <SetupFrame
      description={
        runsOn
          ? `Your agents run on ${runsOn}. Add this computer to use them here too.`
          : "Add this computer to use your agents here too."
      }
      footer={
        <SetupFooter
          action={
            phase === "added" ? (
              <Link className="btn btn--primary" onClick={() => device.goTo(null)} to="/">
                Open Opensteer
              </Link>
            ) : (
              <button
                className="btn btn--primary setup-action"
                disabled={phase === "adding"}
                onClick={add}
                type="button"
              >
                {phase === "adding" ? (
                  <>
                    <span aria-hidden className="spinner" />
                    Adding…
                  </>
                ) : (
                  "Add this computer"
                )}
              </button>
            )
          }
        />
      }
      progress={progress}
      stepKey="device-add"
      title="Add this computer"
    >
      <section aria-labelledby={devicesId} className="join-devices">
        <h2 className="join-devices__title" id={devicesId}>
          Your devices
        </h2>
        <ul className="join-devices__list">
          {rows.filter((row) => row.main).map(joinDevice)}
          <li className="join-device join-device--here">
            <span aria-hidden className="join-device__tile">
              <Icon
                name={computerIcon(device.machine ? computerGlyph(device.machine) : "laptop")}
              />
            </span>
            <span className="join-device__text">
              <span className="join-device__name">{name}</span>
              <span className="join-device__detail">{deviceWords("join.thisComputer")}</span>
            </span>
            <span className="join-device__state" role="status">
              <span className={`join-device__phase join-device__phase--${phase}`} key={phase}>
                {phase === "added" ? (
                  <>
                    <span aria-hidden className="join-device__dot" />
                    Added
                  </>
                ) : phase === "adding" ? (
                  "Adding…"
                ) : (
                  "New"
                )}
              </span>
            </span>
          </li>
          {rows.filter((row) => !row.main).map(joinDevice)}
        </ul>
      </section>
      {rules ? (
        <section aria-labelledby={accessId} className="join-access">
          <h2 className="join-access__title" id={accessId}>
            What agents can use on this computer
          </h2>
          {phase === "added" && access.issue ? (
            <SettingsUnreadable label={words.read} onRetry={access.refresh} />
          ) : (
            <button
              aria-describedby={accessId}
              aria-haspopup="dialog"
              className="join-access__pick"
              disabled={phase !== "new"}
              onClick={() => setChoosing(true)}
              type="button"
            >
              <Icon name="shield" />
              <span className="join-access__summary">
                {shown ? accessSummary(shown) : "Checking…"}
              </span>
              <span className="join-access__change">Change</span>
              <Icon name="chevron-right" />
            </button>
          )}
        </section>
      ) : (
        <p className="setup-frame__note">
          To choose what agents can use here, update Opensteer on{" "}
          {runsOn ?? "the computer your agents run on"}.
        </p>
      )}
      <ErrorNotice message={failure} />
      {phase === "added" && device.notice ? (
        <p className="setup-frame__note" role="status">
          {device.notice}
        </p>
      ) : null}
      {choosing ? (
        <Dialog
          footer={
            <button className="btn btn--primary" onClick={() => setChoosing(false)} type="button">
              Done
            </button>
          }
          labelledBy={dialogId}
          onClose={() => setChoosing(false)}
          title="What can agents use on this computer?"
          wide
        >
          <AccessPanel
            apps={apps}
            device={target}
            onChange={change}
            pickFolder={setupFolderPicker(bridge)}
          />
        </Dialog>
      ) : null}
    </SetupFrame>
  );
}

/** The system a draft is drawn for; one desktop main can't name is treated as not a Mac. */
function joinDevice(row: JoinDeviceRow) {
  return (
    <li className="join-device" key={row.id}>
      <span aria-hidden className="join-device__tile">
        <Icon name={computerIcon(row.glyph)} />
      </span>
      <span className="join-device__text">
        <span className="join-device__name">{row.name}</span>
        <span className="join-device__detail">{row.detail}</span>
      </span>
      {row.status ? (
        <span className={`join-device__status join-device__status--${row.status.tone}`}>
          <span aria-hidden className="join-device__dot" />
          {row.status.label}
        </span>
      ) : null}
    </li>
  );
}

function draftPlatform(platform: ThisDevice["platform"]): DevicePlatform {
  return platform === "macos" || platform === "windows" ? platform : "linux";
}

/** macOS's own permissions for what was allowed, asked once this computer is added. */
function MacosStep({
  apps,
  bridge,
  device,
  files,
  unread,
}: {
  readonly apps: boolean;
  readonly bridge: OpensteerDesktopBridge;
  readonly device: ThisDevice;
  readonly files: boolean;
  /** Shown instead of asking, while what this computer allows can't be read. */
  readonly unread: ReactNode;
}) {
  const { grants, reload } = useMacosGrants(bridge);
  return (
    <SetupFrame
      description={
        apps && files
          ? "macOS needs these permissions before agents can use apps and files on this Mac."
          : apps
            ? "macOS needs two permissions before agents can see and control apps on this Mac."
            : "macOS needs one permission before agents can use files on this Mac."
      }
      footer={
        <SetupFooter
          action={
            <Link className="btn btn--primary" onClick={() => device.goTo(null)} to="/">
              Open Opensteer
            </Link>
          }
        />
      }
      progress={progress}
      stepKey="device-macos"
      title={apps ? "Allow Computer Use" : "Allow Full Disk Access"}
    >
      {unread ?? (
        <SetupList label="macOS permissions">
          <MacosPermissionRows
            apps={apps}
            bridge={bridge}
            files={files}
            grants={grants}
            onAsked={reload}
          />
        </SetupList>
      )}
      <p className="setup-frame__note">You can finish this later in Devices.</p>
    </SetupFrame>
  );
}

/** Setup that couldn't finish never blocks work: the workspace opens under this bar. */
export function FinishSetupBar({ device }: { readonly device: ThisDevice }) {
  const [pending, setPending] = useState(false);
  if (!device.cause || device.step !== null) return null;
  const cause = device.cause;
  const line = finishSetupLine(cause);
  const act = () => {
    if (cause.kind === "bind" || cause.kind === "runner-offline") {
      setPending(true);
      void device
        .retryConnection()
        .catch(() => undefined)
        .finally(() => setPending(false));
      return;
    }
    device.openSetup();
  };
  return (
    <div className="device-finish-bar" role="status">
      <Icon name="alert-circle" />
      <span
        className="device-finish-bar__text"
        title={cause.kind === "use-from-anywhere" || !cause.detail ? undefined : cause.detail}
      >
        {line.text}
      </span>
      <span className="device-finish-bar__actions">
        <button
          className="btn btn--small btn--primary"
          disabled={pending}
          onClick={act}
          type="button"
        >
          {pending ? "Trying…" : line.action}
        </button>
      </span>
    </div>
  );
}
