import { DeploymentIdSchema } from "@opensteer/core";
import { mainComputerAwayWords } from "@opensteer/client/feedback";
import { useId, useState } from "react";
import { usePersonalRemoteAccess } from "@opensteer/client/react";
import { useDesktopPlaces } from "../../desktop/places-context.js";
import { useShell } from "../app-shell.js";
import { AddPhoneDialog } from "../computers/add-phone-dialog.js";
import { Dialog } from "../dialog.js";
import { phoneOpenUrl } from "../first-run/phone-setup.js";
import { QrCode } from "../first-run/qr-code.js";
import { Icon, type IconName } from "../icon.js";
import { OptionRow } from "../option-row.js";
import { AddIphoneDialog } from "./add-iphone-dialog.js";
import { IphoneSetupOnMac } from "./iphone-setup-needs.js";

type Choice = "mac" | "phone" | "iphone-screen" | "agent-phone";

/**
 * Adding a device starts with Mac or Phone. Specialized phone options live inside Phone.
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
    title: "Mac",
    detail: "Install Opensteer on it and sign in with the same account.",
  },
  {
    id: "phone",
    icon: "phone",
    title: "Phone",
    detail: "Install the Opensteer app and sign in with the same account.",
  },
];

const choiceTitles: Readonly<Record<Choice, string>> = {
  mac: "Add a Mac",
  phone: "Add a phone",
  "iphone-screen": "Let agents control an iPhone’s screen",
  "agent-phone": "Add a phone only agents use",
};

export function AddDeviceDialog({
  homeName,
  onClose,
}: {
  readonly homeName: string;
  readonly onClose: () => void;
}) {
  const { desktopBridge, hostClient, snapshot } = useShell();
  const [choice, setChoice] = useState<Choice | null>(null);
  const titleId = useId();
  // Setup picks the physical phone, so only Opensteer on the Mac it plugs into offers it.
  const iphoneSetup = hostClient.iphoneSetup;
  const deploymentId = DeploymentIdSchema.safeParse(snapshot.deploymentId);
  if (choice === "iphone-screen" && iphoneSetup && deploymentId.success)
    return (
      <AddIphoneDialog
        client={hostClient}
        deploymentId={deploymentId.data}
        deploymentName={snapshot.identityConfig?.deployment.name ?? "Opensteer"}
        onClose={onClose}
        port={iphoneSetup}
      />
    );
  if (choice === "agent-phone")
    return (
      <AddPhoneDialog
        client={hostClient}
        deploymentName={snapshot.identityConfig?.deployment.name ?? "Opensteer"}
        desktopBridge={desktopBridge}
        homeName={homeName}
        onClose={onClose}
      />
    );
  return (
    <Dialog
      footer={
        choice ? (
          <>
            <button
              className="btn btn--ghost"
              onClick={() => setChoice(choice === "iphone-screen" ? "phone" : null)}
              type="button"
            >
              Back
            </button>
            <button className="btn" onClick={onClose} type="button">
              Done
            </button>
          </>
        ) : (
          <button className="btn" onClick={onClose} type="button">
            Cancel
          </button>
        )
      }
      labelledBy={titleId}
      onClose={onClose}
      title={<span id={titleId}>{choice ? choiceTitles[choice] : "Add a device"}</span>}
    >
      {choice === "mac" ? (
        <AddMac homeName={homeName} />
      ) : choice === "phone" ? (
        <AddPhone
          homeName={homeName}
          onAgentPhone={() => setChoice("agent-phone")}
          onIphoneScreen={() => setChoice("iphone-screen")}
        />
      ) : choice === "iphone-screen" ? (
        <IphoneScreenOnMac />
      ) : (
        <div className="add-device__choices">
          {choices.map((option) => (
            <OptionRow
              as="button"
              detail={option.detail}
              framed
              key={option.id}
              leading={
                <span className="option-row__glyph option-row__glyph--outline">
                  <Icon name={option.icon} />
                </span>
              }
              onClick={() => setChoice(option.id)}
              title={option.title}
              trailing={<Icon name="chevron-right" />}
            />
          ))}
        </div>
      )}
    </Dialog>
  );
}

/** The Advanced disclosure, drawn with the app's own chevron so it lines up with its label. */
function AdvancedSummary() {
  return (
    <summary className="add-device__advanced-summary">
      <Icon className="add-device__advanced-chevron" name="chevron-right" />
      Advanced
    </summary>
  );
}

/** Setup picks the physical phone, so it happens only in Opensteer on the Mac it connects to. */
function IphoneScreenOnMac() {
  return (
    <div className="add-device__panel">
      <IphoneSetupOnMac />
    </div>
  );
}

/** Reachability off on a Mac's own Opensteer: nothing else can reach it, so it says so first. */
function useRemoteAccessOff(): boolean {
  const { hostClient, snapshot } = useShell();
  // A networked Home is reached at its own address; only a loopback one publishes a route.
  const networked = snapshot.identityConfig?.exposure === "networked";
  const remote = usePersonalRemoteAccess(networked ? null : hostClient);
  return remote.status?.access.mode === "off";
}

function RemoteAccessOffNotice({ homeName }: { readonly homeName: string }) {
  return useRemoteAccessOff() ? (
    <p className="notice" role="status">
      {mainComputerAwayWords(homeName).title}. {mainComputerAwayWords(homeName).detail}
    </p>
  ) : null;
}

/** The Opensteer account's door to the Mac app: it sends the person to the current download. */
function macDownloadUrl(portalOrigin: string): string {
  return new URL("/mac", portalOrigin).toString();
}

/**
 * Adding a Mac, in the order a person does it. With an Opensteer account behind this Home, the
 * app comes from the account's download page, and signing in there opens this Home: choosing
 * Connect makes the Mac one of the devices. Without an Account portal, a networked Home is opened
 * directly at its own address.
 */
function AddMac({ homeName }: { readonly homeName: string }) {
  const { snapshot } = useShell();
  const portal = snapshot.identityConfig?.portalOrigin ?? null;
  const link = portal ? macDownloadUrl(portal) : null;
  const networked = snapshot.identityConfig?.exposure === "networked";
  const publicOrigin = snapshot.identityConfig?.publicOrigin ?? null;
  // The name the Mac app lists this Home by, and asks to connect to.
  const name = snapshot.identityConfig?.deployment.name ?? homeName;
  const [copied, setCopied] = useState(false);
  if (!link)
    return (
      <div className="add-device__panel">
        <p>
          {networked && publicOrigin ? (
            <>
              Open <code>{publicOrigin}</code> on that Mac and sign in.
            </>
          ) : (
            "Adding another Mac requires an Opensteer account."
          )}
        </p>
      </div>
    );
  return (
    <div className="add-device__panel">
      <ol className="add-device__steps">
        <li>
          Install Opensteer on the Mac.
          <span className="add-device__get">
            <a className="btn btn--primary" href={link} rel="noopener noreferrer" target="_blank">
              <Icon name="download" />
              Get Opensteer for Mac
            </a>
            <button
              className="btn btn--small"
              onClick={() =>
                void navigator.clipboard
                  ?.writeText(link)
                  .then(() => setCopied(true))
                  .catch(() => undefined)
              }
              type="button"
            >
              <Icon name="copy" />
              {copied ? "Copied" : "Copy address"}
            </button>
          </span>
        </li>
        <li>Sign in with the same Opensteer account.</li>
        <li>{`Open ${name} there and choose Connect. You choose what your agent can use on the Mac.`}</li>
      </ol>
      <RemoteAccessOffNotice homeName={homeName} />
    </div>
  );
}

function AddPhone({
  homeName,
  onAgentPhone,
  onIphoneScreen,
}: {
  readonly homeName: string;
  readonly onAgentPhone: () => void;
  readonly onIphoneScreen: () => void;
}) {
  const { deploymentAccess, snapshot } = useShell();
  const places = useDesktopPlaces();
  const portal = snapshot.identityConfig?.portalOrigin ?? null;
  const signInProvider = (places?.snapshot ?? deploymentAccess)?.account.signInProvider ?? null;
  const link =
    portal && snapshot.deploymentId
      ? phoneOpenUrl(portal, snapshot.deploymentId, signInProvider)
      : null;
  const [copied, setCopied] = useState(false);
  return (
    <div className="add-device__panel">
      <p>Get the Opensteer app on the phone and sign in with the same Opensteer account.</p>
      <RemoteAccessOffNotice homeName={homeName} />
      {link ? (
        <div className="add-device__qr">
          <QrCode
            label={`Open ${snapshot.identityConfig?.deployment.name ?? "Opensteer"}`}
            value={link}
          />
          <div className="add-device__qr-text">
            <span>Scan with the phone’s camera, or send yourself the address.</span>
            <button
              className="btn btn--small"
              onClick={() =>
                void navigator.clipboard
                  ?.writeText(link)
                  .then(() => setCopied(true))
                  .catch(() => undefined)
              }
              type="button"
            >
              <Icon name="copy" />
              {copied ? "Copied" : "Copy address"}
            </button>
          </div>
        </div>
      ) : null}
      <details className="settings-advanced add-device__advanced">
        <AdvancedSummary />
        <div className="add-device__choices">
          <OptionRow
            as="button"
            detail="An iPhone your agent controls through your Mac, plugged in or on the same Wi‑Fi."
            framed
            leading={
              <span className="option-row__glyph option-row__glyph--outline">
                <Icon name="phone" />
              </span>
            }
            onClick={onIphoneScreen}
            title="Let agents control an iPhone’s screen"
            trailing={<Icon name="chevron-right" />}
          />
          <OptionRow
            as="button"
            detail="A spare Android phone plugged into a Mac, set up over USB."
            framed
            leading={
              <span className="option-row__glyph option-row__glyph--outline">
                <Icon name="phone" />
              </span>
            }
            onClick={onAgentPhone}
            title="A phone only agents use"
            trailing={<Icon name="chevron-right" />}
          />
        </div>
      </details>
    </div>
  );
}
