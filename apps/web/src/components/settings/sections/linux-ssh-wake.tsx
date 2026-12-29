import {
  linuxSshWakePath,
  type CloudComputerId,
  type LinuxWorkspace,
  type LinuxWorkspaceChangeRequest,
} from "@opensteer/control-plane-protocol";
import { useId, useState } from "react";
import source from "../../../../cli/opensteer-linux.py?raw";
import { CopyBlock } from "../../copy-block.js";
import { Dialog } from "../../dialog.js";
import { saveFile } from "../../file-actions.js";
import { SettingsDisclosure, SettingsRow } from "../primitives.js";

type Access = NonNullable<LinuxWorkspace["sshWake"]>;
type Grant = Access["grants"][number];
type Connection = NonNullable<LinuxWorkspace["ssh"]>;

function connection(workspace: LinuxWorkspace) {
  return workspace.state === "running" &&
    workspace.device === "online" &&
    !workspace.connectionPendingUpdate &&
    workspace.keys.length
    ? workspace.ssh
    : undefined;
}

export function sshWakeAvailable(workspace: LinuxWorkspace | undefined) {
  return Boolean(workspace?.sshWake && (workspace.sshWake.grants.length || connection(workspace)));
}

export function SshWake({
  computerId,
  workspace,
  pending,
  change,
}: {
  readonly computerId: CloudComputerId;
  readonly workspace: LinuxWorkspace;
  readonly pending: boolean;
  readonly change: (change: LinuxWorkspaceChangeRequest["change"]) => void;
}) {
  const { sshWake, keys } = workspace;
  if (!sshWake) return null;
  const ready = connection(workspace);
  const { grants, origin, revision } = sshWake;
  return (
    <SettingsDisclosure
      id="linux-ssh-wake"
      icon="terminal"
      title="Wake from SSH or T3 Code"
      status={grants.length ? "On" : "Off"}
    >
      <div className="linux-workspace-guide">
        <p>
          Use a separate SSH shortcut on macOS or Linux to wake Linux after idle sleep. You’ll need
          Python 3.8 or later, recent OpenSSH and the matching key in your SSH agent. Ordinary SSH
          connections won’t wake Linux.
        </p>
        {!ready ? <p>Start the computer and wait for it to connect to set up a shortcut.</p> : null}
        {keys.map((fingerprint) => {
          const grant = grants.find((item) => item.fingerprint === fingerprint);
          if (!ready && !grant) return null;
          // A refresh can change permission without changing the power revision.
          return (
            <WakeKey
              key={JSON.stringify([
                origin,
                revision,
                fingerprint,
                grant?.id,
                ready?.address,
                ready?.hostKey,
              ])}
              fingerprint={fingerprint}
              grant={grant}
              pending={pending}
              submit={(enabled) =>
                change({ kind: "ssh-wake", fingerprint, accessRevision: revision, enabled })
              }
              guide={
                grant && ready ? (
                  <Shortcut computerId={computerId} origin={origin} grant={grant} ssh={ready} />
                ) : null
              }
            />
          );
        })}
        {grants.length ? (
          <p>
            Turning off wake disables the shortcut. It won’t close open sessions or remove the key
            from Linux.
          </p>
        ) : null}
      </div>
    </SettingsDisclosure>
  );
}

function WakeKey({
  fingerprint,
  grant,
  guide,
  pending,
  submit,
}: {
  readonly fingerprint: string;
  readonly grant: Grant | undefined;
  readonly guide: React.ReactNode;
  readonly pending: boolean;
  readonly submit: (enabled: boolean) => void;
}) {
  const id = useId();
  const [review, setReview] = useState(false);
  const [open, setOpen] = useState(false);
  return (
    <>
      <SettingsRow
        className="linux-workspace-action"
        title={grant ? "Wake allowed" : "Wake off"}
        detail={
          <code id={id} dir="ltr">
            {fingerprint}
          </code>
        }
        action={
          grant ? (
            <>
              {guide ? (
                <button
                  type="button"
                  className="btn"
                  aria-describedby={id}
                  aria-expanded={open}
                  onClick={() => setOpen(!open)}
                >
                  {open ? "Hide shortcut" : "Set up shortcut"}
                </button>
              ) : null}
              <button
                type="button"
                className="settings-link settings-link--danger"
                aria-describedby={id}
                disabled={pending}
                onClick={() => submit(false)}
              >
                Turn off SSH wake
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn"
              aria-haspopup="dialog"
              aria-describedby={id}
              disabled={pending}
              onClick={() => setReview(true)}
            >
              Allow SSH wake
            </button>
          )
        }
      />
      {open ? guide : null}
      {review ? (
        <Dialog
          title="Allow this SSH key to wake Linux?"
          labelledBy="linux-ssh-review-title"
          onClose={() => setReview(false)}
          footer={
            <>
              <button type="button" className="btn btn--ghost" onClick={() => setReview(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={pending}
                onClick={() => {
                  setReview(false);
                  submit(true);
                }}
              >
                Allow wake
              </button>
            </>
          }
        >
          <code className="linux-workspace-fingerprint" dir="ltr">
            {fingerprint}
          </code>
          <p>
            Anyone with this key and shortcut can wake Linux after idle sleep. SSH connections and
            automatic T3 Code reconnects can keep Linux running, which can cost money.
          </p>
          <p>
            After a manual shutdown, start the computer from these settings. You can turn off wake
            for this key at any time.
          </p>
        </Dialog>
      ) : null}
    </>
  );
}

function Shortcut({
  computerId,
  origin,
  grant,
  ssh,
}: {
  readonly computerId: CloudComputerId;
  readonly origin: string;
  readonly grant: Grant;
  readonly ssh: Connection;
}) {
  const alias = `opensteer-linux-${grant.id.slice(0, 8)}`;
  const filename = `${alias}.py`;
  const download = () => {
    // Only public connection facts. Never export an Account session or a private key.
    const config = JSON.stringify({
      origin,
      computerId,
      path: linuxSshWakePath(computerId),
      grantId: grant.id,
      fingerprint: grant.fingerprint,
      address: ssh.address,
      port: ssh.port,
      hostKey: ssh.hostKey,
    });
    saveFile(new Blob([source.replace("CONFIG = None", () => "CONFIG = " + config)]), filename);
  };
  // An isolated alias pins the actual server key even when an address is
  // reused. OpenSSH verifies it before authenticating the terminal session.
  const block = `Host ${alias}
  HostName ${ssh.address}
  Port ${ssh.port}
  User ${ssh.user}
  IdentityFile ~/.ssh/id_ed25519.pub
  IdentitiesOnly yes
  ForwardAgent no
  ControlMaster no
  ControlPath none
  HostKeyAlias ${alias}
  HostKeyAlgorithms ssh-ed25519
  StrictHostKeyChecking yes
  VerifyHostKeyDNS no
  UpdateHostKeys no
  UserKnownHostsFile /dev/null
  GlobalKnownHostsFile /dev/null
  KnownHostsCommand /bin/echo ${alias} ${ssh.hostKey}
  ConnectTimeout 240
  ConnectionAttempts 1
  ServerAliveInterval 30
  ProxyUseFdpass yes
  ProxyCommand python3 -I -B ~/.ssh/${filename} connect-fd ~/.ssh/id_ed25519.pub`;
  return (
    <>
      <p>
        Save the helper as <code>~/.ssh/{filename}</code>. It asks your SSH agent to sign a wake
        request. Your private key stays on this computer.
      </p>
      <div>
        <button type="button" className="btn" onClick={download}>
          Download SSH helper
        </button>
      </div>
      <CopyBlock
        label="If the helper is in Downloads, run this in a local terminal"
        value={`install -m 600 "$HOME/Downloads/${filename}" "$HOME/.ssh/${filename}"`}
      />
      <p>
        Load your key with <code>ssh-add ~/.ssh/id_ed25519</code>. If you use a different key,
        change the path here and both <code>.pub</code> paths below. Paste this shortcut before any{" "}
        <code>Host *</code> defaults.
      </p>
      <CopyBlock label="Shortcut for ~/.ssh/config" value={block} />
      <CopyBlock label="Connect and wake if needed" value={`ssh ${alias}`} />
      <p>
        In T3 Code, open Settings → Environments → Add environment → SSH and enter{" "}
        <code>{alias}</code>. The shortcut waits for your computer to wake before SSH signs in.
      </p>
    </>
  );
}
