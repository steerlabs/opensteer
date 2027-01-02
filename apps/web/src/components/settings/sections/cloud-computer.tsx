import { observePageVisibility, pageVisible } from "../../../page-visibility.js";
import { usePageVisible } from "../../../ui-utils.js";
import { hostedPlaces } from "@opensteer/client/host";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import {
  accountOpensteerElsewhere,
  cloudComputerDeployments,
  cloudComputerReasonNext,
  cloudComputerReasonSentence,
  cloudComputerEntryDetail,
  cloudComputerDeleteInput,
  cloudComputerWebsite,
  cloudComputerSuspendDetail,
  cloudWords,
  sharedFolderWarning,
  shouldOfferDeviceApps,
  type CloudComputerDetail,
  type CloudComputerStepView,
  type CloudComputerTone,
} from "@opensteer/client/computers";
import {
  listedCloudHome,
  useCloudHome,
  type CloudHomeDestination,
} from "../../../desktop/cloud-home-selection.js";
import {
  useCloudComputer,
  useCloudComputerDirectory,
  useCloudComputerSettings,
  useProblemReport,
} from "@opensteer/client/react";
import { LinuxWorkspaceSettings } from "./linux-workspace.js";
import type {
  DesktopCloudComputerActInput,
  OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { useShell } from "../../app-shell.js";
import { cloudComputerAccountFor, useCloudComputerAccount } from "../../cloud-computer-account.js";
import { CopyBlock } from "../../copy-block.js";
import { Dialog } from "../../dialog.js";
import { Icon } from "../../icon.js";
import {
  SectionHeader,
  SettingsDisclosure,
  SettingsError,
  SettingsGroup,
  SettingsRow,
} from "../primitives.js";
import { useHomeKind } from "../../devices/home-facts.js";
import { devicesRoute } from "../../devices/device-routes.js";
import { Notice, InlineFailure } from "../../notice.js";

export const cloudComputerPath = "/settings/account/cloud-computer";

/** Opens a page of the Opensteer website; resolves once the browser took it. */
function useOpenWebsite() {
  const { desktopBridge } = useShell();
  return async (url: string): Promise<void> => {
    if (desktopBridge) await desktopBridge.openExternalUrl({ url });
    else window.open(url, "_blank", "noopener,noreferrer");
  };
}

/**
 * The row that leads to the Cloud Computer: in Account settings, and on a Mac Home's
 * page. A server or Cloud Computer Home never shows it as an offer.
 */
export function CloudComputerEntryRow() {
  const kind = useHomeKind().kind;
  return (
    <SettingsRow
      id="settings-account-cloud"
      title={cloudWords("cloud.entry.title")}
      detail={cloudComputerEntryDetail(kind)}
      action={
        <Link className="btn btn--small" to={cloudComputerPath}>
          Open
        </Link>
      }
    />
  );
}

/** Opensteer Cloud Computer: what it is and its price, then setting up, then its status. */
export function CloudComputerPage() {
  const shell = useShell();
  const account = useCloudComputerAccount();
  const cloud = useCloudComputerSettings(account, pageVisible, {
    showSsh: true,
  });
  const portalOrigin = shell.snapshot.identityConfig?.portalOrigin ?? null;
  const offerApps = shouldOfferDeviceApps(shell.snapshot);
  const openWebsite = useOpenWebsite();
  const refresh = cloud.refresh;
  const [workspaceAction, setWorkspaceAction] = useState(false);
  // The status read is the truth: coming back from checkout, by any route, reads it again.
  useEffect(() => {
    if (!refresh) return;
    const again = () => {
      if (pageVisible()) void refresh();
    };
    window.addEventListener("focus", again);
    const stop = observePageVisibility(again);
    return () => {
      window.removeEventListener("focus", again);
      stop();
    };
  }, [refresh]);
  const back = (
    <Link className="settings-link connected-agent__back" to="/settings/account">
      <Icon name="chevron-left" />
      Account
    </Link>
  );
  if (!account)
    return (
      <>
        {back}
        <SectionHeader
          title={cloudWords("cloud.title")}
          lead={cloudWords(offerApps === false ? "cloud.web.guest" : "cloud.lead")}
        />
        <WhatItIs offerApps={offerApps} />
        <SettingsGroup heading={null} headingId="cloud-computer-website">
          <SettingsRow
            title={cloudWords("cloud.account.website")}
            action={
              portalOrigin ? (
                <button
                  className="btn btn--small"
                  onClick={() =>
                    void openWebsite(cloudComputerWebsite(portalOrigin, "home")).catch(
                      () => undefined,
                    )
                  }
                  type="button"
                >
                  {cloudWords("cloud.account.openWebsite")}
                </button>
              ) : undefined
            }
          />
        </SettingsGroup>
      </>
    );
  const { screen } = cloud;
  const personalLinux =
    screen.kind === "offer"
      ? Boolean(screen.plan?.personalLinux)
      : "computer" in screen && Boolean(screen.computer.personalLinux);
  // A switch can keep the deployment id while the old Mac still serves this window.
  const here =
    screen.kind === "computer" &&
    !!screen.computer.address &&
    shell.snapshot.identityConfig?.homeKind === "cloud-computer" &&
    screen.computer.deploymentId !== null &&
    screen.computer.deploymentId === shell.snapshot.deploymentId &&
    !!listedCloudHome(shell.deploymentAccess, screen.computer.deploymentId);
  // One Account has one Opensteer: one listed elsewhere means checkout would be refused.
  const elsewhere = accountOpensteerElsewhere(
    shell.deploymentAccess?.deployments ?? [],
    cloud.views,
  );
  // Checkout counts as opened only once the browser took the address.
  const checkout = () => {
    if (!portalOrigin) return;
    void cloud
      .openCheckout?.(() => openWebsite(cloudComputerWebsite(portalOrigin, "checkout")))
      .catch(() => undefined);
  };
  return (
    <>
      {back}
      {!here && (
        <SectionHeader
          title={cloudWords("cloud.title")}
          lead={cloudWords(personalLinux ? "cloud.personal.lead" : "cloud.lead")}
        />
      )}
      {"computer" in screen && screen.computer.renewalNotice ? (
        <Notice live tone="caution">
          <span>
            {screen.computer.renewalNotice}{" "}
            {portalOrigin ? (
              <button
                type="button"
                className="settings-link"
                onClick={() =>
                  void openWebsite(cloudComputerWebsite(portalOrigin, "account")).catch(
                    () => undefined,
                  )
                }
              >
                Account
              </button>
            ) : null}
          </span>
        </Notice>
      ) : null}
      {screen.kind === "loading" ? <p role="status">{cloudWords("cloud.loading")}</p> : null}
      {screen.kind === "failed" ? (
        <AccountFailure
          kind={screen.failure.kind}
          message={screen.failure.message}
          onRetry={() => void refresh?.()}
        />
      ) : null}
      {screen.kind === "offer" ? (
        <>
          {screen.deleted ? (
            <Notice live>
              {cloudWords(screen.deletedGiven ? "cloud.deleted.given" : "cloud.deleted")}
            </Notice>
          ) : null}
          {screen.waiting ? (
            <Notice live>
              <div>
                <strong className="connected-agent__status-label">
                  {cloudWords("cloud.checkoutWaiting.title")}
                </strong>
                {cloudWords("cloud.checkoutWaiting.detail")}
              </div>
            </Notice>
          ) : null}
          <WhatItIs
            browser={screen.plan?.browser}
            personalLinux={personalLinux}
            offerApps={offerApps}
          />
          <SettingsGroup heading={null} headingId="cloud-computer-price">
            <SettingsRow
              className="cloud-computer__price"
              title={screen.plan?.line ?? cloudWords("cloud.notForSale")}
              detail={
                screen.plan ? cloudWords("cloud.priceDetail") : cloudWords("cloud.notForSaleDetail")
              }
            />
          </SettingsGroup>
          <SettingsGroup
            heading={cloudWords("cloud.changes.title")}
            headingId="cloud-computer-changes"
          >
            <SettingsRow
              title={cloudWords(
                // Without a browser there are no sites to sign in to on it.
                personalLinux || !screen.plan?.browser
                  ? "cloud.personal.changes"
                  : "cloud.changes.detail",
              )}
            />
          </SettingsGroup>
          {elsewhere ? (
            <Notice live>
              {cloudComputerReasonSentence("account-opensteer-exists")}{" "}
              {/* Devices only leads back here from another computer: it is sold and moved there. */}
              {shell.deploymentAccess?.mainComputer?.elsewhere?.kind === "computer"
                ? "To get a Cloud Computer, open Opensteer on that computer and go to Account in Settings."
                : cloudComputerReasonNext("account-opensteer-exists")}
            </Notice>
          ) : null}
          <div className="form-actions">
            <Link className="btn" to="/settings/account" onClick={cloud.stopFollowingCheckout}>
              {cloudWords("cloud.notNow")}
            </Link>
            {screen.plan && !elsewhere ? (
              <button
                className="btn btn--primary"
                disabled={!portalOrigin}
                onClick={checkout}
                type="button"
              >
                {screen.waiting ? cloudWords("cloud.checkoutAgain") : cloudWords("cloud.checkout")}
              </button>
            ) : null}
          </div>
        </>
      ) : null}
      {screen.kind === "preparing" ? (
        <>
          <Notice live>
            <span aria-hidden className="status-dot status-dot--idle" />
            <div>
              <strong className="connected-agent__status-label">
                {cloudWords("cloud.preparing.title")}
              </strong>
              {screen.computer.steps ? (
                <SetupSteps steps={screen.computer.steps} />
              ) : (
                <ol className="connected-agent__steps">
                  <li data-state="current">
                    <span aria-hidden />
                    {cloudWords("cloud.step.machine")}
                  </li>
                  <li data-state="pending">
                    <span aria-hidden />
                    {cloudWords("cloud.step.ready")}
                  </li>
                </ol>
              )}
            </div>
          </Notice>
          <p className="settings-footnote">
            {cloudWords("cloud.step.machineDetail")} {cloudWords("cloud.preparing.footer")}
          </p>
          <SettingsGroup
            heading={cloudWords("cloud.changes.title")}
            headingId="cloud-computer-changes"
          >
            <SettingsRow
              title={cloudWords(personalLinux ? "cloud.personal.changes" : "cloud.changes.detail")}
            />
          </SettingsGroup>
        </>
      ) : null}
      {screen.kind === "computer" ? (
        <ComputerStatus
          key={screen.computer.id}
          actionFailure={cloud.actionFailure}
          computer={screen.computer}
          here={here}
          onAct={(input) => {
            setWorkspaceAction(input.action === "workspace");
            void cloud.act?.(input);
          }}
          onRefresh={() => {
            cloud.dismissFailure?.();
            void refresh?.();
          }}
          workspaceAction={workspaceAction}
          onBilling={
            portalOrigin
              ? () =>
                  void openWebsite(
                    cloudComputerWebsite(
                      portalOrigin,
                      screen.computer.canResubscribe ? "checkout" : "billing",
                    ),
                  ).catch(() => undefined)
              : null
          }
          pending={cloud.pending}
          planLine={screen.plan.line}
        />
      ) : null}
    </>
  );
}

function WhatItIs({
  browser = false,
  personalLinux = false,
  offerApps,
}: {
  /** What is sold now gets a browser. */
  readonly browser?: boolean | undefined;
  readonly personalLinux?: boolean;
  readonly offerApps: boolean | null;
}) {
  const points = [
    ["moon", "cloud.point.awake.title", "cloud.point.awake.detail"],
    ...(personalLinux
      ? ([["terminal", "cloud.personal.install", "cloud.personal.installDetail"]] as const)
      : []),
    ...(browser ? ([["globe", "cloud.point.ip.title", "cloud.point.ip.detail"]] as const) : []),
    ["shield", "cloud.point.backup.title", "cloud.point.backup.detail"],
    ...(offerApps
      ? ([["laptop", "cloud.point.mac.title", "cloud.point.mac.detail"]] as const)
      : []),
  ] as const;
  return (
    <SettingsGroup heading={null} headingId="cloud-computer-points">
      {points.map(([icon, title, detail]) => (
        <div className="card__row" key={title}>
          <span aria-hidden className="card__row-glyph">
            <Icon name={icon} />
          </span>
          <span className="card__row-body">
            <span className="card__row-title">{cloudWords(title)}</span>
            <span className="card__row-detail">{cloudWords(detail)}</span>
          </span>
        </div>
      ))}
    </SettingsGroup>
  );
}

function AccountFailure({
  kind,
  message,
  onRetry,
}: {
  readonly kind: "signed-out" | "unreachable" | "refused" | "unavailable";
  readonly message: string;
  readonly onRetry: () => void;
}) {
  return (
    <InlineFailure>
      <div>{message}</div>
      {kind === "signed-out" ? (
        <Link className="btn btn--small" to="/settings/account">
          {cloudWords("cloud.account.signIn")}
        </Link>
      ) : kind === "unavailable" ? null : (
        <button className="btn btn--small" onClick={onRetry} type="button">
          {cloudWords("cloud.tryAgain")}
        </button>
      )}
    </InlineFailure>
  );
}

function dotTone(tone: CloudComputerTone): string {
  return tone === "good" ? "ok" : tone === "neutral" ? "idle" : "warn";
}

const diskRange = {
  "under-70": "Under 70% full",
  "70-85": "70–85% full",
  "85-95": "85–95% full",
  "over-95": "At least 95% full",
};

function CloudProfiles() {
  const { snapshot } = useShell();
  const names = new Map(snapshot.browserProfiles.map((profile) => [profile.id, profile.name]));
  const profiles = snapshot.unreadableResources?.includes("browser-profile")
    ? []
    : hostedPlaces(snapshot.browserPlacements).flatMap(
        ({ profileId }) => names.get(profileId) ?? [],
      );
  return (
    <SettingsRow
      title="Browser profiles"
      detail={
        profiles.slice(0, 3).join(", ") +
        (profiles.length > 3 ? ` and ${profiles.length - 3} more` : "")
      }
      action={
        <Link
          className="btn btn--small"
          aria-label="Manage browser profiles"
          to="/settings/sign-ins/browsers"
        >
          Manage
        </Link>
      }
    />
  );
}

function ComputerStatus({
  actionFailure,
  computer,
  here,
  onAct,
  onBilling,
  onRefresh,
  pending,
  planLine,
  workspaceAction,
}: {
  readonly actionFailure: string | null;
  readonly computer: CloudComputerDetail;
  readonly here: boolean;
  readonly onAct: (input: DesktopCloudComputerActInput) => void;
  readonly onBilling: (() => void) | null;
  readonly onRefresh: () => void;
  readonly pending: DesktopCloudComputerActInput["action"] | null;
  readonly planLine: string;
  readonly workspaceAction: boolean;
}) {
  const [confirming, setConfirming] = useState<"suspend" | "delete" | null>(null);
  const [typed, setTyped] = useState("");
  const { snapshot, hostClient } = useShell();
  const { cloudVersion, cloudDisk, cloudSpace } = useProblemReport(
    here ? hostClient : null,
    usePageVisible(),
  );
  // Personal Ubuntu already names its state beside its own power control.
  const workspace =
    computer.personalLinux && computer.workspace?.state === "available" ? null : computer.workspace;
  const folderWarning = sharedFolderWarning(computer.workspace?.sharedFolder);
  const showStatus =
    !here || !computer.personalLinux || !workspace || computer.silent || computer.lapse;
  const showProfiles = here && !computer.noBrowser;
  const statusNotice =
    showStatus && computer.personalLinux ? computer.workspace?.trafficNotice : undefined;
  const busy = pending !== null;
  const remove = cloudComputerDeleteInput(computer.id, typed);
  const workspaceFailure = computer.workspace && workspaceAction && actionFailure;
  const details = (
    <>
      {computer.address ? (
        <div className="card__form">
          <CopyBlock label={cloudWords("cloud.address")} value={computer.address} />
        </div>
      ) : null}
      {computer.browserIp && (
        <SettingsRow
          mark={
            <span
              aria-hidden
              className={`status-dot status-dot--${dotTone(computer.browserIp.tone)}`}
            />
          }
          title={`${cloudWords("cloud.ip.title")} · ${computer.browserIp.label}`}
          detail={computer.browserIp.detail}
        />
      )}
      {!here && computer.region ? (
        <SettingsRow title={cloudWords("cloud.region")} detail={computer.region} />
      ) : null}
      {cloudDisk && <SettingsRow title="Opensteer's disk" detail={diskRange[cloudDisk]} />}
    </>
  );
  const status = (
    <SettingsGroup
      heading={here ? null : cloudWords("cloud.status.title")}
      headingId="cloud-computer-status"
    >
      {showStatus && (
        <div className="card__row">
          <span aria-hidden className={`status-dot status-dot--${dotTone(computer.status.tone)}`} />
          <span className="card__row-body">
            <span className="card__row-title">{computer.status.label}</span>
            {computer.status.reason ? (
              <span className="card__row-detail">{computer.status.reason}</span>
            ) : null}
            {statusNotice && (
              <span className="card__row-detail" role="status">
                {statusNotice}
              </span>
            )}
            {computer.transferFrom && !computer.given ? (
              <span className="card__row-detail">{cloudWords("cloud.move.paying")}</span>
            ) : null}
            {computer.lapse ? <span className="card__row-detail">{computer.lapse}</span> : null}
          </span>
          {computer.transferFrom ||
          (computer.personalLinux && computer.address && computer.status.tone !== "good") ? (
            <span className="card__row-actions">
              {computer.transferFrom === snapshot.deploymentId ? (
                <Link className="btn btn--small" to={devicesRoute}>
                  Devices
                </Link>
              ) : null}
              <button className="btn btn--small" disabled={busy} onClick={onRefresh} type="button">
                Check status
              </button>
            </span>
          ) : null}
        </div>
      )}
      {here ? showProfiles && <CloudProfiles /> : details}
    </SettingsGroup>
  );
  return (
    <>
      {here ? (
        <SectionHeader
          title={cloudVersion?.title ?? cloudWords("cloud.shortTitle")}
          lead={
            cloudSpace ? (
              <span style={{ whiteSpace: "pre-line" }}>
                {[cloudVersion?.detail, cloudSpace].filter(Boolean).join("\n\n")}
              </span>
            ) : (
              cloudVersion?.detail
            )
          }
        />
      ) : null}
      {folderWarning ? (
        <Notice live tone="caution">
          {folderWarning}
        </Notice>
      ) : null}
      {!here && computer.address ? (
        <ReadyActions
          address={computer.address}
          deploymentId={computer.deploymentId}
          onRefresh={onRefresh}
          personalLinux={Boolean(computer.personalLinux)}
          ready={computer.status.tone === "good"}
        />
      ) : null}
      {(showStatus || showProfiles) && status}
      {workspace ? (
        <LinuxWorkspaceSettings
          key={`${computer.id}:${workspace.revision}`}
          computerId={computer.id}
          workspace={workspace}
          showTrafficNotice={!statusNotice}
          homeSilent={Boolean(computer.silent)}
          given={!!computer.given}
          personalLinux={Boolean(computer.personalLinux)}
          pending={busy}
          submit={(request) => onAct({ action: "workspace", id: computer.id, request })}
          readRunning={here ? hostClient.workspaceRunning : undefined}
        />
      ) : null}
      {workspaceFailure ? (
        <div className="settings-unreadable">
          <SettingsError message={workspaceFailure} />
          <button className="btn btn--secondary" type="button" onClick={onRefresh}>
            Refresh
          </button>
        </div>
      ) : null}
      {(here || !computer.given) && (
        <SettingsGroup
          heading={here ? null : cloudWords("cloud.plan.title")}
          headingId="cloud-computer-plan"
        >
          {!computer.given && (
            <SettingsRow
              detail={
                computer.canResubscribe
                  ? cloudWords("cloud.plan.restartDetail")
                  : (computer.renews ?? undefined)
              }
              title={planLine}
              action={
                onBilling ? (
                  <button className="btn btn--small" onClick={onBilling} type="button">
                    {cloudWords(
                      computer.canResubscribe ? "cloud.plan.restart" : "cloud.plan.manage",
                    )}
                  </button>
                ) : undefined
              }
            />
          )}
          {here && (
            <SettingsDisclosure
              id="cloud-details"
              title="Connection details"
              icon="globe"
              status={computer.region}
              attention={computer.browserIp !== null && computer.browserIp.tone !== "good"}
            >
              {details}
            </SettingsDisclosure>
          )}
        </SettingsGroup>
      )}
      <SettingsGroup heading={null} headingId="cloud-computer-power">
        {computer.canSuspend ? (
          <SettingsRow
            title={cloudWords("cloud.suspend")}
            detail={cloudComputerSuspendDetail(
              computer.workspace,
              Boolean(computer.personalLinux && workspace),
            )}
            action={
              <button
                className="btn btn--small"
                disabled={busy}
                onClick={() => setConfirming("suspend")}
                type="button"
              >
                {pending === "suspend"
                  ? cloudWords("cloud.suspending")
                  : cloudWords("cloud.suspend")}
              </button>
            }
          />
        ) : null}
        {computer.canResume ? (
          <SettingsRow
            title={cloudWords("cloud.resume")}
            action={
              <button
                className="btn btn--small btn--primary"
                disabled={busy}
                onClick={() => onAct({ action: "resume", id: computer.id })}
                type="button"
              >
                {pending === "resume" ? cloudWords("cloud.resuming") : cloudWords("cloud.resume")}
              </button>
            }
          />
        ) : null}
      </SettingsGroup>
      <SettingsError message={workspaceFailure ? null : actionFailure} />
      {computer.canDelete ? (
        <div className="connected-agent__end">
          <button
            className="btn btn--danger"
            disabled={busy}
            onClick={() => {
              setTyped("");
              setConfirming("delete");
            }}
            type="button"
          >
            {pending === "delete" ? cloudWords("cloud.deleting") : cloudWords("cloud.delete")}
          </button>
        </div>
      ) : null}
      {confirming === "suspend" ? (
        <Dialog
          title={cloudWords("cloud.suspend.title")}
          onClose={() => setConfirming(null)}
          footer={
            <>
              <button className="btn btn--ghost" onClick={() => setConfirming(null)} type="button">
                Cancel
              </button>
              <button
                className="btn btn--primary"
                onClick={() => {
                  setConfirming(null);
                  onAct({ action: "suspend", id: computer.id });
                }}
                type="button"
              >
                {cloudWords("cloud.suspend")}
              </button>
            </>
          }
        >
          <p>{computer.suspendWarning}</p>
        </Dialog>
      ) : null}
      {confirming === "delete" ? (
        <Dialog
          title={cloudWords("cloud.delete.title")}
          onClose={() => setConfirming(null)}
          footer={
            <>
              <button className="btn btn--ghost" onClick={() => setConfirming(null)} type="button">
                Cancel
              </button>
              <button
                className="btn btn--danger"
                disabled={remove === null}
                onClick={() => {
                  if (!remove) return;
                  setConfirming(null);
                  onAct(remove);
                }}
                type="button"
              >
                {cloudWords("cloud.delete.confirm")}
              </button>
            </>
          }
        >
          <p>
            {computer.given ? (
              cloudWords("cloud.delete.given")
            ) : (
              <>
                {computer.personalLinux
                  ? "Your Ubuntu computer, installed apps, files and extra computers will be deleted. Save any work you need to another computer first."
                  : cloudWords("cloud.delete.linux")}{" "}
                {cloudWords("cloud.delete.details")}
              </>
            )}
          </p>
          <label className="field">
            <span className="field__label">{cloudWords("cloud.delete.typeToConfirm")}</span>
            <input
              autoComplete="off"
              className="text-input"
              onChange={(event) => setTyped(event.target.value)}
              value={typed}
            />
          </label>
        </Dialog>
      ) : null}
    </>
  );
}

/**
 * Ready: open it, connect agents to it, and on desktop connect this Mac as one of its
 * Devices. Each uses the app's existing paths: the Account lists the Cloud Computer as
 * a Home, and opening a Home this Mac doesn't host offers the existing "Set up this Mac".
 */
function ReadyActions({
  address,
  deploymentId,
  onRefresh,
  personalLinux,
  ready,
}: {
  readonly address: string;
  readonly deploymentId: string | null;
  readonly onRefresh: () => void;
  readonly personalLinux: boolean;
  readonly ready: boolean;
}) {
  const { deploymentAccess, desktopBridge } = useShell();
  const selection = useCloudHome();
  const listed = listedCloudHome(deploymentAccess, deploymentId);
  const unlisted = desktopBridge !== null && !listed;
  const account = deploymentAccess?.account;
  const owner = account?.status === "signed-in" ? account : null;
  const disabled =
    desktopBridge !== null &&
    (!listed || !selection || selection.id !== listed.id || selection.pending);
  const open = (path: CloudHomeDestination | null) => {
    if (!desktopBridge) window.open(address, "_blank", "noopener,noreferrer");
    else if (!disabled) void selection?.open(path);
  };
  const directory = useCloudComputerDirectory(
    desktopBridge,
    owner,
    unlisted ? deploymentId : null,
    Boolean(deploymentAccess?.directoryFailure),
  );
  return (
    <SettingsGroup heading={null} headingId="cloud-computer-ready">
      <SettingsRow
        title={
          <>
            {ready ? <Icon name="check-circle" /> : null}
            {cloudWords(ready ? "cloud.ready.title" : "cloud.shortTitle")}
          </>
        }
        detail={
          unlisted
            ? (directory?.detail ?? cloudWords("cloud.ready.notListed"))
            : new URL(address).host
        }
        action={
          <>
            {directory ? (
              <button
                className="btn btn--small"
                disabled={directory.pending}
                onClick={directory.retry}
                type="button"
              >
                {directory.label}
              </button>
            ) : unlisted && !deploymentId ? (
              <button className="btn btn--small" onClick={onRefresh} type="button">
                Check status
              </button>
            ) : null}
            <button
              className="btn btn--small btn--primary"
              disabled={disabled}
              onClick={() => open(null)}
              type="button"
            >
              {cloudWords(personalLinux ? "cloud.personal.open" : "cloud.ready.open")}
            </button>
          </>
        }
      />
      {selection?.error ? <SettingsError message={selection.error} /> : null}
      {desktopBridge ? (
        <>
          {!personalLinux || ready ? (
            <SettingsRow
              title={cloudWords(personalLinux ? "cloud.personal.ai" : "cloud.ready.reconnect")}
              action={
                <button
                  className="btn btn--small"
                  disabled={disabled}
                  onClick={() => open(personalLinux ? "/settings/ai" : "/settings/external-agents")}
                  type="button"
                >
                  {personalLinux ? "Open AI settings" : cloudWords("cloud.ready.start")}
                </button>
              }
            />
          ) : null}
          <SettingsRow
            title={cloudWords(personalLinux ? "cloud.personal.devices" : "cloud.ready.thisMac")}
            detail={cloudWords(
              personalLinux ? "cloud.personal.devicesDetail" : "cloud.ready.thisMacDetail",
            )}
            action={
              <button
                className="btn btn--small"
                disabled={disabled}
                onClick={() => open(devicesRoute)}
                type="button"
              >
                {personalLinux ? "Open Devices" : cloudWords("cloud.ready.start")}
              </button>
            }
          />
        </>
      ) : null}
    </SettingsGroup>
  );
}

/**
 * The Cloud Computer on a Home's own page: offered on a Mac Home; on a networked Home,
 * shown only when it is the person's Cloud Computer, with its status; never on a server.
 */
export function HomeCloudComputerRow({ status }: { readonly status?: string | undefined }) {
  const { desktopDeployment, snapshot } = useShell();
  const exposure = snapshot.identityConfig?.exposure;
  if (exposure !== "networked")
    return (
      <SettingsGroup heading={null} headingId="device-home-cloud">
        <CloudComputerEntryRow />
      </SettingsGroup>
    );
  return <NetworkedHomeCloudRow deploymentId={desktopDeployment?.id ?? null} status={status} />;
}

function NetworkedHomeCloudRow({
  deploymentId,
  status,
}: {
  readonly deploymentId: string | null;
  readonly status: string | undefined;
}) {
  const account = useCloudComputerAccount();
  const cloud = useCloudComputer(account);
  const screen = cloud.screen;
  if (screen.kind !== "computer" && screen.kind !== "preparing") return null;
  if (deploymentId === null || screen.computer.deploymentId !== deploymentId) return null;
  return (
    <SettingsGroup heading={null} headingId="device-home-cloud">
      <SettingsRow
        title={cloudWords("cloud.entry.title")}
        detail={status ?? screen.computer.status.label}
        action={
          <Link className="btn btn--small" to={cloudComputerPath}>
            {cloudWords("cloud.status.title")}
          </Link>
        }
      />
    </SettingsGroup>
  );
}

/**
 * The listed Homes the Account says are Opensteer Cloud Computers, for a list of places; null
 * while the Account's read hasn't answered (or failed, or there is no Account here).
 */
export function usePlaceCloudComputers(
  bridge: OpensteerDesktopBridge | null | undefined,
): ReadonlySet<string> | null {
  const account = useMemo(() => cloudComputerAccountFor(bridge), [bridge]);
  const views = useCloudComputer(account).views;
  // Null until the Account answered: no list then says which Homes are not Cloud Computers.
  return useMemo(() => (views === null ? null : cloudComputerDeployments(views)), [views]);
}

export function SetupSteps({ steps }: { readonly steps: readonly CloudComputerStepView[] }) {
  return (
    <ol className="connected-agent__steps">
      {steps.map((step) => (
        <li data-state={step.state} key={step.id}>
          <span aria-hidden />
          {step.label}
          {step.state === "failed" ? (
            <span className="visually-hidden"> — {cloudWords("cloud.step.failed")}</span>
          ) : null}
        </li>
      ))}
    </ol>
  );
}
