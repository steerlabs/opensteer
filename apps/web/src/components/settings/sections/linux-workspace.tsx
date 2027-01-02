import {
  cloudComputerStopWorkersWarning,
  cloudWords,
  linuxAvailabilityDetail,
  linuxKeepStoppedDetail,
  linuxWakeDetail,
  personalComputerPower,
  linuxWorkspaceTitles,
} from "@opensteer/client/computers";
import type { WorkspaceRunning } from "@opensteer/client/host";
import { useEffect, useRef, useState } from "react";
import {
  linuxIdleBlockerDetail,
  sharedFolderPowerWarning,
  LinuxPublicKeySchema,
  type CloudComputerId,
  type LinuxWorkspaceChangeRequest,
  type LinuxWorkspace,
} from "@opensteer/control-plane-protocol";
import { CopyBlock } from "../../copy-block.js";
import { LinuxSize } from "./linux-size.js";
import { Workers } from "./linux-workers.js";
import { SshWake, sshWakeAvailable } from "./linux-ssh-wake.js";
import { Dialog } from "../../dialog.js";
import {
  SettingsDisclosure,
  SettingsError,
  SettingsGroup,
  SettingsRow,
  SettingsSwitch,
} from "../primitives.js";

/** The controls and their Settings search results have the same availability. */
export function linuxWorkspaceTools(workspace: LinuxWorkspace | undefined) {
  const running = workspace?.state === "running";
  return {
    connection: running && workspace.keys.length > 0 ? workspace.ssh : undefined,
    showSshWake: sshWakeAvailable(workspace),
  };
}

export function LinuxWorkspaceSettings({
  computerId,
  workspace,
  personalLinux = false,
  given = false,
  showTrafficNotice = true,
  homeSilent = false,
  pending,
  submit,
  readRunning,
}: {
  readonly computerId: CloudComputerId;
  readonly workspace: LinuxWorkspace;
  readonly personalLinux?: boolean;
  readonly given?: boolean;
  readonly showTrafficNotice?: boolean;
  readonly homeSilent?: boolean;
  readonly pending: boolean;
  readonly submit: (request: LinuxWorkspaceChangeRequest) => void;
  /** What runs there now, where this window's own Opensteer lives on that computer. */
  readonly readRunning?: ((signal: AbortSignal) => Promise<WorkspaceRunning>) | undefined;
}) {
  const { state, keys, ssh, revision, alwaysOn, activeWorkers } = workspace;
  const waiting = pending || state === "starting" || state === "stopping";
  const [adding, setAdding] = useState(false);
  const [key, setKey] = useState("");
  const keyInput = useRef<HTMLInputElement>(null);
  const addKey = useRef<HTMLButtonElement>(null);
  const wasAdding = useRef(false);
  useEffect(() => {
    if (adding) keyInput.current?.focus();
    else if (wasAdding.current) addKey.current?.focus();
    wasAdding.current = adding;
  }, [adding]);
  const closeKeyForm = () => {
    setKey("");
    setAdding(false);
  };
  const [confirmingStop, setConfirmingStop] = useState<string>();
  // Power state can change without a settings revision (for example when
  // an automatic wake finishes). A prior confirmation cannot follow it.
  const stopScope = JSON.stringify([
    computerId,
    revision,
    state,
    workspace.autoWake,
    workspace.noMachine,
    workspace.trafficToday?.rest,
    personalLinux,
  ]);
  useEffect(() => {
    if (confirmingStop && confirmingStop !== stopScope) setConfirmingStop(undefined);
  }, [confirmingStop, stopScope]);
  const risk = sharedFolderPowerWarning(workspace);
  const power = personalLinux ? personalComputerPower(workspace, !waiting && !homeSilent) : null;
  const [linking, setLinking] = useState<LinuxWorkspace["device"]>();
  const [remove, setRemove] = useState<string | null>(null);
  const change = (value: LinuxWorkspaceChangeRequest["change"]) =>
    submit({ revision, change: value });
  const publicKey = LinuxPublicKeySchema.safeParse(
    /[\r\n]/u.test(key.trim()) ? "" : key.trim().split(/\s+/u).slice(0, 2).join(" "),
  );
  const invalidKey = key.length > 0 && !publicKey.success;
  const { device } = workspace;
  const running = state === "running";
  const { connection, showSshWake } = linuxWorkspaceTools(workspace);
  const setup = state === "available";
  const failed = state === "failed" && !power?.pending;
  const resting = workspace.trafficToday?.rest;
  const sleeping = !resting && state === "stopped" && workspace.autoWake;
  const actionClass = power ? "" : "linux-workspace-action";
  const keepRunning = power?.keepRunning ?? "Keep Linux running";
  const availability =
    !workspace.plan &&
    !(alwaysOn && workspace.aloneUsedUpUntil) &&
    power &&
    (power.tone === "good" || sleeping || given || waiting)
      ? sleeping && !alwaysOn
        ? "Turning this on wakes it and keeps it running."
        : "Keeps it awake even when nobody uses it."
      : linuxAvailabilityDetail(workspace, personalLinux);
  const powerDetail =
    power?.tone === "good"
      ? alwaysOn || risk
        ? null
        : (linuxIdleBlockerDetail(workspace, true) ?? "Sleeps when nobody needs it.")
      : sleeping && given
        ? workspace.sshWake?.grants.length
          ? "Tasks, automations and approved SSH shortcuts can wake it."
          : "Tasks and automations can wake it."
        : power?.detail;
  const canLink =
    !workspace.connectionPendingUpdate &&
    ((setup && device === "available") ||
      (running &&
        (device === "available" ||
          device === "expired" ||
          (!personalLinux && device === "offline"))));
  // The Home can gain or lose connection support without changing the disk revision.
  useEffect(() => {
    if (linking && (!canLink || linking !== device)) setLinking(undefined);
  }, [linking, canLink, device]);
  // Nothing reaches a personal Linux computer from outside, so no key can open it.
  const needKey = setup && !canLink && !personalLinux;
  const reconnect = device === "offline";
  const detail = resting
    ? null
    : power
      ? powerDetail
      : failed
        ? "We couldn’t confirm the state of Linux. It may still be running."
        : sleeping
          ? linuxWakeDetail(workspace)
          : state === "stopped"
            ? "Start Linux to run tasks or connect again."
            : setup
              ? "Install Linux apps, keep projects here and run agents after you close your laptop."
              : "Opensteer stays online when Linux stops.";
  const stop = (
    <button
      type="button"
      className="btn"
      aria-haspopup="dialog"
      disabled={waiting}
      onClick={() => setConfirmingStop(stopScope)}
    >
      {power?.stop ?? "Stop Linux"}
    </button>
  );
  const planHasSandboxes =
    workspace.plan &&
    (workspace.plan.sandbox.included > 0 ||
      activeWorkers > 0 ||
      Boolean(workspace.plan.sandboxes?.length));
  return (
    <SettingsGroup
      heading={
        workspace.plan
          ? planHasSandboxes
            ? "Main computer and sandboxes"
            : "Main computer"
          : personalLinux
            ? "Your agents’ computer"
            : "Linux workspace"
      }
      headingId="linux-workspace"
    >
      <SettingsRow
        className={actionClass}
        title={
          <span role="status">
            {power?.label ?? (sleeping ? "Linux is sleeping" : linuxWorkspaceTitles[state])}
          </span>
        }
        detail={
          showTrafficNotice && workspace.trafficNotice ? (
            <>
              {detail}
              {detail && <br />}
              <span role="status">{workspace.trafficNotice}</span>
            </>
          ) : (
            detail
          )
        }
        action={
          running ? (
            stop
          ) : !resting && (state === "stopped" || failed) ? (
            <button
              type="button"
              className="btn btn--primary"
              disabled={pending}
              onClick={() => change({ kind: "start" })}
            >
              {power?.start ?? "Start Linux"}
            </button>
          ) : undefined
        }
      />
      {sleeping ? (
        <SettingsRow
          className={actionClass}
          title="Automatic wake"
          detail={risk ?? (power ? cloudWords("cloud.personal.noWake") : linuxKeepStoppedDetail)}
          action={
            <button
              type="button"
              className="btn"
              disabled={waiting}
              aria-haspopup={power ? "dialog" : undefined}
              onClick={() => (power ? setConfirmingStop(stopScope) : change({ kind: "stop" }))}
            >
              {power?.stop ?? "Keep Linux stopped"}
            </button>
          }
        />
      ) : null}
      {failed ? (
        <SettingsRow
          className={actionClass}
          title={
            risk ? "Power" : power ? "Shut down if it’s running" : "Stop Linux if it’s running"
          }
          detail={risk ?? "Stops programs and SSH sessions."}
          action={stop}
        />
      ) : null}
      {personalLinux ? (
        canLink ? (
          <SettingsRow
            className={actionClass}
            title={cloudWords("cloud.personal.retry")}
            detail={cloudWords("cloud.personal.retryDetail")}
            action={
              <button
                type="button"
                className="btn"
                disabled={waiting}
                aria-haspopup="dialog"
                onClick={() => setLinking(device)}
              >
                {cloudWords("cloud.personal.retry")}
              </button>
            }
          />
        ) : null
      ) : workspace.connectionPendingUpdate ? (
        <SettingsRow
          title="Waiting for Opensteer"
          detail="You can connect once your Cloud Computer confirms Linux support. SSH access is set up separately."
        />
      ) : (running || setup || (state === "starting" && device === "connecting")) && device ? (
        <SettingsRow
          className="linux-workspace-action"
          title={
            device === "online"
              ? "Connected to Opensteer"
              : device === "connecting"
                ? "Connecting to Opensteer…"
                : device === "offline"
                  ? "Waiting for Linux to reconnect"
                  : "Use Linux in Opensteer"
          }
          detail={
            device === "online"
              ? "For a new task, select Linux workspace in the computer menu. Use Choose AI to sign in on Linux if needed. Open Devices to check or restore access."
              : device === "connecting"
                ? "Linux will appear in Devices when it connects."
                : device === "offline"
                  ? "Linux retries automatically. Check access in Devices. Connect again only if you removed Linux."
                  : device === "expired"
                    ? "The last connection request expired. Try connecting again."
                    : "Run agents in your Linux projects and use your installed tools."
          }
          action={
            canLink ? (
              <button
                type="button"
                className="btn btn--primary"
                aria-haspopup="dialog"
                disabled={waiting}
                onClick={() => setLinking(device)}
              >
                {setup
                  ? "Set up and connect"
                  : reconnect
                    ? "Connect again"
                    : "Connect to Opensteer"}
              </button>
            ) : undefined
          }
        />
      ) : null}
      {running && keys.length > 0 && !ssh ? (
        <SettingsRow
          title={workspace.sshDelayed ? "SSH is taking longer than usual" : "Setting up SSH…"}
          detail={
            workspace.sshDelayed
              ? "We’ll keep trying. Linux is running. You can still use connected agents while you wait."
              : "Your connection details will appear here when SSH is ready."
          }
        />
      ) : null}
      {state !== "available" && !workspace.keepRunningOff ? (
        <SettingsRow
          title={keepRunning}
          detail={<span id="linux-availability">{availability}</span>}
          action={
            <SettingsSwitch
              label={keepRunning}
              checked={alwaysOn}
              describedBy="linux-availability"
              disabled={waiting || state === "failed"}
              onChange={(next) => change({ kind: "availability", alwaysOn: next })}
            />
          }
        />
      ) : null}
      <LinuxSize
        workspace={workspace}
        given={given}
        pending={waiting}
        change={change}
        {...(running && readRunning ? { readRunning } : {})}
      />
      <Workers
        key={JSON.stringify([
          computerId,
          revision,
          workspace.workerAccess,
          workspace.workerLimit,
          state,
          activeWorkers,
        ])}
        workspace={workspace}
        summary={given ? "given" : personalLinux ? "personal" : "linux"}
        pending={pending}
        change={change}
      />
      {connection ? (
        <div className="card__form">
          <CopyBlock
            label="Connect from a terminal"
            value={`ssh -p ${connection.port} ${connection.user}@${connection.address}`}
          />
          <CopyBlock
            label="Check the server fingerprint before you connect"
            value={connection.fingerprint}
          />
        </div>
      ) : null}
      {keys.map((fingerprint) => (
        <SettingsRow
          key={fingerprint}
          className="linux-workspace-action"
          title="Authorized SSH key"
          detail={<code dir="ltr">{fingerprint}</code>}
          action={
            <button
              className="settings-link settings-link--danger"
              aria-label={`Remove SSH key ${fingerprint}`}
              aria-haspopup="dialog"
              type="button"
              disabled={waiting}
              onClick={() => setRemove(fingerprint)}
            >
              Remove
            </button>
          }
        />
      ))}
      {personalLinux ? null : needKey || adding ? (
        <form
          className="card__form linux-workspace-key"
          onKeyDown={(event) => {
            if (event.key !== "Escape" || needKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            closeKeyForm();
          }}
          onSubmit={(event) => {
            event.preventDefault();
            if (!publicKey.success || waiting) return;
            change({ kind: "authorize", publicKey: publicKey.data });
            closeKeyForm();
          }}
        >
          <label className="field">
            <span className="field__label">SSH public key</span>
            <input
              ref={keyInput}
              className="text-input"
              dir="ltr"
              aria-invalid={invalidKey}
              aria-describedby={invalidKey ? "linux-key-hint linux-key-error" : "linux-key-hint"}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              disabled={waiting}
              maxLength={1024}
              placeholder="ssh-ed25519 …"
              value={key}
              onChange={(event) => setKey(event.currentTarget.value)}
            />
          </label>
          <div id="linux-key-hint">
            <p className="card__row-detail">
              Paste the contents of <code>~/.ssh/id_ed25519.pub</code>. Its owner will have
              administrator access to Linux. Keep your private key on your device.
            </p>
            {!keys.length ? (
              <p className="card__row-detail">
                The first key gives Linux a stable public IP address for SSH. Existing network
                connections may reconnect. The address stays reserved when you remove your keys.
              </p>
            ) : null}
          </div>
          {invalidKey ? (
            <div id="linux-key-error">
              <SettingsError message="Enter a single Ed25519 public key from a .pub file." />
            </div>
          ) : null}
          <div className="form-actions">
            {!needKey ? (
              <button className="btn btn--ghost" type="button" onClick={closeKeyForm}>
                Cancel
              </button>
            ) : null}
            <button
              className="btn btn--primary"
              type="submit"
              disabled={!publicKey.success || waiting}
            >
              {!running && !keys.length ? "Add key and start Linux" : "Authorize key"}
            </button>
          </div>
        </form>
      ) : (
        <SettingsRow
          className="linux-workspace-action"
          title={keys.length ? "Connect another device" : "Use SSH or T3 Code"}
          detail={keys.length ? undefined : "Add a public key to connect from your computer."}
          action={
            <button
              ref={addKey}
              className="btn"
              type="button"
              disabled={waiting}
              onClick={() => setAdding(true)}
            >
              Add SSH key
            </button>
          }
        />
      )}
      {connection || showSshWake ? (
        <div className="linux-workspace-guides">
          {connection ? <T3Connection ssh={connection} powerWarning={risk} /> : null}
          {showSshWake ? (
            <SshWake
              computerId={computerId}
              workspace={workspace}
              pending={pending}
              change={change}
            />
          ) : null}
        </div>
      ) : null}
      {linking && linking === device && canLink ? (
        <Dialog
          labelledBy="linux-connect-title"
          title={
            personalLinux
              ? "Try setup again?"
              : reconnect
                ? "Connect Linux again?"
                : "Connect Linux to Opensteer?"
          }
          onClose={() => setLinking(undefined)}
          footer={
            <>
              <button
                className="btn btn--ghost"
                type="button"
                onClick={() => setLinking(undefined)}
              >
                Cancel
              </button>
              <button
                className="btn btn--primary"
                type="button"
                disabled={waiting || !canLink}
                onClick={() => {
                  change({ kind: "connect" });
                  setLinking(undefined);
                }}
              >
                {personalLinux ? cloudWords("cloud.personal.retry") : "Connect Linux"}
              </button>
            </>
          }
        >
          {personalLinux ? (
            <p>{cloudWords("cloud.personal.retryConfirm")}</p>
          ) : (
            <>
              <p>
                Agents in this Opensteer can run tasks, read and change files, and run commands on
                Linux. The Linux account can install software as an administrator.
              </p>
              {setup ? <p>This starts your Linux workspace. No SSH key is required.</p> : null}
              {reconnect ? (
                <p>
                  Only reconnect if you removed the previous device. A new connection can appear as
                  a separate device.
                </p>
              ) : null}
              <p>
                Browser and app access start off. You can change access or remove Linux in Devices.
              </p>
            </>
          )}
        </Dialog>
      ) : null}
      {confirmingStop === stopScope && (running || failed || (power && sleeping)) ? (
        <Dialog
          labelledBy="linux-stop-title"
          title={power?.question ?? "Stop Linux?"}
          onClose={() => setConfirmingStop(undefined)}
          footer={
            <>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => setConfirmingStop(undefined)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--danger"
                disabled={waiting}
                onClick={() => {
                  change({ kind: "stop" });
                  setConfirmingStop(undefined);
                }}
              >
                {power?.stop ?? "Stop Linux"}
              </button>
            </>
          }
        >
          <p>
            {power?.warning ??
              "Save your work first. This closes programs and SSH sessions. You can lose unsaved work. Opensteer tasks will wait for you to start Linux."}
          </p>
          {risk ? <p>{risk}</p> : null}
          {activeWorkers > 0 ? (
            <p role="status">{cloudComputerStopWorkersWarning(workspace, personalLinux)}</p>
          ) : null}
        </Dialog>
      ) : null}
      {remove && keys.includes(remove) ? (
        <Dialog
          labelledBy="linux-remove-key-title"
          title="Remove SSH key?"
          onClose={() => setRemove(null)}
          footer={
            <>
              <button type="button" className="btn btn--ghost" onClick={() => setRemove(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--danger"
                disabled={waiting}
                onClick={() => {
                  change({ kind: "revoke", fingerprint: remove });
                  setRemove(null);
                }}
              >
                Remove key
              </button>
            </>
          }
        >
          <p>
            This key will no longer open new connections.{" "}
            {risk
              ? "Removing it won’t disconnect existing sessions."
              : `${power ? "Shut down the computer" : "Stop Linux"} to disconnect existing sessions.`}
          </p>
          {workspace.sshWake?.grants.some((grant) => grant.fingerprint === remove) ? (
            <p>This also turns off SSH wake for this key.</p>
          ) : null}
          <code className="linux-workspace-fingerprint" dir="ltr">
            {remove}
          </code>
        </Dialog>
      ) : null}
    </SettingsGroup>
  );
}

function T3Connection({
  ssh,
  powerWarning,
}: {
  readonly ssh: NonNullable<LinuxWorkspace["ssh"]>;
  readonly powerWarning: string | undefined;
}) {
  return (
    <SettingsDisclosure id="linux-t3-connection" icon="terminal" title="Connect T3 Code">
      <div className="linux-workspace-guide">
        <p>
          Add this entry to <code>~/.ssh/config</code> on your computer. In T3 Code, open Settings →
          Environments → Add environment → SSH and enter <code>opensteer-linux</code>.
        </p>
        <CopyBlock
          label="SSH configuration"
          value={`Host opensteer-linux\n  HostName ${ssh.address}\n  Port ${ssh.port}\n  User ${ssh.user}\n  ConnectTimeout 10\n  ConnectionAttempts 3\n  ServerAliveInterval 30\n  ForwardAgent no`}
        />
        <p>
          If you use multiple keys, add <code>IdentitiesOnly yes</code> and{" "}
          <code>IdentityFile ~/.ssh/id_ed25519</code> under <code>Host opensteer-linux</code>. Use
          the path to your matching key on this computer.
        </p>
        <CopyBlock
          label="Server key for ~/.ssh/known_hosts"
          value={`[${ssh.address}]:${ssh.port} ${ssh.hostKey}`}
        />
        <p>
          <strong>Keep working when you close your laptop</strong>
        </p>
        <p>
          Finish active turns, then install the T3 Code background service on Linux. It starts again
          after a reboot. Reconnect to the same SSH environment.
        </p>
        <CopyBlock label="Run once in a Linux terminal" value="t3 service install" />
        <p>
          Check it with <code>t3 service status</code>. By default, the service keeps the computer
          awake, which can cost money.{" "}
          {powerWarning ?? (
            <>
              Run <code>pcc sleep allow t3code.service</code> to let the service sleep. T3 Code
              keeps the computer awake while agents work. Disconnect SSH when you’re done. Wake
              through Opensteer or the SSH wake shortcut.
            </>
          )}
        </p>
        <p>
          Use <code>pcc sleep status</code> to check the setting. To remove the service, finish
          active turns and run <code>t3 service uninstall</code> on Linux.
        </p>
      </div>
    </SettingsDisclosure>
  );
}
