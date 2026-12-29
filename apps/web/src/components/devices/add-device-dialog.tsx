import { DeploymentIdSchema, DeviceIdSchema, resolveHostHomeKind } from "@opensteer/core";
import { deviceWords, isPhoneMachine } from "@opensteer/client/computers";
import { mainComputerAwayWords } from "@opensteer/client/feedback";
import { companyRefuses, dismissDeviceConnectedNotice } from "@opensteer/client/host";
import {
  phoneHasApp,
  phonePlatform,
  screenControlAttached,
  type PhonePlatform,
} from "@opensteer/client/integrations";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useHostSelector, usePersonalRemoteAccess } from "@opensteer/client/react";
import type { MachineSummary } from "@opensteer/protocol";
import { useDesktopPlaces } from "../../desktop/places-context.js";
import { useShell } from "../app-shell.js";
import { AndroidScreenSetup } from "../computers/android-screen-setup.js";
import { SetupStage } from "../computers/setup-stage.js";
import { Dialog } from "../dialog.js";
import { phoneOpenUrl } from "../first-run/phone-setup.js";
import { QrCode } from "../first-run/qr-code.js";
import { Icon, type IconName } from "../icon.js";
import { OptionRow } from "../option-row.js";
import { AddIphoneDialog } from "./add-iphone-dialog.js";
import { cloudComputerPath } from "../settings/sections/cloud-computer.js";
import { useHomeKind } from "./home-facts.js";
import { useAddDeviceOpen } from "./adding-device.js";
import { deviceRoute } from "./device-routes.js";
import { IphoneSetupOnMac } from "./iphone-setup-needs.js";
import { Notice } from "../notice.js";
import { useMediaQuery } from "../../ui-utils.js";

type Phone = Pick<MachineSummary, "id" | "name">;

/** Where Add a device is; Back returns to the step before. */
type Step =
  | { readonly kind: "choose" }
  | { readonly kind: "mac" }
  | { readonly kind: "phone" }
  | {
      readonly kind: "joined";
      readonly phone: MachineSummary;
      readonly platform: PhonePlatform | null;
    }
  | { readonly kind: "cable" }
  | { readonly kind: "screen"; readonly phone: Phone | null; readonly platform: PhonePlatform };

/**
 * A personal computer can also offer a Cloud Computer. A phone joins by signing in to the Opensteer app;
 * its screen control is set up by cable, from here or from the phone's own page.
 */
const choices: readonly {
  readonly id: "mac" | "phone";
  readonly icon: IconName;
  readonly title: string;
  readonly detail: string;
}[] = [
  {
    id: "mac",
    icon: "laptop",
    title: deviceWords("add.mac"),
    detail: deviceWords("add.mac.detail"),
  },
  {
    id: "phone",
    icon: "phone",
    title: deviceWords("add.phone"),
    detail: deviceWords("add.phone.detail"),
  },
];

const platformWords: Readonly<Record<PhonePlatform, string>> = {
  android: "Android phone",
  ios: "iPhone",
};

export function AddDeviceDialog({
  homeName,
  initial = null,
  onClose,
}: {
  readonly homeName: string;
  /** Straight to one kind, for a door that already said which (the New task page's cards). */
  readonly initial?: "phone" | null;
  readonly onClose: () => void;
}) {
  const { desktopBridge, hostClient, snapshot } = useShell();
  // The phone card skips the choice. Back still leads to it.
  const [steps, setSteps] = useState<readonly Step[]>(() =>
    initial ? [{ kind: "choose" }, { kind: initial }] : [{ kind: "choose" }],
  );
  const step = steps[steps.length - 1]!;
  const titleId = useId();
  const title = useRef<HTMLSpanElement | null>(null);
  const moved = useRef(false);
  useAddDeviceOpen();
  // A new step's heading takes focus, so a screen reader starts there and Tab goes on from it.
  useEffect(() => {
    if (moved.current) title.current?.focus();
    moved.current = true;
  }, [steps]);
  const go = (next: Step) => setSteps((current) => [...current, next]);
  const back = () => setSteps((current) => current.slice(0, -1));
  const navigate = useNavigate();
  const home = useHomeKind();
  const deploymentName = snapshot.identityConfig?.deployment.name ?? "Opensteer";
  // Setup picks the physical iPhone, so only Opensteer on the Mac it plugs into offers it.
  const iphoneSetup = hostClient.iphoneSetup;
  const deploymentId = DeploymentIdSchema.safeParse(snapshot.deploymentId);

  const refused = companyRefuses(snapshot.company, "phones");
  /** Nor is a phone's screen for agents then, which counts as a computer. */
  const computerRefused = companyRefuses(snapshot.company, "computers");
  if (refused)
    return (
      <Dialog
        footer={
          <button className="btn" onClick={onClose} type="button">
            Close
          </button>
        }
        labelledBy={titleId}
        onClose={onClose}
        title="Add a device"
      >
        <p className="notice" role="status">
          {refused}
        </p>
      </Dialog>
    );
  if (step.kind === "screen" && step.platform === "android")
    return (
      <AndroidScreenSetup
        client={hostClient}
        deploymentName={deploymentName}
        desktopBridge={desktopBridge}
        homeName={homeName}
        onBack={back}
        onClose={onClose}
        {...(step.phone ? { phone: step.phone } : {})}
      />
    );
  if (step.kind === "screen" && iphoneSetup && deploymentId.success)
    return (
      <AddIphoneDialog
        client={hostClient}
        deploymentId={deploymentId.data}
        deploymentName={deploymentName}
        {...(step.phone
          ? { existing: { kind: "phone", deviceId: DeviceIdSchema.parse(step.phone.id) } }
          : {})}
        onBack={back}
        onClose={onClose}
        port={iphoneSetup}
      />
    );

  const joined = step.kind === "joined" ? step : null;
  const offersScreen =
    joined !== null && !screenControlAttached(joined.phone) && computerRefused === null;
  return (
    <Dialog
      continued={steps.length > 1}
      footer={
        joined ? (
          <>
            <Link className="btn" onClick={onClose} to={deviceRoute(joined.phone.id)}>
              {offersScreen ? "Not now" : "Done"}
            </Link>
            {offersScreen ? (
              <button
                className="btn btn--primary"
                onClick={() =>
                  // A phone that doesn't say which it is still has one: the chooser asks.
                  go(
                    joined.platform
                      ? { kind: "screen", phone: joined.phone, platform: joined.platform }
                      : { kind: "cable" },
                  )
                }
                type="button"
              >
                Set up screen control
              </button>
            ) : null}
          </>
        ) : step.kind === "choose" ? (
          <button className="btn" onClick={onClose} type="button">
            Cancel
          </button>
        ) : (
          <>
            <button className="btn btn--ghost" onClick={back} type="button">
              Back
            </button>
            <button className="btn" onClick={onClose} type="button">
              {step.kind === "mac" ? "Done" : "Cancel"}
            </button>
          </>
        )
      }
      labelledBy={titleId}
      onClose={onClose}
      title={
        <span ref={title} tabIndex={-1}>
          {step.kind === "choose"
            ? "Add a device"
            : step.kind === "mac"
              ? "Add a Mac"
              : step.kind === "cable"
                ? "Which phone are you plugging in?"
                : step.kind === "screen"
                  ? "Set up screen control"
                  : deviceWords("add.phone.title")}
        </span>
      }
    >
      {step.kind === "mac" ? (
        <AddMac homeName={homeName} />
      ) : step.kind === "phone" ? (
        <AddPhone
          homeName={homeName}
          onCable={computerRefused === null ? () => go({ kind: "cable" }) : null}
          onJoined={(phone) => {
            // This dialog says it joined, so the passing notice would say it twice.
            void dismissDeviceConnectedNotice(hostClient, phone.id).catch(() => undefined);
            go({ kind: "joined", phone, platform: phonePlatform(phone) });
          }}
        />
      ) : joined ? (
        <SetupStage
          body={
            offersScreen ? (
              <div className="phone-setup__more add-device__offer">
                <p className="add-device__offer-title">Also let agents control its screen?</p>
                <p>
                  Plug {joined.phone.name} into this computer with a cable to set up screen control.
                  It takes about 2 minutes.
                </p>
              </div>
            ) : undefined
          }
          detail="You can use Opensteer on it now."
          steps={0}
          title={`${joined.phone.name} is added`}
          tone="done"
        />
      ) : step.kind === "cable" ? (
        <WhichPhone onChoose={(phone, platform) => go({ kind: "screen", phone, platform })} />
      ) : step.kind === "screen" ? (
        // An iPhone's screen goes through a Mac, so its setup needs Opensteer on that Mac.
        <div className="add-device__panel">
          <IphoneSetupOnMac />
        </div>
      ) : (
        <div className="add-device__choices">
          {choices.map((option) => (
            <OptionRow
              as="button"
              detail={(option.id === "mac" && computerRefused) || option.detail}
              disabled={option.id === "mac" && computerRefused !== null}
              framed
              key={option.id}
              leading={
                <span className="option-row__glyph option-row__glyph--outline">
                  <Icon name={option.icon} />
                </span>
              }
              onClick={() => go({ kind: option.id })}
              title={option.title}
              trailing={<Icon name="chevron-right" />}
            />
          ))}
          {computerRefused === null && (home.kind === "mac" || home.kind === "this-mac") && (
            <OptionRow
              as="button"
              title={deviceWords("add.cloud")}
              detail={deviceWords(
                resolveHostHomeKind(snapshot.identityConfig) === "mac"
                  ? "add.cloud.mac"
                  : "add.cloud.computer",
              )}
              framed
              leading={
                <span className="option-row__glyph option-row__glyph--outline">
                  <Icon name="cloud" />
                </span>
              }
              onClick={() => {
                onClose();
                void navigate(cloudComputerPath);
              }}
              trailing={<Icon name="chevron-right" />}
            />
          )}
        </div>
      )}
    </Dialog>
  );
}

/** The person's phones that have no screen control yet, then a phone Opensteer hasn't met. */
function WhichPhone({
  onChoose,
}: {
  readonly onChoose: (phone: Phone | null, platform: PhonePlatform) => void;
}) {
  const { hostClient } = useShell();
  const machines = useHostSelector(hostClient, (snapshot) => snapshot.machines);
  const phones = machines.flatMap((machine) => {
    const platform = phonePlatform(machine);
    return platform &&
      machine.ownership === "mine" &&
      machine.status !== "pending" &&
      isPhoneMachine(machine) &&
      !machine.phoneDisplay
      ? [{ machine, platform }]
      : [];
  });
  const another = phones.length > 0;
  const row = (key: string, title: string, detail: string | undefined, choose: () => void) => (
    <OptionRow
      as="button"
      framed
      key={key}
      leading={
        <span className="option-row__glyph option-row__glyph--outline">
          <Icon name="phone" />
        </span>
      }
      onClick={choose}
      title={title}
      trailing={<Icon name="chevron-right" />}
      {...(detail ? { detail } : {})}
    />
  );
  return (
    <div className="add-device__choices">
      {phones.map(({ machine, platform }) =>
        row(machine.id, machine.name, platformWords[platform], () => onChoose(machine, platform)),
      )}
      {row("ios", another ? "Another iPhone" : "iPhone", undefined, () => onChoose(null, "ios"))}
      {row("android", another ? "Another Android phone" : "Android phone", undefined, () =>
        onChoose(null, "android"),
      )}
    </div>
  );
}

/**
 * A Mac's own Opensteer that nobody is signed in to: nothing else can reach it, so it says so
 * first. Signed in, it connects by itself, and there is nothing to say.
 */
function useSignedOut(): boolean {
  const { hostClient, snapshot } = useShell();
  // A networked Home is reached at its own address; only a loopback one publishes a route.
  const networked = snapshot.identityConfig?.exposure === "networked";
  const remote = usePersonalRemoteAccess(networked ? null : hostClient);
  const access = remote.status?.access;
  return access?.mode === "off" && access.accountLink === null;
}

function SignedOutNotice({ homeName }: { readonly homeName: string }) {
  if (!useSignedOut()) return null;
  const words = mainComputerAwayWords(homeName, true);
  return (
    <Notice live>
      {words.title}. {words.detail}
    </Notice>
  );
}

/** The Opensteer account's door to the Mac app: it sends the person to the current download. */
function macDownloadUrl(portalOrigin: string): string {
  return new URL("/mac", portalOrigin).toString();
}

/**
 * Adding a Mac, in the order a person does it, the same for an Opensteer on a Mac or a Cloud
 * Computer: install the app, sign in with the same account, and the Mac finds this Opensteer by
 * itself. The download comes from the account's page when this Opensteer knows it.
 */
function AddMac({ homeName }: { readonly homeName: string }) {
  const { snapshot } = useShell();
  const portal = snapshot.identityConfig?.portalOrigin ?? null;
  const link = portal ? macDownloadUrl(portal) : null;
  return (
    <div className="add-device__panel">
      <ol className="add-device__steps">
        <li>
          {deviceWords("add.mac.install")}
          {link ? (
            <span className="add-device__get">
              <a className="btn btn--primary" href={link} rel="noopener noreferrer" target="_blank">
                <Icon name="download" />
                {deviceWords("add.mac.get")}
              </a>
              <CopyAddress address={link} />
            </span>
          ) : null}
        </li>
        <li>{deviceWords("add.mac.signIn")}</li>
        <li>{deviceWords("add.mac.add")}</li>
      </ol>
      <SignedOutNotice homeName={homeName} />
    </div>
  );
}

function CopyAddress({ address }: { readonly address: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="btn btn--small"
      onClick={() =>
        void navigator.clipboard
          ?.writeText(address)
          .then(() => setCopied(true))
          .catch(() => undefined)
      }
      type="button"
    >
      <Icon name={copied ? "check" : "copy"} />
      {copied ? "Copied" : "Copy address"}
    </button>
  );
}

/**
 * Adding a phone the way most people do: scan the code, get the app, sign in. It moves on by
 * itself once a phone that wasn't here when it opened signs in. Screen control by cable, for a
 * phone with or without the app, is the one other way.
 */
function AddPhone({
  homeName,
  onCable,
  onJoined,
}: {
  readonly homeName: string;
  /** Null where no phone's screen may be set up. */
  readonly onCable: (() => void) | null;
  readonly onJoined: (phone: MachineSummary) => void;
}) {
  const { deploymentAccess, hostClient, snapshot } = useShell();
  const places = useDesktopPlaces();
  // A phone cannot point its camera at its own screen, so there the link opens the setup. On a
  // computer the same button would set up the computer's browser, not the phone.
  const touch = useMediaQuery("(pointer: coarse)");
  const machines = useHostSelector(hostClient, (current) => current.machines);
  const [known] = useState(() => new Set(machines.filter(phoneHasApp).map(({ id }) => id)));
  const joined = machines.find(
    (machine) =>
      !known.has(machine.id) &&
      machine.ownership === "mine" &&
      machine.status !== "pending" &&
      isPhoneMachine(machine) &&
      phoneHasApp(machine),
  );
  const onJoinedRef = useRef(onJoined);
  onJoinedRef.current = onJoined;
  useEffect(() => {
    if (joined) onJoinedRef.current(joined);
  }, [joined]);
  const portal = snapshot.identityConfig?.portalOrigin ?? null;
  const signInProvider = (places?.snapshot ?? deploymentAccess)?.account.signInProvider ?? null;
  const link =
    portal && snapshot.deploymentId
      ? phoneOpenUrl(portal, snapshot.deploymentId, signInProvider)
      : null;
  const waiting = (
    <p className="phone-setup__waiting add-device__waiting">
      <span aria-hidden="true" className="phone-setup__pulse" />
      {deviceWords("add.phone.waiting")}
    </p>
  );
  return (
    <div className="add-device__panel">
      <SignedOutNotice homeName={homeName} />
      {link ? (
        <>
          <p>{deviceWords(touch ? "add.phone.scanOrOpen" : "add.phone.scan")}</p>
          <div className="add-device__qr">
            <QrCode
              label={`Open ${snapshot.identityConfig?.deployment.name ?? "Opensteer"}`}
              value={link}
            />
            <div className="add-device__qr-text">
              {touch ? (
                <a
                  className="btn btn--small btn--primary"
                  href={link}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {deviceWords("add.phone.open")}
                </a>
              ) : (
                <span>{deviceWords("add.phone.address")}</span>
              )}
              <CopyAddress address={link} />
              {waiting}
            </div>
          </div>
        </>
      ) : (
        <>
          <p>{deviceWords("add.phone.steps")}</p>
          {waiting}
        </>
      )}
      {onCable ? (
        <>
          <p aria-hidden="true" className="add-device__or">
            or
          </p>
          <OptionRow
            as="button"
            detail={deviceWords("add.phone.cableDetail")}
            framed
            leading={
              <span className="option-row__glyph option-row__glyph--outline">
                <Icon name="plug" />
              </span>
            }
            onClick={onCable}
            title={deviceWords("add.phone.cable")}
            trailing={<Icon name="chevron-right" />}
          />
        </>
      ) : null}
    </div>
  );
}
