import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  unwrapRpcResult,
  type HostClient,
  type MessageOutboxReview,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useCompanyGated, useHostSelector } from "@opensteer/client/react";
import type { DeploymentAccessSnapshot } from "@opensteer/protocol/desktop";
import { shellPerson } from "../account/shell-person.js";
import {
  checkSignInOnce,
  forgetFirstTask,
  leaveToSignIn,
  signInStands,
} from "../account/sign-in-stands.js";
import { rememberSignedOutHere } from "../account/signed-out-here.js";
import {
  accountPortalAccountUrl,
  accountPortalSignInUrl,
  accountPortalSilentSignInUrl,
  leaveThroughAccountPortal,
  websiteSignInOrigin,
} from "../portal/account-portal.js";
import { agentsHomeOf } from "./agents-home.js";
import { BrandMark } from "./brand.js";
import type { GateHome } from "./connection-shell.js";
import {
  accountInitial,
  SetupAccountProvider,
  SetupFrame,
  type SetupAccount,
} from "./first-run/setup-frame.js";
import {
  BrowserSignOutDialog,
  clearLocalDraftsAndSetup,
  SignOutRequestProvider,
} from "./places/place-account.js";
import { ProviderButtons } from "./places/sign-in-screens.js";

/**
 * What this browser last knew of its Opensteer, so the screens shown before it answers (its
 * sign-in ended, or it can't be reached as the page opens) still name the account and the
 * computer. Signing out here forgets both.
 */
const accountEmailKey = "opensteer.account-email";
const agentsHomeKey = "opensteer.agents-home";

function recall(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function remember(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Without storage, those screens say "your account" and "your computer".
  }
}

function forget(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Nothing kept, nothing to forget.
  }
}

export function rememberedAccountEmail(): string | null {
  return recall(accountEmailKey);
}

type AgentsHome = ReturnType<typeof agentsHomeOf>;

function rememberedAgentsHome(): AgentsHome | null {
  try {
    const kept = JSON.parse(recall(agentsHomeKey) ?? "null") as Partial<AgentsHome> | null;
    return kept &&
      (kept.kind === "computer" || kept.kind === "server" || kept.kind === "cloud") &&
      (typeof kept.name === "string" || kept.name === null)
      ? { kind: kept.kind, name: kept.name }
      : null;
  } catch {
    return null;
  }
}

/** The agents' computer, once the Home has said what it is; null before. */
function knownAgentsHome(hostedHere: boolean) {
  return (snapshot: HostSnapshot) =>
    snapshot.identityConfig ? JSON.stringify(agentsHomeOf(snapshot, hostedHere)) : null;
}

/**
 * The person signed in to this Opensteer, as the app shows them: the desktop app's Account, or in
 * a browser the Account the website signed in with.
 */
export function useAppPerson(
  hostClient: HostClient,
  deploymentAccess: DeploymentAccessSnapshot | null,
  desktop: boolean,
) {
  const user = useHostSelector(hostClient, selectUser);
  const ownerProfile = useHostSelector(hostClient, selectOwnerProfile);
  const sessionSurface = useHostSelector(hostClient, selectSessionSurface);
  const account = deploymentAccess?.account ?? null;
  return useMemo(
    () => shellPerson({ user, ownerProfile, account, desktop, sessionSurface }),
    [account, desktop, ownerProfile, sessionSurface, user],
  );
}

/**
 * What the app knows of the computer its agents run on, and whose it is, for the whole-window
 * screen when it can't be reached. Read as one value, so the app redraws only when it changes.
 */
export function useGateHome(input: {
  readonly hostClient: HostClient;
  readonly desktop: boolean;
  readonly hostedHere: boolean;
}): GateHome {
  const { desktop, hostedHere } = input;
  const facts = useHostSelector(input.hostClient, knownAgentsHome(hostedHere));
  return useMemo(() => {
    // A browser opened before its Opensteer answers says what it knew last time.
    const { kind, name } = (facts ? (JSON.parse(facts) as AgentsHome) : null) ??
      (desktop ? null : rememberedAgentsHome()) ?? { kind: "computer", name: null };
    return { kind, name, helpInPlace: !desktop };
  }, [desktop, facts]);
}

/**
 * The browser's own account: who is signed in, shown at the foot of every screen before the
 * workspace with the Account's page beside it, and the one way to sign this browser out. Signing
 * out ends this browser's session with Opensteer, then the website's, which lands on its Welcome;
 * an Opensteer without a website shows its own signed-out screen. Nothing else signs out: not the
 * agents, not the phone, not the computers.
 */
export function BrowserAccount({
  children,
  hostClient,
  leaving,
}: {
  readonly children: ReactNode;
  readonly hostClient: HostClient;
  /** What shows from the moment the person confirms until the browser has left. */
  readonly leaving: ReactNode;
}) {
  const session = useHostSelector(hostClient, selectSession);
  const portalOrigin = useHostSelector(hostClient, selectPortalOrigin);
  const where = useHostSelector(hostClient, selectWhere);
  const home = useHostSelector(hostClient, knownAgentsHome(false));
  const person = useAppPerson(hostClient, null, false);
  const email = person?.email ?? null;
  const [phase, setPhase] = useState<"idle" | "asking" | "failed" | "leaving">("idle");
  // A Home that waits for its company says who is signed in to nobody, and still signs out.
  const gated = useCompanyGated(hostClient.connection);
  const signedIn = session === "authenticated" || gated;
  const request = useCallback(() => setPhase("asking"), []);
  useEffect(() => {
    if (email) remember(accountEmailKey, email);
  }, [email]);
  useEffect(() => {
    if (home) remember(agentsHomeKey, home);
  }, [home]);
  const account = useMemo<SetupAccount | null>(
    () =>
      email
        ? {
            email,
            onSwitch: null,
            accountHref: portalOrigin ? accountPortalAccountUrl(portalOrigin) : null,
          }
        : null,
    [email, portalOrigin],
  );
  if (phase === "leaving") return leaving;
  const signOut = (review: MessageOutboxReview | null) => {
    setPhase("leaving");
    void endThisBrowsersSession(hostClient, review).then(
      () => {
        // A browser the website opened leaves through it, which ends its website sign-in too;
        // one at this Opensteer's own address is simply asked to sign in here again.
        const website = websiteSignInOrigin({ portalOrigin });
        if (website) leaveThroughAccountPortal(website);
        else setPhase("idle");
      },
      () => setPhase("failed"),
    );
  };
  return (
    <SetupAccountProvider value={account}>
      <SignOutRequestProvider value={signedIn ? request : null}>
        {children}
        {signedIn && (phase === "asking" || phase === "failed") ? (
          <BrowserSignOutDialog
            failed={phase === "failed"}
            hostClient={hostClient}
            onClose={() => setPhase("idle")}
            onConfirm={signOut}
            where={gated ? null : where}
          />
        ) : null}
      </SignOutRequestProvider>
    </SetupAccountProvider>
  );
}

/** Ends only this browser's session, then forgets what this browser kept for the person. */
async function endThisBrowsersSession(
  hostClient: HostClient,
  review: MessageOutboxReview | null,
): Promise<void> {
  unwrapRpcResult(await hostClient.rpc["auth.signOut"]({}));
  forget(accountEmailKey);
  forget(agentsHomeKey);
  rememberSignedOutHere();
  await clearLocalDraftsAndSetup(review);
}

/**
 * This browser's session with an Opensteer the website opens has ended (it expired, or was signed
 * out elsewhere). Signing in again goes through the website with the person's provider, and the
 * website opens this Opensteer again. Where nobody ended it, and Opensteer only switched to
 * another computer, the website does that at once, with nothing to press.
 */
export function SignInAgain({
  agent,
  leaving,
  opening,
  portalOrigin,
}: {
  /** A request can also be reviewed in the app, without signing this browser in. */
  readonly agent?: (onSignIn: () => void, checking: boolean) => ReactNode;
  /** What shows while the website signs this browser in. */
  readonly leaving: ReactNode;
  /** What shows until it is known who does it. */
  readonly opening: ReactNode;
  readonly portalOrigin: string;
}) {
  const [email] = useState(rememberedAccountEmail);
  const [choice, setChoice] = useState<"initial" | "checking" | "providers">("initial");
  const [going, setGoing] = useState(false);
  const [stands] = useState(signInStands);
  const [standing, setStanding] = useState<Awaited<typeof stands>>();
  useEffect(() => {
    let shown = true;
    void stands.then((now) => {
      if (!shown) return;
      if (now === "ended") forgetFirstTask();
      setStanding(now);
      if (now === "leaves") leaveToSignIn(accountPortalSilentSignInUrl(portalOrigin));
    });
    return () => {
      shown = false;
    };
  }, [portalOrigin, stands]);
  if (!standing) return opening;
  if (standing === "leaves") return leaving;
  if (standing === "moved" && choice !== "providers")
    return (
      <SetupFrame
        account={false}
        art={<BrandMark large />}
        description="You’re still signed in. Continue to open it there."
        title="Opensteer moved to another computer"
      >
        <button
          className="btn btn--primary setup-frame__here"
          onClick={() => {
            setStanding("leaves");
            leaveToSignIn(accountPortalSilentSignInUrl(portalOrigin));
          }}
          type="button"
        >
          Continue
        </button>
        <p className="setup-frame__note">
          <button className="link-btn" onClick={() => setChoice("providers")} type="button">
            Sign in another way
          </button>
        </p>
      </SetupFrame>
    );
  if (agent && choice !== "providers")
    return agent(() => {
      // Opensteer may have moved while this page waited for the person.
      setChoice("checking");
      void checkSignInOnce().then((stands) => {
        setStanding(stands ? "moved" : stands === false ? "ended" : "unsure");
        setChoice(stands ? "initial" : "providers");
      });
    }, choice === "checking");
  const ended = standing === "ended" ? "Your sign-in in this browser ended. " : "";
  const again = email || standing === "moved";
  return (
    <SetupFrame
      account={false}
      art={
        email ? (
          <span className="account-avatar account-avatar--large">{accountInitial(email)}</span>
        ) : null
      }
      description={
        email ? (
          <>
            {ended}Use <span className="onboarding__address">{email}</span> to pick up where you
            left off.
          </>
        ) : again ? (
          `${ended}Sign in to pick up where you left off.`
        ) : (
          "Sign in to open this Opensteer."
        )
      }
      title={again ? "Sign in again" : "Sign in"}
    >
      <ProviderButtons
        disabled={going}
        onChoose={(provider) => {
          forgetFirstTask();
          setGoing(true);
          leaveToSignIn(accountPortalSignInUrl(portalOrigin, provider));
        }}
      />
      {again ? (
        <p className="setup-frame__note">Your agents kept running while you were away.</p>
      ) : null}
    </SetupFrame>
  );
}

const selectSession = (snapshot: HostSnapshot) => snapshot.session;
const selectPortalOrigin = (snapshot: HostSnapshot) =>
  snapshot.identityConfig?.portalOrigin ?? null;
const selectUser = (snapshot: HostSnapshot) => snapshot.user;
const selectOwnerProfile = (snapshot: HostSnapshot) => snapshot.ownerProfile;
const selectSessionSurface = (snapshot: HostSnapshot) => snapshot.sessionSurface;
/** "Alex's Mac mini", "your Cloud Computer": where the agents keep running. */
const selectWhere = (snapshot: HostSnapshot) => {
  const { kind, name } = agentsHomeOf(snapshot, false);
  return kind === "cloud" ? "your Cloud Computer" : (name ?? "your computer");
};
