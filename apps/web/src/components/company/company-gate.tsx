import { useCompanyGate, companyWords } from "@opensteer/client/company";
import {
  HomeAccountLinkClient,
  homeAccountLinkView,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { SetupFrame } from "../first-run/setup-frame.js";
import { Icon } from "../icon.js";
import { ErrorNotice } from "../onboarding-card.js";
import { canLinkAccount, homeAccountCourier } from "../settings/link-personal-account.js";
import { CompanyBrowserWait, CompanyFacts, openCompanyBrowser } from "./company-join.js";

/** For what a press answers with behind the footer: it scrolls into view as it appears, once. */
const bringIntoView = (node: HTMLElement | null) => node?.scrollIntoView({ block: "nearest" });

interface GateProps {
  readonly bridge: OpensteerDesktopBridge | null;
  readonly hostClient: HostClient;
  /** The computer this app runs on is the one that waits. */
  readonly ownComputer: boolean;
}

/**
 * A computer that waits for its company: one screen over everything, on every device, also when
 * the Home closed an open connection in the middle of work. What happened, who to ask, the one
 * way on, and signing out. The Home decides when it ends; this only asks.
 */
export default function CompanyGate({
  onSignOut,
  ...props
}: GateProps & { readonly onSignOut: (() => void) | null }) {
  const { bridge, hostClient } = props;
  const gate = useCompanyGate(hostClient, () => openCompanyBrowser(bridge));
  const { error, joined, start, starting, view, waiting } = gate;
  const account = useGateAccount({ ...props, onSignedIn: gate.cancel, refused: error !== null });
  const problem = account?.error ?? error;
  // It can take the place of whatever the person was doing, and each step replaces the last: the
  // keyboard goes to what it says now.
  const titleId = useId();
  useEffect(() => document.getElementById(titleId)?.focus(), [titleId, view.key]);
  const way = view.join && {
    busy: account?.working ?? starting,
    label: account?.signIn
      ? account.working
        ? "Signing in…"
        : "Sign in to Opensteer"
      : starting
        ? companyWords.opening
        : view.join.label,
    onPress: account?.signIn ?? (() => start(view.join!.server)),
  };
  return (
    <SetupFrame
      account="plain"
      art={
        joined ? (
          <span aria-hidden className="setup-spinner" />
        ) : (
          <Icon className="setup-art-icon" name={waiting ? "browser" : "lock"} />
        )
      }
      description={view.detail}
      footer={
        joined ? null : (
          <>
            {onSignOut ? (
              <button className="btn btn--ghost" onClick={onSignOut} type="button">
                Sign out…
              </button>
            ) : null}
            {way ? (
              <button
                aria-busy={way.busy}
                className="btn btn--primary"
                disabled={way.busy}
                onClick={way.onPress}
                type="button"
              >
                {way.label}
              </button>
            ) : null}
          </>
        )
      }
      stepKey={view.key}
      title={view.title}
      titleId={titleId}
    >
      <CompanyBrowserWait join={gate} />
      {view.facts ? <CompanyFacts facts={view.facts} /> : null}
      {problem ? (
        <div ref={bringIntoView}>
          <ErrorNotice message={problem} />
        </div>
      ) : null}
      {account?.where ? (
        <p className="setup-frame__note" ref={bringIntoView} role="status">
          {account.where}
        </p>
      ) : null}
      {joined || waiting ? null : (
        <p className="setup-frame__note">
          {view.help ? (
            <a href={view.help.url} rel="noreferrer" target="_blank">
              {view.help.label}
            </a>
          ) : (
            companyWords.askIt
          )}
        </p>
      )}
    </SetupFrame>
  );
}

const needsAccount = (link: HomeAccountLinkClient) =>
  homeAccountLinkView(link.getSnapshot()).action?.id === "link";

/**
 * What a person can do here once the Home refused to join and says of itself that it has no
 * Opensteer account: the same sign-in Settings has, which this screen stands in front of, or where
 * else it can be done. Null for any other refusal, and once it is signed in.
 */
function useGateAccount({
  bridge,
  hostClient,
  onSignedIn,
  ownComputer,
  refused,
}: GateProps & { readonly onSignedIn: () => void; readonly refused: boolean }) {
  const link = useMemo(() => new HomeAccountLinkClient(hostClient), [hostClient]);
  const {
    actionError: error,
    status,
    working,
  } = useSyncExternalStore(link.subscribe, link.getSnapshot);
  const [identity, setIdentity] = useState<HostSnapshot["identityConfig"]>(null);
  useEffect(() => {
    if (!refused) return;
    void link.refresh();
    // A page opened here knows nothing of this Opensteer yet.
    void hostClient.rpc["auth.config"]({}).then(
      (answer) => answer.ok && setIdentity(answer.data),
      () => undefined,
    );
  }, [hostClient, link, refused]);
  if (!refused || !identity || !needsAccount(link)) return null;
  const { deployment, exposure, portalOrigin } = identity;
  const name = deployment.name ?? "Opensteer";
  const from = { bridge, hostClient, name, ownComputer, portalOrigin };
  if (canLinkAccount(from))
    return {
      signIn: () =>
        void link.link(homeAccountCourier(from)).then(() => {
          if (!needsAccount(link)) onSignedIn();
        }),
      where: null,
      working,
      error,
    };
  return {
    signIn: null,
    where: !status?.accountIssuer
      ? "This Opensteer isn’t set up for Opensteer accounts. Ask your company’s IT how to go on."
      : exposure === "networked"
        ? "Open this Opensteer in the Opensteer app on your Mac and sign in there. Then join here."
        : "Open the Opensteer app on this computer and sign in there. Then join here.",
    working,
    error,
  };
}
