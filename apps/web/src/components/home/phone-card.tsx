import { isPhoneMachine } from "@opensteer/client/computers";
import { unwrapRpcResult } from "@opensteer/client/host";
import type { AuthSessionSummary } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { useEffect, useState } from "react";
import { useDesktopPlaces } from "../../desktop/places-context.js";
import { useShell } from "../app-shell.js";
import { phoneOpenUrl, useNewPhoneSignIn } from "../first-run/phone-setup.js";
import { QrCode } from "../first-run/qr-code.js";
import { Icon } from "../icon.js";
import { useSignInInvitePending } from "../sign-in-invite.js";

const title = "Use Opensteer from your phone";

function key(deploymentId: string): string {
  return `opensteer.phone-card.v1:${deploymentId}`;
}

function dismissedHere(deploymentId: string): boolean {
  try {
    return localStorage.getItem(key(deploymentId)) === "dismissed";
  } catch {
    return false;
  }
}

function rememberDismissed(deploymentId: string): void {
  try {
    localStorage.setItem(key(deploymentId), "dismissed");
  } catch {
    // Without storage it may show again next time; nothing else depends on it.
  }
}

/**
 * Whether the card is for this window: it is read on a computer, not a phone, and no phone is
 * among this account's devices yet, as a Device or a signed-in app.
 */
export function phoneCardShown(input: {
  readonly machines: readonly Pick<MachineSummary, "kind" | "phoneDisplay">[];
  readonly sessions: readonly Pick<AuthSessionSummary, "form">[];
}): boolean {
  if (input.machines.some(isPhoneMachine)) return false;
  return !input.sessions.some((session) => session.form === "mobile");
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

/**
 * One quiet card on the New task page of a computer while this account has no phone: the same
 * code as Devices › Add device › Phone. It goes for good once dismissed, and by itself once a
 * phone signs in.
 */
export function PhoneCard() {
  const { deploymentAccess, hostClient, snapshot } = useShell();
  const places = useDesktopPlaces();
  const { deploymentId } = snapshot;
  const portal = snapshot.identityConfig?.portalOrigin ?? null;
  const signInProvider = (places?.snapshot ?? deploymentAccess)?.account.signInProvider ?? null;
  const link = portal && deploymentId ? phoneOpenUrl(portal, deploymentId, signInProvider) : null;
  const [dismissed, setDismissed] = useState(() =>
    deploymentId ? dismissedHere(deploymentId) : true,
  );
  // One prompt at a time: while this Mac's Opensteer is invited to sign in, this waits.
  const held = useSignInInvitePending();
  const candidate = link !== null && !dismissed && !held && !snapshot.machines.some(isPhoneMachine);
  const sessions = useSessions(candidate);
  const shown =
    candidate && sessions !== null && phoneCardShown({ machines: snapshot.machines, sessions });
  const newPhone = useNewPhoneSignIn(hostClient, shown);
  if (!shown || newPhone !== null || link === null || !deploymentId) return null;
  return (
    <section aria-labelledby="phone-card-title" className="phone-card" role="region">
      <QrCode label={title} value={link} />
      <div className="phone-card__text">
        <h2 className="phone-card__title" id="phone-card-title">
          {title}
        </h2>
        <p className="phone-card__body">Scan with your phone's camera, then sign in.</p>
      </div>
      <button
        aria-label="Dismiss"
        className="usage-notice__dismiss phone-card__dismiss"
        onClick={() => {
          rememberDismissed(deploymentId);
          setDismissed(true);
        }}
        title="Dismiss"
        type="button"
      >
        <Icon name="close" />
      </button>
    </section>
  );
}
