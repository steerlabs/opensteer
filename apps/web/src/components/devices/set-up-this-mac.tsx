import { MacSetup } from "../access/setup.js";

import { useId, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { Icon } from "../icon.js";
import { AddChrome } from "../chrome/add-chrome.js";
import { Dialog } from "../dialog.js";
import { SetupFooter, SetupFrame } from "../first-run/setup-frame.js";
import { SetupList, SetupRow } from "../first-run/setup-list.js";
import { ErrorNotice } from "../onboarding-card.js";
import {
  appliedSetupAccess,
  capabilityDetailHere,
  capabilityLabel,
  type DeviceCapability,
} from "./device-access.js";
import { MacosPermissionRows, missingMacosGrant, useMacosGrants } from "./macos-permission-rows.js";
import { deviceRoute } from "./device-routes.js";
import { finishSetupLine } from "./device-setup.js";
import type { DeviceSetupChoice, ThisDevice } from "./this-device.js";

const notificationsDetail = "Tell you when your agent asks something or finishes";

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

export function SetupGroup({
  children,
  title,
}: {
  readonly children: ReactNode;
  readonly title: string;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="device-setup__group">
      <h2 className="device-setup__caption" id={id}>
        {title}
      </h2>
      <SetupList label={title}>{children}</SetupList>
    </section>
  );
}

export function SetUpThisMac({
  bridge,
  device,
}: {
  readonly bridge: OpensteerDesktopBridge;
  readonly device: ThisDevice;
}) {
  const rules = device.rulesAvailable;
  if (device.step === "macos") return <MacosStep bridge={bridge} device={device} />;
  if (device.step === "ready") return <ReadyStep bridge={bridge} device={device} />;
  if (rules)
    return (
      <MacSetup
        bridge={bridge}
        mainName={device.homeName}
        initialName={device.choice?.name ?? device.computerName}
        initialDraft={device.choice?.rules}
        busy={!!device.stage}
        notifications={device.choice?.notifications ?? true}
        error={
          device.cause && "detail" in device.cause
            ? device.cause.detail || "Couldn’t save your choices. Try again."
            : null
        }
        progress={{ index: 0, count: 2 }}
        onConfirm={(choice) => void device.setUp(choice)}
      />
    );
  return <ChooseStep device={device} />;
}

function ChooseStep({ device }: { readonly device: ThisDevice }) {
  const [name, setName] = useState(device.choice?.name ?? device.computerName);
  const [access, setAccess] = useState(
    device.choice?.access ?? { browser: true, apps: true, files: true },
  );
  const [notifications, setNotifications] = useState(device.choice?.notifications ?? true);
  const [connectingChrome, setConnectingChrome] = useState(false);
  const nameId = useId();
  const chromeTitleId = useId();
  const working = device.stage !== null;
  const trimmed = name.trim();
  const failure =
    device.cause && device.cause.kind !== "use-from-anywhere" && device.cause.detail
      ? device.cause.detail
      : null;
  const submit = (choice: DeviceSetupChoice) => void device.setUp(choice);
  return (
    <SetupFrame
      description={`Tasks keep running on ${device.homeName}, and agents can use this Mac for what you turn on.`}
      footer={
        <SetupFooter
          action={
            <button
              className="btn btn--primary"
              disabled={working || trimmed.length === 0}
              onClick={() => submit({ name: trimmed, access, notifications })}
              type="button"
            >
              {working ? "Adding…" : "Add this Mac"}
            </button>
          }
        />
      }
      progress={{ count: 2, index: 0 }}
      stepKey="device-choose"
      title={`Add this Mac to ${device.opensteerName}`}
    >
      <label className="field" htmlFor={nameId}>
        <span className="field__label">Name</span>
        <input
          autoComplete="off"
          className="text-input"
          disabled={working}
          id={nameId}
          maxLength={120}
          onChange={(event) => setName(event.target.value)}
          value={name}
        />
      </label>
      {device.devicesAvailable ? (
        <SetupGroup title="Agents can use">
          {(["browser", "apps", "files"] as const).map((capability) => (
            <SwitchRow
              checked={access[capability]}
              detail={capabilityDetailHere[capability]}
              disabled={working}
              key={capability}
              label={capabilityLabel[capability]}
              onChange={(on) => setAccess((current) => ({ ...current, [capability]: on }))}
            />
          ))}
        </SetupGroup>
      ) : (
        <p className="setup-frame__note">
          Update Opensteer on {device.homeName} to choose what your agent can use here. Until then
          it joins with what that version allows.
        </p>
      )}
      <SetupGroup title="On this Mac">
        <SwitchRow
          checked={notifications}
          detail={notificationsDetail}
          disabled={working}
          label="Notifications"
          onChange={setNotifications}
        />
        <SetupRow
          detail="Install the Chrome extension to use your Chrome sign-ins in Opensteer."
          title="Connect your Chrome"
          trailing={
            <button
              className="btn btn--small"
              disabled={working}
              onClick={() => setConnectingChrome(true)}
              type="button"
            >
              Install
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
      <ErrorNotice message={failure} />
      <p className="setup-frame__note">Change any of these later in Devices.</p>
    </SetupFrame>
  );
}

function MacosStep({
  bridge,
  device,
}: {
  readonly bridge: OpensteerDesktopBridge;
  readonly device: ThisDevice;
}) {
  const { grants, reload } = useMacosGrants(bridge);
  const access = applied(device) ?? device.choice?.access ?? allOn;
  const rules = device.rulesAvailable;
  const finish = () => device.goTo(rules ? null : "ready");
  return (
    <SetupFrame
      description={
        rules
          ? "macOS needs two permissions before agents can see and control apps on this Mac."
          : "Apps and Files and commands need macOS’s permission. Each one turns green as soon as you allow it."
      }
      footer={
        <SetupFooter
          action={
            <button className="btn btn--primary" onClick={finish} type="button">
              Finish
            </button>
          }
          onSkip={finish}
          skipLabel={rules ? "Finish later in Devices" : "Do this later"}
        />
      }
      progress={{ count: 2, index: 1 }}
      stepKey="device-macos"
      title={rules ? "Allow Computer Use" : "Let macOS allow it"}
    >
      <SetupList label="macOS permissions">
        <MacosPermissionRows
          apps={rules || access.apps}
          bridge={bridge}
          files={!rules && access.files}
          grants={grants}
          onAsked={reload}
        />
      </SetupList>
      <p className="setup-frame__note">
        Later is fine. The device page shows what’s still waiting, and your agent asks you here if
        it needs it first.
      </p>
    </SetupFrame>
  );
}

function ReadyStep({
  bridge,
  device,
}: {
  readonly bridge: OpensteerDesktopBridge;
  readonly device: ThisDevice;
}) {
  const { grants } = useMacosGrants(bridge);
  const access = applied(device);
  const name = device.machine?.name ?? device.choice?.name ?? device.computerName;
  const anything = access !== null && (access.browser || access.apps || access.files);
  const rows: readonly {
    readonly label: string;
    readonly state: string;
    readonly waiting: boolean;
  }[] = [
    ...(["browser", "apps", "files"] as const).map((capability: DeviceCapability) => {
      const on = access?.[capability] ?? null;
      const waiting = on === true && missingMacosGrant(grants, capability);
      return {
        label: capabilityLabel[capability],
        state:
          on === null ? "Checking…" : waiting ? "On · needs macOS permission" : on ? "On" : "Off",
        waiting,
      };
    }),
    {
      label: "Notifications",
      state: device.choice?.notifications === false ? "Off" : "On",
      waiting: false,
    },
  ];
  return (
    <SetupFrame
      description={
        access === null
          ? "Checking what your agent can use here."
          : anything
            ? `It’s one of your devices now. Tabs you open here run here, and agents can reach it from ${device.homeName}.`
            : "Agents can’t use it until you turn something on."
      }
      footer={
        <SetupFooter
          action={
            <Link className="btn btn--primary" onClick={() => device.goTo(null)} to="/">
              Start using Opensteer
            </Link>
          }
        />
      }
      progress={{ count: 2, index: 1 }}
      stepKey="device-ready"
      title={anything ? `${name} is ready` : `${name} is signed in`}
    >
      <ul aria-label={`On ${name}`} className="setup-list device-setup__summary">
        {rows.map((row) => (
          <li className="setup-row" key={row.label}>
            <div className="setup-row__main">
              <span className="setup-row__text">
                <span className="setup-row__title">{row.label}</span>
              </span>
              <span
                className={`device-setup__state${row.waiting ? " device-setup__state--waiting" : row.state === "Off" ? " device-setup__state--off" : ""}`}
              >
                {row.state}
              </span>
            </div>
          </li>
        ))}
      </ul>
      {device.machineId ? (
        <Link
          className="link-btn device-setup__review"
          onClick={() => device.goTo(null)}
          to={deviceRoute(device.machineId)}
        >
          Review this Mac
          <Icon name="chevron-right" />
        </Link>
      ) : null}
    </SetupFrame>
  );
}

const allOn: DeviceSetupChoice["access"] = { browser: true, apps: true, files: true };

function applied(device: ThisDevice): DeviceSetupChoice["access"] | null {
  return appliedSetupAccess({
    machine: device.machine,
    chosen: device.choice?.access ?? null,
    devicesAvailable: device.devicesAvailable,
  });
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
