import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { harnessDriverLabel } from "@opensteer/core";
import type { ModelServer, ModelServerRuntime } from "@opensteer/protocol";
import {
  modelServerAddress,
  modelServerConnectEngine,
  modelServerEngines,
  modelServerKey,
  modelServerName,
  modelServerRuntimeChoices,
  modelServerStateLine,
  normalizeServerAddress,
  serverAddressProblem,
  unwrapRpcResult,
  type EnvironmentSummary,
  type HarnessSummary,
  type HostClient,
  type ModelServerEngine,
} from "@opensteer/client/host";
import { outcomeWords, runAction, runRead } from "../../use-action.js";
import { Dialog } from "../../dialog.js";
import { SegmentedControl } from "../../segmented-control.js";

/** What Connect creates: an account of `engine` for the server at `baseUrl`. */
export interface ModelServerConnection {
  readonly baseUrl: string;
  readonly engine: ModelServerEngine;
  readonly runtime: ModelServerRuntime;
}

type Discovery =
  | { readonly kind: "looking" }
  | { readonly kind: "found"; readonly servers: readonly ModelServer[] }
  | { readonly kind: "failed"; readonly message: string };

/** The servers one computer has that no account uses yet. */
export interface ModelServers {
  readonly discovery: Discovery;
  readonly found: readonly ModelServer[];
  readonly lookAgain: () => void;
  /** This computer can be asked, and can connect what it finds. */
  readonly manageable: boolean;
}

/**
 * Asks a computer which model servers it has each time it is shown, so a
 * server started a moment ago is here without anyone typing where it listens.
 */
export function useModelServers(
  client: HostClient,
  environment: EnvironmentSummary | null | undefined,
  /** The accounts on that computer that already talk to one. */
  accounts: readonly HarnessSummary[],
): ModelServers {
  const [discovery, setDiscovery] = useState<Discovery>({ kind: "looking" });
  const generation = useRef(0);
  const environmentId = environment?.id ?? null;
  // Only a computer that runs engines uses these servers.
  const manageable =
    environment != null &&
    environment.harnessDrivers.length > 0 &&
    environment.connected &&
    environment.harnessAuthenticationAllowed;

  const lookAgain = useCallback(() => {
    if (environmentId === null) return;
    const current = ++generation.current;
    setDiscovery({ kind: "looking" });
    void runRead(client, {
      resource: "model servers",
      read: async () =>
        unwrapRpcResult(await client.rpc["harness.modelServers.discover"]({ environmentId })),
    }).then((result) => {
      if (current !== generation.current) return;
      setDiscovery(
        result.ok
          ? { kind: "found", servers: result.value.servers }
          : { kind: "failed", message: result.words ?? "" },
      );
    });
  }, [client, environmentId]);

  useEffect(() => {
    if (manageable) lookAgain();
    return () => {
      generation.current += 1;
    };
  }, [lookAgain, manageable]);

  const connected = new Set(
    accounts.map(({ endpoint, id }) => modelServerKey(endpoint?.runtime, endpoint?.baseUrl ?? id)),
  );
  return {
    discovery,
    found:
      manageable && discovery.kind === "found"
        ? discovery.servers.filter(
            (server) => !connected.has(modelServerKey(server.runtime, server.baseUrl)),
          )
        : [],
    lookAgain,
    manageable,
  };
}

/** The model servers a computer has, each a press away from being an account. */
export function ModelServersPanel({
  client,
  computerName,
  connecting,
  disabled,
  environment,
  mark,
  onConnect,
  servers: { discovery, found, lookAgain, manageable },
  titleId,
}: {
  readonly client: HostClient;
  readonly computerName: string;
  /** The server whose Connect is in flight, by `modelServerKey`. */
  readonly connecting: string | null;
  /** Another change on this page is in flight. */
  readonly disabled: boolean;
  readonly environment: EnvironmentSummary;
  readonly mark: ReactNode;
  readonly onConnect: (connection: ModelServerConnection, onConnected: () => void) => void;
  readonly servers: ModelServers;
  readonly titleId: string;
}) {
  const [adding, setAdding] = useState(false);
  const connect = (server: ModelServer) => {
    const engine = modelServerConnectEngine(environment.harnessDrivers, server.runtime);
    if (engine) {
      onConnect({ baseUrl: server.baseUrl, engine, runtime: server.runtime }, lookAgain);
    }
  };
  const look = (
    <button className="btn btn--small" onClick={lookAgain} type="button">
      Look again
    </button>
  );

  return (
    <>
      {adding ? (
        <AddModelServerDialog
          busy={connecting !== null}
          client={client}
          computerName={computerName}
          environment={environment}
          onClose={() => setAdding(false)}
          onConnect={(connection) =>
            onConnect(connection, () => {
              setAdding(false);
              lookAgain();
            })
          }
        />
      ) : null}
      <header className="ai-detail__head">
        {mark}
        <div className="ai-detail__heading">
          <h2 className="ai-detail__title" id={titleId} tabIndex={-1}>
            Model servers
          </h2>
          <p className="ai-detail__facts">On {computerName}</p>
        </div>
        {manageable ? (
          <button className="btn" disabled={disabled} onClick={() => setAdding(true)} type="button">
            Add a server
          </button>
        ) : null}
      </header>
      {found.length > 0 ? (
        <ul className="ai-servers">
          {found.map((server) => {
            const key = modelServerKey(server.runtime, server.baseUrl);
            const engine = modelServerConnectEngine(environment.harnessDrivers, server.runtime);
            const usable = server.status === "ready" || server.status === "needs-key";
            return (
              <li className="ai-connection" key={key}>
                <p>
                  <strong>{modelServerName(server.runtime)}</strong>
                  <span>{modelServerStateLine(server)}</span>
                  <span>{modelServerAddress(server.baseUrl)}</span>
                </p>
                {usable ? (
                  <button
                    className="btn btn--primary btn--small"
                    disabled={disabled || engine === undefined}
                    onClick={() => connect(server)}
                    title={
                      engine ? undefined : "Pi can't run here. Add the server with another agent."
                    }
                    type="button"
                  >
                    {connecting === key ? "Connecting…" : "Connect"}
                  </button>
                ) : (
                  look
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {!manageable ? null : discovery.kind === "looking" ? (
        <p className="ai-servers__empty" role="status">
          <span aria-hidden className="spinner" />
          Looking for model servers on {computerName}…
        </p>
      ) : discovery.kind === "failed" ? (
        <div className="ai-servers__empty" role="alert">
          <p>{discovery.message}</p>
          {look}
        </div>
      ) : found.length === 0 ? (
        <div className="ai-servers__empty">
          <p>
            {discovery.servers.length > 0
              ? "Every server found here is connected."
              : `No model servers on ${computerName} yet. Ollama, LM Studio and oMLX appear here once they're installed.`}
          </p>
          {look}
        </div>
      ) : null}
    </>
  );
}

type Check =
  | { readonly kind: "idle" }
  | { readonly kind: "checking"; readonly address: string }
  | { readonly kind: "found"; readonly address: string; readonly server: ModelServer }
  | { readonly kind: "failed"; readonly address: string; readonly message: string };

/**
 * A server on another computer, or one this computer runs somewhere its app
 * does not say: the person types where it is, the chosen computer asks it
 * what it is, and only a server that answered can be connected.
 */
function AddModelServerDialog({
  busy,
  client,
  computerName,
  environment,
  onClose,
  onConnect,
}: {
  readonly busy: boolean;
  readonly client: HostClient;
  readonly computerName: string;
  readonly environment: EnvironmentSummary;
  readonly onClose: () => void;
  readonly onConnect: (connection: ModelServerConnection) => void;
}) {
  const [address, setAddress] = useState("");
  const [touched, setTouched] = useState(false);
  const [check, setCheck] = useState<Check>({ kind: "idle" });
  // Only a server that did not say what it is can be named by the person.
  const [named, setNamed] = useState<ModelServerRuntime>("generic");
  const [engineKind, setEngineKind] = useState<string | null>(null);
  const baseUrl = normalizeServerAddress(address);
  const problem = touched && address.trim() !== "" ? serverAddressProblem(address) : null;
  // A different address is a different question; the last answer no longer applies.
  const current = check.kind !== "idle" && check.address === baseUrl ? check : null;
  const server = current?.kind === "found" ? current.server : null;
  const runtime = server ? (server.runtime === "generic" ? named : server.runtime) : null;
  const engines = runtime ? modelServerEngines(environment.harnessDrivers, runtime) : [];
  const engine = engines.find((candidate) => candidate.driverKind === engineKind) ?? engines[0];
  const connectable =
    server !== null &&
    runtime !== null &&
    engine !== undefined &&
    (server.status === "ready" || server.status === "needs-key");

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || current?.kind === "checking") return;
    if (connectable && runtime) {
      onConnect({ baseUrl, engine, runtime });
      return;
    }
    setTouched(true);
    if (serverAddressProblem(address) !== null) return;
    setCheck({ address: baseUrl, kind: "checking" });
    setNamed("generic");
    void runAction(client, {
      label: "check this server",
      done: "checked",
      happened: "this server was checked",
      execute: async () =>
        unwrapRpcResult(
          await client.rpc["harness.modelServers.discover"]({
            address: baseUrl,
            environmentId: environment.id,
          }),
        ),
    }).then((outcome) => {
      const answer = outcome.kind === "confirmed" ? outcome.value.servers[0] : undefined;
      setCheck(
        answer
          ? { address: baseUrl, kind: "found", server: answer }
          : {
              address: baseUrl,
              kind: "failed",
              message: outcomeWords(outcome) ?? "The server did not answer.",
            },
      );
    });
  };

  return (
    <Dialog
      footer={
        <>
          <button className="btn btn--ghost" disabled={busy} onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="btn btn--primary"
            disabled={busy || current?.kind === "checking" || address.trim() === ""}
            form="add-model-server-form"
            type="submit"
          >
            {connectable
              ? busy
                ? "Connecting…"
                : "Connect"
              : current?.kind === "checking"
                ? "Checking…"
                : "Check"}
          </button>
        </>
      }
      labelledBy="add-model-server-title"
      onClose={onClose}
      title="Add a model server"
    >
      <form className="add-account" id="add-model-server-form" onSubmit={submit}>
        <label className="field">
          <span className="field__label">Address</span>
          <input
            aria-invalid={problem !== null}
            autoCapitalize="off"
            autoCorrect="off"
            autoFocus
            className="text-input"
            disabled={busy}
            inputMode="url"
            onBlur={() => {
              if (address.trim() === "") return;
              setTouched(true);
              if (serverAddressProblem(address) === null) setAddress(baseUrl);
            }}
            onChange={(event) => setAddress(event.target.value)}
            placeholder="192.168.1.20:11434"
            spellCheck={false}
            // Not type="url": the browser would refuse "localhost:11434",
            // which is how servers print their own address.
            type="text"
            value={address}
          />
          <span className="field__hint">
            {problem ??
              `${computerName} connects to it, so localhost is that computer. Servers installed there are found without an address.`}
          </span>
        </label>
        {current?.kind === "failed" ? (
          <div className="notice notice--error" role="alert">
            {current.message}
          </div>
        ) : null}
        {server ? (
          <div
            className={`notice${server.status === "unavailable" ? " notice--error" : ""}`}
            role="status"
          >
            {server.runtime === "generic"
              ? `Found a server. ${modelServerStateLine(server)}`
              : `Found ${modelServerName(server.runtime)}. ${modelServerStateLine(server)}`}
          </div>
        ) : null}
        {server?.runtime === "generic" && server.status !== "unavailable" ? (
          <label className="field">
            <span className="field__label">Server</span>
            <select
              className="select-input"
              disabled={busy}
              onChange={(event) => setNamed(event.target.value as ModelServerRuntime)}
              value={named}
            >
              {modelServerRuntimeChoices.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </select>
            <span className="field__hint">
              It didn't say which server it is. Naming it lets Opensteer read each model's context
              size.
            </span>
          </label>
        ) : null}
        {connectable && engines.length > 1 ? (
          <div className="field">
            <span className="field__label">Runs with</span>
            <SegmentedControl
              ariaLabel="Runs with"
              className="settings-model-servers__choice"
              disabled={busy}
              onChange={setEngineKind}
              options={engines.map((candidate) => ({
                label: harnessDriverLabel(candidate.driverKind),
                value: candidate.driverKind,
              }))}
              value={engine.driverKind}
            />
            <span className="field__hint">
              Pi can be steered while it works; OpenCode can stop to ask you a question.
            </span>
          </div>
        ) : connectable ? (
          <p className="field__hint">Runs with {harnessDriverLabel(engine.driverKind)}.</p>
        ) : null}
      </form>
    </Dialog>
  );
}
