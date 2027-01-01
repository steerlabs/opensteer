import {
  hostsDeployment,
  isPhoneMachine,
  isServiceMachine,
  shouldOfferDeviceApps,
} from "@opensteer/client/computers";
import { companyRefuses, unwrapRpcResult } from "@opensteer/client/host";
import type { AuthSessionSummary } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { useEffect, useState } from "react";
import { useShell } from "../app-shell.js";
import { useNewPhoneSignIn } from "../first-run/phone-setup.js";
import { Icon, type IconName } from "../icon.js";
import { later } from "../later.js";
import { useSignInInvitePending } from "../sign-in-invite.js";

const ConnectAgentHere = later(
  async () => (await import("../settings/sections/external-agents.js")).ConnectAgentHere,
);
const AddDeviceDialog = later(
  async () => (await import("../devices/add-device-dialog.js")).AddDeviceDialog,
);

type Kind = "phone" | "mac";

/**
 * Which devices the New task page offers to add: a phone while the account has none, as a Device
 * or a signed-in app, and another computer while the one Opensteer runs on is the only one. The
 * phone waits for the signed-in devices to be read, so it never shows for a moment and goes.
 */
export function addDeviceOffers(input: {
  readonly machines: readonly MachineSummary[];
  readonly sessions: readonly Pick<AuthSessionSummary, "form">[] | null;
}): readonly Kind[] {
  const phone =
    input.sessions !== null &&
    !input.machines.some(isPhoneMachine) &&
    !input.sessions.some((session) => session.form === "mobile");
  // As Settings › Devices lists computers: not the one Opensteer runs on, a phone or a service.
  const computer = !input.machines.some(
    (machine) =>
      !hostsDeployment(machine) && !isPhoneMachine(machine) && !isServiceMachine(machine),
  );
  return [...(phone ? (["phone"] as const) : []), ...(computer ? (["mac"] as const) : [])];
}

const cards: Readonly<Record<Kind, { icon: IconName; title: string; detail: string }>> = {
  phone: { icon: "phone", title: "Add your phone", detail: "Start and watch tasks from anywhere." },
  mac: {
    icon: "laptop",
    title: "Add another computer",
    detail: "Sign in there with this account.",
  },
};

/**
 * Quiet cards under the composer, opening Add a device or its phone step. They need the
 * account's page to send a person to, and step aside while this computer's Opensteer is invited
 * to sign in: one prompt at a time.
 */
export function AddDeviceCards() {
  const { hostClient, snapshot } = useShell();
  const held = useSignInInvitePending();
  const [connecting, setConnecting] = useState(false);
  const offerAgent = !held && !companyRefuses(snapshot.company, "agents");
  const offerApps = shouldOfferDeviceApps(snapshot);
  const refused = {
    mac: companyRefuses(snapshot.company, "computers"),
    phone: companyRefuses(snapshot.company, "phones"),
  };
  const offered =
    offerApps === true &&
    snapshot.identityConfig?.portalOrigin != null &&
    !held &&
    !(refused.mac && refused.phone);
  const sessions = useSessions(offered && !snapshot.machines.some(isPhoneMachine));
  const offers = offered ? addDeviceOffers({ machines: snapshot.machines, sessions }) : [];
  // A phone that signs in while the card shows ends it; Devices only says so on its next read.
  const newPhone = useNewPhoneSignIn(hostClient, offers.includes("phone"));
  const shown = offers.filter(
    (kind) => refused[kind] === null && (kind !== "phone" || newPhone === null),
  );
  const [adding, setAdding] = useState<Kind | null>(null);
  if (adding && !offerApps) setAdding(null);
  const homeName =
    snapshot.machines.find(hostsDeployment)?.name ??
    snapshot.identityConfig?.deployment.name ??
    "Opensteer";
  if (!connecting && !offerAgent && shown.length === 0 && adding === null) return null;
  return (
    <>
      {offerAgent || shown.length > 0 ? (
        <div className="add-device-cards">
          {offerAgent ? (
            <button className="add-device-card" onClick={() => setConnecting(true)} type="button">
              <Icon name="agents" />
              <span className="add-device-card__text">
                <span className="add-device-card__title">Connect an agent</span>
                <span className="add-device-card__detail">ChatGPT, Claude or any other agent.</span>
              </span>
            </button>
          ) : null}
          {shown.map((kind) => (
            <button
              className="add-device-card"
              key={kind}
              onClick={() => setAdding(kind)}
              type="button"
            >
              <Icon name={cards[kind].icon} />
              <span className="add-device-card__text">
                <span className="add-device-card__title">{cards[kind].title}</span>
                <span className="add-device-card__detail">{cards[kind].detail}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {/* Kept while open even once its card goes: adding the phone is what ends the card. */}
      {connecting ? (
        <ConnectAgentHere client={hostClient} onClose={() => setConnecting(false)} />
      ) : null}
      {adding && offerApps ? (
        <AddDeviceDialog
          homeName={homeName}
          initial={adding === "phone" ? "phone" : null}
          onClose={() => setAdding(null)}
        />
      ) : null}
    </>
  );
}

/** The signed-in devices, read once; null until read or when the read fails. */
function useSessions(read: boolean) {
  const { hostClient } = useShell();
  const [sessions, setSessions] = useState<readonly AuthSessionSummary[] | null>(null);
  useEffect(() => {
    if (!read) return;
    let active = true;
    void hostClient.rpc["sessions.list"]({})
      .then(unwrapRpcResult)
      .then(
        (data) => {
          if (active) setSessions(data.sessions);
        },
        () => undefined,
      );
    return () => {
      active = false;
    };
  }, [hostClient, read]);
  return sessions;
}
