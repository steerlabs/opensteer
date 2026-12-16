import { clientScopeKey } from "@opensteer/client/connections";
import { presentClientIssue } from "@opensteer/client/feedback";
import { createClientRead } from "@opensteer/client/reads";
import { Link } from "react-router";
import { observeVisibleAnimation } from "../../lib/visible-animation.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { agentViewPath, taskPath } from "../workspace/navigation.js";
import { useComputerAppApproval } from "./computer-app-approval.js";
import {
  computerAppIdentityKey,
  desktopAppKey,
  macAppIdentityOf,
  type ComputerAppIdentity,
  type ComputerUseAppApproval,
  type DesktopAppIdentity,
  type PortableDesktopAppIdentity,
} from "@opensteer/integration-core/computer-app";
import type { IntegrationAccess } from "@opensteer/integration-core/access";
import type { DesktopOpenComputerUsePermissionsPanelResult } from "@opensteer/protocol/desktop";
import type {
  ComputerUseInstalledApp,
  ComputerUsePermissionPane,
  ComputerUseSessionSummary,
  MachineSummary,
  PermissionRemedyCode,
} from "@opensteer/protocol";
import {
  askForEachComputerUseApp,
  cancelComputerUseSetup,
  computerUseAccessLabel,
  computerUseAppApprovalDetail,
  computerUseAppApprovalLabel,
  computerUseAppApprovalsTitle,
  computerUseApproveOn,
  computerUseAutomaticFootnote,
  computerUseConfirmApproval,
  computerUseDesktopAbilities,
  computerUseDesktopRemedies,
  computerUseFirstRun,
  computerUseGrantLabel,
  computerUseGrantOrder,
  computerUseGrantPurpose,
  computerUseHelperName,
  computerUseInstallOn,
  computerUseIntroduction,
  computerUsePendingAction,
  computerUseSessionTitle,
  computerUseSetUpFrom,
  computerUseSetUpFromSteps,
  computerUseSetupQuestion,
  computerUseStatusLine,
  computerUseTakeBack,
  computerUseTone,
  computerUseWhere,
  computerUseStops,
  takeBackComputerUseApp,
  type ComputerUseAppRow,
  type ComputerUseDesktop,
  type ComputerUseGrant,
  type ComputerUsePendingApp,
  type ComputerUseTone,
  type ComputerUseView,
  type ComputerUseViewer,
} from "@opensteer/client/integrations";
import {
  mutationIdempotencyKey,
  namedAgent,
  unwrapRpcResult,
  type HostClient,
} from "@opensteer/client/host";
import {
  useClientConnection,
  useClientRead,
  useComputerUseStop,
  useConnectedAgents,
} from "@opensteer/client/react";
import { useEffect, useMemo, useRef, useState } from "react";

import { desktopBridge } from "../../desktop/desktop-bridge.js";
import { act, failureWords, useDisposedWithView } from "../use-action.js";

import { AppMark } from "./app-icons.js";

/**
 * One app the Add app picker lists: a Mac's, or — from its v12 driver's `apps.installed` — a
 * Windows or Linux computer's.
 */
type InstalledDesktopApp = Omit<ComputerUseInstalledApp, "identity"> & {
  readonly identity: ComputerAppIdentity | PortableDesktopAppIdentity;
};

/**
 * What one picked app is asked for by: a Mac app's bundle id, exactly as before, or a Windows or
 * Linux app's opaque key.
 */
function pickerKey(identity: DesktopAppIdentity): string {
  return macAppIdentityOf(identity)?.bundleId ?? desktopAppKey(identity);
}

const appRequestKeyPrefix = "computer-use:request:";
/** The Host's limit on any command's idempotency key. */
const idempotencyKeyMaxLength = 255;
/** `:` and the UUID `mutationIdempotencyKey` appends. */
const idempotencyKeySuffixLength = 37;
/** The most of an app's key an approval request's idempotency key can carry. */
const appRequestKeyMaxLength =
  idempotencyKeyMaxLength - appRequestKeyPrefix.length - idempotencyKeySuffixLength;

/**
 * The idempotency key prefix of one app's approval request. A Mac's bundle id and almost every
 * Windows or Linux key fit as they are; a longer one — a Windows executable path may run past
 * 180 characters, and up to 1,024 — is cut and ends in a digest of the whole key, so the
 * command always fits the Host's limit and two long paths never share a prefix.
 */
function computerUseAppRequestKey(identity: DesktopAppIdentity): string {
  const key = pickerKey(identity);
  if (key.length <= appRequestKeyMaxLength) return `${appRequestKeyPrefix}${key}`;
  const digest = `${fnv1a32(key, 0x811c9dc5)}${fnv1a32(key, 0x050c5d1f)}`;
  let end = appRequestKeyMaxLength - digest.length - 1;
  // Never cut a surrogate pair in half.
  const last = key.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${appRequestKeyPrefix}${key.slice(0, end)}#${digest}`;
}

function fnv1a32(text: string, basis: number): string {
  let hash = basis;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** What tells apart two apps that go by one name: a bundle id, an AppUserModelID, a desktop file. */
function pickerDetail(identity: DesktopAppIdentity): string {
  const mac = macAppIdentityOf(identity);
  if (mac) return mac.bundleId;
  if ("platform" in identity && identity.platform === "windows")
    return identity.appUserModelId ?? identity.executableIdentity;
  if ("platform" in identity && identity.platform === "linux")
    return identity.desktopId ?? identity.executableIdentity;
  return identity.displayName;
}
import { unsignedBuildSentence } from "../devices/macos-permission-rows.js";

/**
 * What the desktop on the Mac itself can do that no other client can: show the
 * macOS permission panel, and ask the person at the keyboard about a setup
 * request in its own window, which signs and records the answer. Presence is
 * presentation; every callback is still authorized server-side.
 */
export interface ComputerUseLocalActions {
  readonly openPermissions: () => Promise<DesktopOpenComputerUsePermissionsPanelResult>;
  /**
   * Asks this computer's own driver for one remedy's prompt (`permissions.request`): on a
   * Wayland desktop, the portal's screen sharing or remote control consent. By default the
   * desktop app's bridge, which only the computer itself offers; a Mac never shows it.
   */
  readonly requestPermission?: (pane: ComputerUsePermissionPane) => Promise<unknown>;
}

/** The desktop app's own `permissions.request`, for a page shown on the computer itself. */
function bridgePermissionRequest(pane: ComputerUsePermissionPane): Promise<unknown> {
  const bridge = desktopBridge();
  if (!bridge) return Promise.reject(new Error("Open Opensteer on this computer to allow it."));
  return bridge.computerUsePermissionsRequest({ pane });
}

/** A failed action and the key of what it was acting on, so the error sits there. */
type Failure = { readonly key: string; readonly message: string };

/** How many installed apps one page of the picker asks the Mac for. */
const pickerPageSize = 50;
/** Long enough that typing a name is one question to the Mac, not one per key. */
const pickerSearchDelayMs = 200;

/**
 * The Computer use block of "Apps agents can use": one Mac, the apps agents
 * may see or operate on it, and what is happening there right now.
 *
 * It is one card row group rather than one row per app because the thing a
 * person turns on is computer use on this Mac; apps are what they approve
 * inside it. The header is the block's whole state at a glance, and each
 * state has exactly one next action.
 */
export function ComputerUseBlock({
  hostClient,
  local,
  machine,
  onChanged,
  owned,
  view,
}: {
  readonly hostClient: HostClient;
  readonly local: ComputerUseLocalActions | null;
  readonly machine: MachineSummary;
  readonly onChanged: () => Promise<void>;
  readonly owned: boolean;
  readonly view: ComputerUseView;
}) {
  const approval = useComputerAppApproval(hostClient);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const acting = useRef(false);

  async function run(key: string, operation: () => Promise<void>) {
    if (acting.current) return;
    acting.current = true;
    setBusy(key);
    setFailure(null);
    try {
      await act(hostClient, { label: "change this", done: "changed" }, operation);
      // A failed reload after a successful mutation does not undo the change.
      await onChanged().catch(() => undefined);
    } catch (reason) {
      setFailure({ key, message: failureWords(reason) ?? "" });
    } finally {
      acting.current = false;
      setBusy(null);
    }
  }

  /**
   * One app, one access: the Host issues the request and this Mac asks about it. True when the
   * person allowed it; false when they declined or closed the review without answering.
   */
  async function askOnThisMac(input: {
    readonly access: IntegrationAccess;
    readonly app: DesktopAppIdentity;
  }): Promise<boolean> {
    // A Mac app goes in `app`, exactly as before; a Windows or Linux app in `desktopApp`.
    const mac = macAppIdentityOf(input.app);
    const result = await hostClient.dispatch({
      idempotencyKey: mutationIdempotencyKey(computerUseAppRequestKey(input.app)),
      input: {
        access: input.access,
        app: mac,
        ...(mac ? {} : { desktopApp: input.app as PortableDesktopAppIdentity }),
        definitionId: view.definition.id,
        kind: "app",
        runnerId: machine.id,
      },
      type: "integration.computer.setup.request",
    });
    if (result.type !== "integration.computer.setup.request") {
      throw new Error("The approval was not requested.");
    }
    return approval.ask(result.request.id);
  }

  async function chooseAppApproval(next: ComputerUseAppApproval) {
    if (next === view.appApproval) return;
    await run(`policy:${next}`, async () => {
      if (next === "ask") {
        await askForEachComputerUseApp(hostClient, machine.id);
        return;
      }
      const result = await hostClient.dispatch({
        idempotencyKey: mutationIdempotencyKey(`computer-use:policy:${machine.id}`),
        input: { appApproval: "automatic", kind: "policy", runnerId: machine.id },
        type: "integration.computer.setup.request",
      });
      if (result.type !== "integration.computer.setup.request") {
        throw new Error("App approvals did not change.");
      }
      await approval.ask(result.request.id);
      // The policy is part of the Mac's summary, which the snapshot carries.
      await hostClient.refresh();
    });
  }

  /**
   * Remove under Ask for each app, Block under automatic. Either is one click:
   * the approval is durable, so taking it back is the easy direction, and a
   * task can ask again or the app can be unblocked on the Mac.
   */
  async function removeOrBlock(row: ComputerUseAppRow) {
    await run(appKey(row.connectionId), () =>
      takeBackComputerUseApp(hostClient, {
        appApproval: view.appApproval,
        connectionId: row.connectionId,
      }),
    );
  }

  async function unblock(row: ComputerUseAppRow) {
    // Only automatic approval blocks an app, and only a Mac has it.
    const app = macAppIdentityOf(row.identity);
    if (!app) return;
    await run(appKey(row.connectionId), async () => {
      await askOnThisMac({ access: row.access, app });
    });
  }

  async function cancelPending(pending: ComputerUsePendingApp) {
    await run(`cancel:${pending.request.id}`, () =>
      cancelComputerUseSetup(hostClient, pending.request.id),
    );
  }

  const state = view.state;
  const ready = state.kind === "ready" || state.kind === "permission-required";
  const automatic = view.appApproval === "automatic";
  // Only the desktop app running on this Mac can act for it; a browser open on
  // the same Mac is "elsewhere", like any other device.
  // A Windows or Linux computer is never called a Mac, and acting there takes its pointer.
  const desktop = view.desktop !== undefined;
  const viewer: ComputerUseViewer = { here: local !== null, machineName: machine.name, desktop };
  const firstRun = computerUseFirstRun(view);
  const hasList = view.apps.length > 0 || view.pending.length > 0;
  // Each failure sits on the row it acted on; only the App approvals choice,
  // which belongs to the whole block, reports under it.
  const failureFor = (key: string) => (failure?.key === key ? failure.message : null);
  const blockFailure = failure?.key.startsWith("policy:") ? failure.message : null;

  return (
    <div className="computer-use" id="computer-use">
      <div className="computer-apps__head computer-use__head">
        <span aria-hidden className="intg-icon computer-use__mark">
          <Icon name="laptop" />
        </span>
        <span className="card__row-body">
          <span className="card__row-title">Computer use</span>
          <span className="computer-apps__status computer-apps__status--line">
            <ToneDot tone={computerUseTone(view)} />
            <span>{computerUseStatusLine(view, viewer)}</span>
          </span>
        </span>
        {/* The picker lists this computer's installed apps: a Mac's from its helper, a
            Windows or Linux computer's from its driver. */}
        {owned && ready ? (
          <span className="computer-apps__control">
            <button
              className="btn btn--small"
              disabled={busy !== null}
              onClick={() => setAdding(true)}
              type="button"
            >
              <Icon name="plus" />
              Add app
            </button>
          </span>
        ) : null}
      </div>

      {approval.dialog}
      <div className="computer-use__body">
        {state.kind === "permission-required" || firstRun ? (
          <p className="computer-use__lead">{computerUseIntroduction(viewer)}</p>
        ) : null}

        {/* The status line already says why, in the Host's words; elsewhere
            the next step is on that Mac. */}
        {state.kind === "unavailable" && !viewer.here ? (
          <p className="computer-use__note">{computerUseInstallOn(machine.name)}</p>
        ) : null}

        {state.kind === "permission-required" && state.missing.length > 0 ? (
          <PermissionSteps local={local} machineName={machine.name} missing={state.missing} />
        ) : null}

        {/* A Windows or Linux computer names what it needs as its driver's remedies, and what
            agents get there as its capabilities: never an empty list of macOS grants. */}
        {view.desktop && state.kind !== "offline" ? (
          <DesktopSetup
            desktop={view.desktop}
            onRequested={onChanged}
            ready={ready}
            request={local ? (local.requestPermission ?? bridgePermissionRequest) : null}
          />
        ) : null}

        {view.sessions.map((session) => (
          <ComputerUseSessionRow
            hostClient={hostClient}
            key={session.sessionId}
            machineName={machine.name}
            owned={owned}
            session={session}
          />
        ))}

        {owned && ready ? (
          <fieldset
            className={`computer-use__access${firstRun ? " computer-use__access--question" : ""}`}
            disabled={busy !== null}
          >
            <legend>{firstRun ? computerUseSetupQuestion : computerUseAppApprovalsTitle}</legend>
            {/* Automatic approval is a Mac's: on Windows and Linux one approval would
                widen to the whole desktop through the person's own pointer. */}
            {(desktop ? (["ask"] as const) : (["ask", "automatic"] as const)).map((choice) => {
              // Automatic is confirmed in a window on the Mac it covers, so
              // elsewhere it can only be turned off, never on.

              return (
                <label
                  className={`computer-use__option${view.appApproval === choice ? " computer-use__option--on" : ""}`}
                  key={choice}
                >
                  <input
                    checked={view.appApproval === choice}
                    name={`computer-use-approval-${machine.id}`}
                    onChange={() => void chooseAppApproval(choice)}
                    type="radio"
                    value={choice}
                  />
                  <span className="computer-use__option-text">
                    <span className="computer-use__option-title">
                      {computerUseAppApprovalLabel[choice]}
                    </span>
                    <span className="computer-use__option-why">
                      {computerUseAppApprovalDetail(choice, machine.name)}
                    </span>
                  </span>
                </label>
              );
            })}
            {busy === "policy:automatic" ? (
              <p className="computer-use__fine" role="status">
                {computerUseConfirmApproval}
              </p>
            ) : automatic ? (
              <p className="computer-use__fine">{computerUseAutomaticFootnote(view)}</p>
            ) : null}
          </fieldset>
        ) : null}

        {hasList ? (
          <ul className="computer-use__apps">
            {view.apps.map((row) => {
              const acting = busy === appKey(row.connectionId);
              const rowError = failureFor(appKey(row.connectionId));
              const takeBack = computerUseTakeBack({
                appApproval: view.appApproval,
                appName: row.identity.displayName,
                machineName: machine.name,
              });
              return (
                <li
                  aria-busy={acting || undefined}
                  className={`computer-use__app${row.blocked ? " computer-use__app--blocked" : ""}`}
                  key={row.connectionId}
                >
                  <AppMark identity={row.identity} />
                  <span className="card__row-body">
                    <span className="card__row-title">{row.identity.displayName}</span>
                    <span className="computer-use__app-meta">
                      {row.blocked ? (
                        <span className="chip chip--bad">Blocked</span>
                      ) : (
                        computerUseAccessLabel[row.access]
                      )}
                      {row.inUse && !row.blocked ? (
                        <span className="computer-use__in-use">In use</span>
                      ) : null}
                    </span>
                    {rowError ? (
                      <span className="form-actions__error" role="alert">
                        {rowError}
                      </span>
                    ) : null}
                  </span>
                  {owned ? (
                    row.blocked ? (
                      <button
                        className="btn btn--ghost btn--small"
                        disabled={busy !== null}
                        onClick={() => void unblock(row)}
                        type="button"
                      >
                        Unblock
                      </button>
                    ) : (
                      <button
                        aria-label={`${takeBack.label} ${row.identity.displayName}`}
                        className="btn btn--ghost btn--small"
                        disabled={busy !== null}
                        onClick={() => void removeOrBlock(row)}
                        title={takeBack.consequence}
                        type="button"
                      >
                        {acting ? takeBack.busyLabel : takeBack.label}
                      </button>
                    )
                  ) : null}
                </li>
              );
            })}
            {view.pending.map((pending) => {
              // A task's request is the agent asking, so the owner declines it,
              // as on the thread's card; one the owner started is cancelled.
              const { threadId, threadTitle } = pending.request;
              const key = `cancel:${pending.request.id}`;
              const error = failureFor(key);
              const action = computerUsePendingAction(pending);
              return (
                <li
                  className="computer-use__app computer-use__app--pending"
                  key={pending.request.id}
                >
                  <AppMark identity={pending.identity} />
                  {owned ? (
                    <button
                      className="btn btn--small"
                      disabled={busy !== null}
                      onClick={() =>
                        void run(`allow:${pending.request.id}`, async () => {
                          await approval.ask(pending.request.id);
                        })
                      }
                      type="button"
                    >
                      Review
                    </button>
                  ) : null}
                  <span className="card__row-body">
                    <span className="card__row-title">{pending.identity.displayName}</span>
                    <span className="computer-use__app-meta">
                      {computerUseAccessLabel[pending.access]} ·{" "}
                      {computerUseApproveOn(computerUseWhere(viewer))}
                    </span>
                    {threadId ? (
                      <span className="computer-use__app-meta">
                        <span>
                          Asked in{" "}
                          <Link to={`/tasks/${threadId}`}>{threadTitle ?? "Untitled thread"}</Link>
                        </span>
                      </span>
                    ) : null}
                    {error ? (
                      <span className="form-actions__error" role="alert">
                        {error}
                      </span>
                    ) : null}
                  </span>
                  {owned ? (
                    <button
                      aria-label={`${action.label} ${pending.identity.displayName}`}
                      className="btn btn--ghost btn--small"
                      disabled={busy !== null}
                      onClick={() => void cancelPending(pending)}
                      type="button"
                    >
                      {busy === key ? action.busyLabel : action.label}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}

        {blockFailure ? (
          <p className="notice notice--error" role="alert">
            {blockFailure}
          </p>
        ) : null}
      </div>

      {adding ? (
        <AddAppDialog
          desktop={desktop}
          existing={view.apps}
          // One dialog at a time: the review takes the picker's place, which keeps its search
          // and list for when the review closes without an approval.
          hidden={approval.dialog !== null}
          hostClient={hostClient}
          machine={machine}
          onApprove={(input) => askOnThisMac(input)}
          onClose={() => setAdding(false)}
          onDone={async () => {
            setAdding(false);
            await onChanged();
          }}
        />
      ) : null}
    </div>
  );
}

function appKey(connectionId: string): string {
  return `app:${connectionId}`;
}

/** The block's tone as a dot; the agent at work is its own ember, as everywhere. */
function ToneDot({ tone }: { readonly tone: ComputerUseTone }) {
  switch (tone) {
    case "live":
      return <span ref={observeVisibleAnimation} aria-hidden className="agent-dot" />;
    case "ready":
      return <span aria-hidden className="status-dot status-dot--ok" />;
    case "attention":
      return <span aria-hidden className="status-dot status-dot--warn" />;
    case "idle":
      return <span aria-hidden className="status-dot status-dot--idle" />;
  }
}

/**
 * The two macOS grants as steps, each with its state and — on the Mac itself —
 * one button that opens the desktop's permission panel over System Settings.
 * Elsewhere the copy names the Mac, because nothing here can grant it remotely.
 */
function PermissionSteps({
  local,
  machineName,
  missing,
}: {
  readonly local: ComputerUseLocalActions | null;
  readonly machineName: string;
  readonly missing: readonly ComputerUseGrant[];
}) {
  const [setupFailure, setSetupFailure] = useState<string | null>(null);
  const setupAttempt = useRef(0);
  function setUp(actions: ComputerUseLocalActions) {
    const attempt = ++setupAttempt.current;
    setSetupFailure(null);
    void act(
      null,
      { label: "open System Settings", done: "opened", happened: "System Settings opened" },
      () => actions.openPermissions(),
    ).then(
      (result) => {
        if (attempt === setupAttempt.current) {
          setSetupFailure(result.opened ? null : unsignedBuildSentence);
        }
      },
      (reason: unknown) => {
        if (attempt === setupAttempt.current) setSetupFailure(failureWords(reason));
      },
    );
  }
  return (
    <div className="computer-use__setup">
      <ol className="computer-use__grants">
        {computerUseGrantOrder.map((grant) => {
          const done = !missing.includes(grant);
          return (
            <li
              className={`computer-use__grant${done ? " computer-use__grant--done" : ""}`}
              key={grant}
            >
              <span aria-hidden className="computer-use__grant-mark">
                {done ? <Icon name="check" /> : null}
              </span>
              <span className="computer-use__grant-text">
                <span>{computerUseGrantLabel[grant]}</span>
                <span className="computer-use__grant-why">{computerUseGrantPurpose[grant]}</span>
              </span>
            </li>
          );
        })}
      </ol>
      {local ? (
        <div className="computer-use__setup-actions">
          <button
            className="btn btn--primary btn--small"
            onClick={() => setUp(local)}
            type="button"
          >
            Set up on this Mac
          </button>
          <span className="computer-use__setup-hint">
            Switch on <strong>{computerUseHelperName}</strong> in both lists. Your other apps and
            Opensteer itself get no new access.
          </span>
          {setupFailure ? (
            <p className="notice notice--error" role="alert">
              {setupFailure}
            </p>
          ) : null}
        </div>
      ) : (
        <p className="computer-use__setup-hint">
          <strong>{computerUseSetUpFrom(machineName)}.</strong>{" "}
          {computerUseSetUpFromSteps(machineName)}
        </p>
      )}
    </div>
  );
}

/**
 * A Windows or Linux computer's remedies as steps, then what agents get there. Each step is
 * done on that computer, in its own settings or prompt: nothing here grants it remotely. On the
 * computer itself, a step whose prompt the desktop can raise — a Wayland portal's consent — has
 * a button that raises it.
 */
function DesktopSetup({
  desktop,
  onRequested,
  ready,
  request,
}: {
  readonly desktop: ComputerUseDesktop;
  readonly onRequested: () => Promise<void>;
  readonly ready: boolean;
  /** This computer's own `permissions.request`; null anywhere else. */
  readonly request: ((pane: ComputerUsePermissionPane) => Promise<unknown>) | null;
}) {
  const [requesting, setRequesting] = useState<PermissionRemedyCode | null>(null);
  const [requestFailure, setRequestFailure] = useState<{
    readonly code: PermissionRemedyCode;
    readonly message: string;
  } | null>(null);
  const remedies = computerUseDesktopRemedies(desktop);
  const abilities = ready ? computerUseDesktopAbilities(desktop) : null;
  if (remedies.length === 0 && !abilities) return null;
  function ask(code: PermissionRemedyCode, pane: ComputerUsePermissionPane) {
    if (!request || requesting) return;
    setRequesting(code);
    setRequestFailure(null);
    void act(
      null,
      {
        label: "open the desktop's prompt",
        done: "opened",
        happened: "the desktop's prompt opened",
      },
      () => request(pane),
    )
      .then(
        // What the person answered arrives with the computer's next report; read it now too.
        () => onRequested().catch(() => undefined),
        (reason: unknown) =>
          setRequestFailure({ code, message: failureWords(reason) ?? "The prompt did not open." }),
      )
      .finally(() => setRequesting(null));
  }
  return (
    <div className="computer-use__setup computer-use__desktop">
      {remedies.length > 0 ? (
        <ol className="computer-use__grants computer-use__remedies">
          {remedies.map((remedy) => (
            <li className="computer-use__grant" key={remedy.code}>
              <span aria-hidden className="computer-use__grant-mark" />
              <span className="computer-use__grant-text">
                <span>{remedy.title}</span>
                <span className="computer-use__grant-why">{remedy.steps}</span>
                {remedy.request && request ? (
                  <span className="computer-use__setup-actions">
                    <button
                      className="btn btn--primary btn--small"
                      disabled={requesting !== null}
                      onClick={() => ask(remedy.code, remedy.request!.pane)}
                      type="button"
                    >
                      {requesting === remedy.code ? remedy.request.busyLabel : remedy.request.label}
                    </button>
                  </span>
                ) : null}
                {requestFailure?.code === remedy.code ? (
                  <span className="notice notice--error" role="alert">
                    {requestFailure.message}
                  </span>
                ) : null}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      {abilities ? (
        <ul
          aria-label="What agents get here"
          className="computer-use__grants computer-use__abilities"
        >
          {abilities.map((ability) => (
            <li
              className={`computer-use__grant${ability.available ? " computer-use__grant--done" : ""}`}
              key={ability.key}
            >
              <span aria-hidden className="computer-use__grant-mark">
                {ability.available ? <Icon name="check" /> : null}
              </span>
              <span className="computer-use__grant-text">
                <span>{ability.label}</span>
                <span className="computer-use__grant-why">{ability.detail}</span>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * Pick an installed app and what agents may do with it, in one choice.
 *
 * The Mac does the searching: it is the only thing that knows what is
 * installed, and a listing is paged there rather than shipped whole. Each
 * choice opens this Mac's own approval window directly, which is the one
 * confirmation; the page waits for its answer. An app that is already
 * approved or blocked is listed as such rather than offered twice.
 */
function AddAppDialog({
  desktop,
  existing,
  hidden,
  hostClient,
  machine,
  onApprove,
  onClose,
  onDone,
}: {
  /** A Windows or Linux computer, whose apps its v12 driver lists. */
  readonly desktop: boolean;
  readonly existing: readonly ComputerUseAppRow[];
  /** A review it opened is on screen in its place. */
  readonly hidden: boolean;
  readonly hostClient: HostClient;
  readonly machine: MachineSummary;
  /** True when the person allowed the app. */
  readonly onApprove: (input: {
    readonly access: IntegrationAccess;
    readonly app: DesktopAppIdentity;
  }) => Promise<boolean>;
  readonly onClose: () => void;
  readonly onDone: () => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [heldListing, setListing] = useState<{
    readonly apps: readonly InstalledDesktopApp[];
    readonly query: string;
    readonly scopeKey: string | null;
    readonly total: number;
  } | null>(null);
  const scopeKey = clientScopeKey(useClientConnection(hostClient.connection).scope);
  const [request, load] = useState({ search: "", offset: 0, scopeKey });

  const [asking, setAsking] = useState<{
    readonly access: IntegrationAccess;
    readonly key: string;
  } | null>(null);
  const [askError, setAskError] = useState<Failure | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const { search } = request;
  const offset = request.scopeKey === scopeKey ? request.offset : 0;
  const resource = useMemo(
    () =>
      createClientRead(hostClient, {
        key: JSON.stringify(["computer-apps", machine.id, search, offset]),
        label: "this computer's apps",
        scopeKey,
        read: async (signal) =>
          unwrapRpcResult(
            await hostClient.rpc["integration.computer.apps.installed"](
              {
                icons: true,
                limit: pickerPageSize,
                offset,
                query: search,
                runnerId: machine.id,
              },
              { signal },
            ),
          ),
      }),
    [hostClient, machine.id, scopeKey, search, offset],
  );
  useDisposedWithView(resource);
  const read = useClientRead(resource);
  const result = read.data;
  const denied = read.issue?.code === "access-lost";
  const listing = !denied && heldListing?.scopeKey === scopeKey ? heldListing : null;
  const loading =
    read.status === "waiting" ||
    read.status === "loading" ||
    (read.status === "ready" && read.refreshing);
  const loadError = read.issue
    ? presentClientIssue(read.issue).title
    : result?.unavailableReason
      ? result.unavailableReason === "offline"
        ? `${machine.name} is offline.`
        : `${machine.name} isn’t ready to list apps yet.`
      : null;

  useEffect(() => {
    if (denied) {
      setListing(null);
      return;
    }
    if (!result || query.trim() !== search) return;
    if (result.unavailableReason) {
      setListing(null);
      return;
    }
    // A Mac's apps come in `apps`; a Windows or Linux computer's in `desktopApps`.
    const page: readonly InstalledDesktopApp[] = [...result.apps, ...(result.desktopApps ?? [])];
    setListing((previous) => ({
      apps:
        offset > 0 && previous?.query === search && previous.scopeKey === scopeKey
          ? [...previous.apps.slice(0, offset), ...page]
          : page,
      query: search,
      scopeKey,
      total: result.total,
    }));
  }, [denied, offset, query, result, scopeKey, search]);

  useEffect(() => {
    const search = query.trim();
    if (search === request.search) return;
    const timer = globalThis.setTimeout(
      () => load({ search, offset: 0, scopeKey }),
      search ? pickerSearchDelayMs : 0,
    );
    return () => globalThis.clearTimeout(timer);
  }, [query, request.search, scopeKey]);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  const known = useMemo(
    () => new Map(existing.map((row) => [computerAppIdentityKey(row.identity), row])),
    [existing],
  );

  async function choose(app: InstalledDesktopApp, access: IntegrationAccess) {
    if (asking) return;
    const key = pickerKey(app.identity);
    setAsking({ access, key });
    setAskError(null);
    try {
      const allowed = await act(
        hostClient,
        { label: "add this app", done: "added", happened: "this app was added" },
        () => onApprove({ access, app: app.identity }),
      );
      // Declined, or the review closed unanswered: the person is back where they chose.
      if (!allowed) {
        setAsking(null);
        return;
      }
      await onDone();
    } catch (reason) {
      setAskError({ key, message: failureWords(reason) ?? "" });
      setAsking(null);
    }
  }

  const apps = listing?.apps ?? [];
  // A bundle id means nothing to most people; it is shown only to tell apart
  // two apps that go by the same name.
  const sharedNames = useMemo(() => {
    const seen = new Set<string>();
    const shared = new Set<string>();
    for (const app of apps) {
      const name = app.identity.displayName.toLowerCase();
      if (seen.has(name)) shared.add(name);
      seen.add(name);
    }
    return shared;
  }, [apps]);

  // A Mac is called one; a Windows or Linux computer is a computer.
  const where = desktop ? "this computer" : "this Mac";
  if (hidden) return null;
  return (
    <Dialog
      labelledBy="computer-use-add-title"
      onClose={onClose}
      title={<span id="computer-use-add-title">Add an app on {machine.name}</span>}
    >
      <div className="computer-use__picker">
        <p className="computer-use__fine">
          Pick what agents may do, then review and allow access here.
        </p>
        <label className="computer-use__search">
          <Icon name="search" />
          <input
            aria-label="Search installed apps"
            autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
            placeholder={`Search apps on ${where}`}
            ref={searchRef}
            type="search"
            value={query}
          />
        </label>
        {listing === null ? (
          loadError ? (
            <p className="notice notice--error" role="alert">
              {loadError}{" "}
              <button
                className="btn btn--small"
                disabled={loading}
                onClick={() => void resource.refresh()}
                type="button"
              >
                Try again
              </button>
            </p>
          ) : (
            <p className="computer-use__fine">Asking {machine.name} for its apps…</p>
          )
        ) : apps.length === 0 ? (
          <p className="computer-use__fine">
            {listing.query ? `No app matches “${listing.query}”.` : `No apps found on ${where}.`}
          </p>
        ) : (
          <ul aria-label="Installed apps" className="computer-use__list">
            {apps.map((app) => {
              const { displayName } = app.identity;
              const key = pickerKey(app.identity);
              const row = known.get(computerAppIdentityKey(app.identity));
              const error = askError?.key === key ? askError.message : null;
              return (
                <li
                  aria-busy={asking?.key === key || undefined}
                  className="computer-use__app"
                  key={key}
                >
                  <AppMark iconPng={app.iconPng} identity={app.identity} />
                  <span className="card__row-body">
                    <span className="card__row-title">{displayName}</span>
                    {row || sharedNames.has(displayName.toLowerCase()) ? (
                      <span className="computer-use__app-meta">
                        {row
                          ? row.blocked
                            ? "Blocked"
                            : `Approved · ${computerUseAccessLabel[row.access]}`
                          : pickerDetail(app.identity)}
                      </span>
                    ) : null}
                    {error ? (
                      <span className="form-actions__error" role="alert">
                        {error}
                      </span>
                    ) : null}
                  </span>
                  {row ? null : (
                    <span
                      aria-label={`Add ${displayName}`}
                      className="computer-use__choices"
                      role="group"
                    >
                      {(["read", "read-write"] as const).map((access) => (
                        <button
                          className="btn btn--small"
                          disabled={asking !== null}
                          key={access}
                          onClick={() => void choose(app, access)}
                          type="button"
                        >
                          {asking?.key === key && asking.access === access
                            ? "Confirming…"
                            : computerUseAccessLabel[access]}
                        </button>
                      ))}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {listing && loadError ? (
          <p className="form-actions__error" role="alert">
            {loadError}
          </p>
        ) : null}
        {listing && apps.length < listing.total ? (
          <button
            className="btn btn--ghost btn--small computer-use__more"
            disabled={loading}
            onClick={() => {
              if (search === listing.query && offset === apps.length) void resource.refresh();
              else load({ search: listing.query, offset: apps.length, scopeKey });
            }}
            type="button"
          >
            {loading ? "Loading…" : "Show more"}
          </button>
        ) : null}
      </div>
    </Dialog>
  );
}

/**
 * One task using this Mac, and its Stop. The Stop is the same one the task's
 * own line and live view show, so pressing it here is seen there too.
 */
export function ComputerUseSessionRow({
  hostClient,
  machineName,
  owned,
  session,
}: {
  hostClient: HostClient;
  machineName: string;
  owned: boolean;
  session: ComputerUseSessionSummary;
}) {
  const stop = useComputerUseStop(hostClient, session.sessionId);
  const stopping = stop?.phase === "stopping" || stop?.phase === "stopped";
  return (
    <div className="computer-use__session" role="status">
      <span ref={observeVisibleAnimation} aria-hidden className="agent-dot" />
      <span className="computer-use__session-text">
        <strong>{computerUseSessionTitle(session)}</strong>
        <span aria-hidden> · </span>
        <SessionOwnerLink hostClient={hostClient} session={session} />
        {stop?.phase === "failed" ? (
          <span className="form-actions__error" role="alert">
            {stop.message}
          </span>
        ) : null}
      </span>
      {owned ? (
        <button
          aria-label={`Stop ${computerUseSessionTitle(session)} on ${machineName}`}
          className="btn btn--small btn--danger"
          disabled={stopping}
          onClick={() =>
            computerUseStops(hostClient).stop({
              machineName,
              runId: session.runId,
              sessionId: session.sessionId,
            })
          }
          type="button"
        >
          <Icon name="stop" />
          {stopping ? "Stopping…" : "Stop"}
        </button>
      ) : null}
    </div>
  );
}

/** Whose session it is, as a link: a task's conversation, or a connected agent's view. */
function SessionOwnerLink({
  hostClient,
  session,
}: {
  readonly hostClient: HostClient;
  readonly session: ComputerUseSessionSummary;
}) {
  const { owner } = session;
  const { connections } = useConnectedAgents(owner.kind === "agent" ? hostClient : null);
  if (owner.kind === "agent")
    return (
      <Link to={agentViewPath(owner.connectionId)}>
        {namedAgent(connections?.find(({ id }) => id === owner.connectionId) ?? null).name}
      </Link>
    );
  return <Link to={taskPath(owner.threadId)}>{session.threadTitle ?? "Untitled thread"}</Link>;
}
