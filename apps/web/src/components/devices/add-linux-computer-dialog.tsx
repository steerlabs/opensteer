import { useId, useState } from "react";
import {
  computerConnectionCommands,
  deviceWords,
  runnerDistributionPrefix,
  runnerImageReference,
} from "@opensteer/client/computers";
import { mutationIdempotencyKey, unwrapRpcResult } from "@opensteer/client/host";
import { act, failureWords } from "../use-action.js";
import { useShell } from "../app-shell.js";
import { Dialog } from "../dialog.js";
import { SettingsError } from "../settings/primitives.js";
import { cancelDeviceSetup } from "./device-access.js";
import { localEnrollmentModules } from "./this-device.js";

export function AddLinuxComputerDialog({ onClose }: { readonly onClose: () => void }) {
  const titleId = useId();
  return (
    <Dialog
      footer={
        <button className="btn" onClick={onClose} type="button">
          Done
        </button>
      }
      labelledBy={titleId}
      onClose={onClose}
      title={<span id={titleId}>Add a Linux computer</span>}
    >
      <AddServer />
    </Dialog>
  );
}

export function AddServer() {
  const { hostClient, snapshot } = useShell();
  const [name, setName] = useState("Linux computer");
  const [temporary, setTemporary] = useState(false);
  const [issued, setIssued] = useState<{
    readonly enrollmentId: string;
    readonly ephemeral: boolean;
    readonly token: string;
    readonly hostOrigin: string;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const nameId = useId();
  const temporaryId = useId();
  const revision = import.meta.env.OPENSTEER_RUNNER_SOURCE_REVISION || undefined;
  const commands =
    issued && snapshot.deploymentShape && snapshot.identityConfig
      ? computerConnectionCommands({
          deploymentShape: snapshot.deploymentShape,
          enrollmentId: issued.enrollmentId,
          ephemeral: issued.ephemeral,
          hostOrigin: issued.hostOrigin,
          name: name.trim(),
          token: issued.token,
          runnerDistribution: runnerDistributionPrefix(
            import.meta.env.OPENSTEER_RUNNER_ARTIFACT_BASE_URL || undefined,
            revision,
          ),
          runnerImage: runnerImageReference(revision),
        })
      : null;
  async function mint(ephemeral: boolean) {
    const { target, result } = await act(
      hostClient,
      { label: "create this command", done: "created", happened: "this command was created" },
      async () => ({
        target: unwrapRpcResult(await hostClient.rpc["agentPhone.target.get"]({})),
        result: await hostClient.dispatch({
          allowedModules: [...localEnrollmentModules],
          access: { browser: true, apps: false, files: true },
          ...(ephemeral ? { ephemeral: true } : {}),
          idempotencyKey: mutationIdempotencyKey("server-add"),
          name: name.trim(),
          type: "runner.enrollment.createLocal",
        }),
      }),
    );
    if (result.type !== "runner.enrollment.createLocal") {
      setError("The command couldn’t be created.");
      return;
    }
    setIssued({ ...result, ephemeral, hostOrigin: target.hostUrl });
    setCancelled(false);
  }
  async function create() {
    if (pending || !name.trim()) return;
    setPending(true);
    setError(null);
    try {
      await mint(temporary);
    } catch (reason) {
      setError(failureWords(reason));
    } finally {
      setPending(false);
    }
  }
  async function toggleTemporary(next: boolean) {
    if (pending) return;
    if (!issued) {
      setTemporary(next);
      return;
    }
    setPending(true);
    setError(null);
    try {
      const outcome = await act(
        hostClient,
        { label: "update this command", done: "updated", happened: "this command was updated" },
        () => cancelDeviceSetup(hostClient, issued.enrollmentId),
      );
      if (outcome === "joined") {
        setError(`${name.trim()} already joined. Remove it from Devices instead.`);
        return;
      }
      setIssued(null);
      setTemporary(next);
      await mint(next);
    } catch (reason) {
      setError(failureWords(reason));
    } finally {
      setPending(false);
    }
  }
  async function cancel() {
    if (pending || !issued) return;
    setPending(true);
    setError(null);
    try {
      const outcome = await act(
        hostClient,
        { label: "cancel this setup", done: "cancelled", happened: "this setup was cancelled" },
        () => cancelDeviceSetup(hostClient, issued.enrollmentId),
      );
      if (outcome === "joined")
        setError(`${name.trim()} already joined. Remove it from Devices instead.`);
      else {
        setIssued(null);
        setCancelled(true);
      }
    } catch (reason) {
      setError(failureWords(reason));
    } finally {
      setPending(false);
    }
  }
  const temporaryChoice = (
    <label className="add-device__checkbox" htmlFor={temporaryId}>
      <input
        checked={temporary}
        disabled={pending}
        id={temporaryId}
        onChange={(event) => void toggleTemporary(event.currentTarget.checked)}
        type="checkbox"
      />
      <span className="add-device__checkbox-body">
        <span className="add-device__checkbox-title">
          {deviceWords("devices.temporary.option")}
        </span>
        <span className="add-device__checkbox-detail">
          {deviceWords("devices.temporary.optionDetail")}
        </span>
      </span>
    </label>
  );
  if (!commands)
    return (
      <div className="add-device__panel">
        {cancelled ? (
          <p className="notice" role="status">
            That command no longer works.
          </p>
        ) : null}
        <label className="field" htmlFor={nameId}>
          <span className="field__label">Name</span>
          <input
            className="text-input"
            id={nameId}
            maxLength={120}
            onChange={(event) => setName(event.target.value)}
            value={name}
          />
        </label>
        {temporaryChoice}
        <button
          className="btn btn--primary"
          disabled={pending || !name.trim()}
          onClick={() => void create()}
          type="button"
        >
          {pending ? "Creating…" : "Create connection command"}
        </button>
        <SettingsError message={error} />
      </div>
    );
  return (
    <div className="add-device__panel">
      <p>Run one of these on {name.trim()}. It joins once, and the command then stops working.</p>
      {temporaryChoice}
      <CommandBlock command={commands.container} label="With Docker" />
      {commands.bareHost ? (
        <CommandBlock command={commands.bareHost} label="Without Docker" />
      ) : null}
      <div>
        <button
          className="btn btn--small"
          disabled={pending}
          onClick={() => void cancel()}
          type="button"
        >
          {pending ? "Cancelling…" : "Cancel setup"}
        </button>
      </div>
      <SettingsError message={error} />
    </div>
  );
}

function CommandBlock({ command, label }: { readonly command: string; readonly label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="add-device__command">
      <div className="add-device__command-head">
        <span className="add-device__label">{label}</span>
        <button
          className="btn btn--small"
          onClick={() =>
            void navigator.clipboard
              ?.writeText(command)
              .then(() => setCopied(true))
              .catch(() => undefined)
          }
          type="button"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre>
        <code>{command}</code>
      </pre>
    </div>
  );
}
