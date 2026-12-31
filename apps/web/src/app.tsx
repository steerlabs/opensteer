import { pageVisible, observePageVisibility } from "./page-visibility.js";
import { lazy, Suspense } from "react";
import { useEffect, useRef, useState } from "react";
import { BrowserRouter } from "react-router";
import { AppRoutes } from "./app-routes.js";
export { fetchPageFor } from "./app-routes.js";
import { loadTheRest } from "./components/later.js";
import {
  HostAccessOnboarding,
  PasswordRecovery,
  SetupAdmissionFailure,
} from "./components/onboarding.js";
import { ErrorNotice, OnboardingCard } from "./components/onboarding-card.js";
import { useSignOutRequest } from "./components/places/place-account.js";
import { BrandMark } from "./components/brand.js";
import type {
  DeploymentAccessSnapshot,
  DesktopDeploymentSummary,
  DesktopNotificationTarget,
  OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import {
  sameAppGateSnapshot,
  unwrapRpcResult,
  type HostClient,
  type InitialOwnerClaimInput,
  type PasswordSignInInput,
} from "@opensteer/client/host";
import { ScreenVisibility, useCompanyGated, useHostSnapshot } from "@opensteer/client/react";
import { useConnectionGate, useConnectionInterrupted } from "./components/connection-shell.js";
import { authorizationErrorScreen, consumeOAuthErrorQuery } from "./account/auth-error-query.js";
import { NativeOAuthConsent, useNativeOAuthQuery } from "./account/native-oauth-consent.js";
import { startHostOidcSignIn } from "./account/host-oidc.js";
export { startHostOidcSignIn } from "./account/host-oidc.js";
import { SetupOpening } from "./components/first-run/setup-opening.js";
import { setupPath } from "./components/workspace/navigation.js";
import { PopUpProvider } from "./components/pop-up.js";
import { outcomeWords, runAction } from "./components/use-action.js";
import { sessionEndedHere, shouldAutoStartOidc } from "./account/auto-oidc.js";
import { agentSignInTarget, forgetFirstTask, leaveToSignIn } from "./account/sign-in-stands.js";
import {
  forgetSignedOutHere,
  rememberSignedOutHere,
  signedOutHere,
} from "./account/signed-out-here.js";
import { PluginSignInCompletion } from "./components/plugin-sign-in-completion.js";
import {
  pluginAuthorizationCompletionPath,
  subscribePluginSignInReturns,
} from "./integrations/plugin-sign-in-surface.js";
import { UnreachableHomeLine } from "./components/asleep-moment.js";
import { CompanyGate } from "./components/company/company-lazy.js";
import { BrowserAccount, SignInAgain, useGateHome } from "./components/browser-account.js";
import { websiteSignInOrigin } from "./portal/account-portal.js";

const McpAuthorization = lazy(() =>
  import("./components/mcp-authorization.js").then((module) => ({
    default: module.McpAuthorization,
  })),
);

const McpAuthorizationLaunch = lazy(() =>
  import("./components/mcp-authorization.js").then((module) => ({
    default: module.McpAuthorizationLaunch,
  })),
);

/** Long enough for the first page to have read what it shows. */
const restAfterMs = 1_000;

const autoOidcAttemptKey = "opensteer.oidc.auto-attempt";
const autoOidcAttemptWindowMs = 2 * 60 * 1_000;

type AppProps = Parameters<typeof AppScreens>[0];

/**
 * The app for one Opensteer. In a browser it also keeps the browser's own account: who is signed
 * in, and signing this browser out; the desktop app keeps its Account itself.
 */
export function App(props: AppProps) {
  if (props.desktopBridge) return <AppScreens {...props} />;
  return (
    <BrowserAccount hostClient={props.hostClient} leaving={<Splash detail="Signing out…" quiet />}>
      <AppScreens {...props} />
    </BrowserAccount>
  );
}

const screenVisibility = { visible: pageVisible, subscribe: observePageVisibility };

function AppScreens({
  mcpAuthorizationRequestId = null,
  onMcpAuthorizationClosed,
  deploymentAccess = null,
  desktopBridge = null,
  desktopDeployment = null,
  hostClient,
  onNotificationTargetOpened,
  notificationTarget = null,
  onSetupOpened,
  openSetup = false,
}: {
  readonly mcpAuthorizationRequestId?: string | null;
  readonly onMcpAuthorizationClosed?: (() => void) | undefined;
  /** The Desktop's single guarded access snapshot, or null in a browser. */
  readonly deploymentAccess?: DeploymentAccessSnapshot | null;
  readonly desktopBridge?: OpensteerDesktopBridge | null;
  readonly desktopDeployment?: DesktopDeploymentSummary | null;
  readonly hostClient: HostClient;
  readonly onNotificationTargetOpened?: (() => void) | undefined;
  /**
   * The Desktop notification that was clicked, already known to belong to this
   * Deployment. It survives the sign-in screens below, which render instead of
   * the app until this person is authenticated.
   */
  readonly notificationTarget?: DesktopNotificationTarget | null;
  /** Told once setup has taken over the window, so it is not opened again. */
  readonly onSetupOpened?: (() => void) | undefined;
  /** This computer was set up in this window, so setup continues as the app opens. */
  readonly openSetup?: boolean;
}) {
  const { snapshot } = useHostSnapshot(hostClient, sameAppGateSnapshot);
  useEffect(
    () => (desktopBridge ? subscribePluginSignInReturns(desktopBridge, hostClient) : undefined),
    [desktopBridge, hostClient],
  );
  // Signed in, with the first page on screen: now what it left out, before anybody asks for it.
  const signedIn = snapshot.session === "authenticated";
  useEffect(() => {
    if (!signedIn) return;
    const start = setTimeout(() => void loadTheRest(), restAfterMs);
    return () => clearTimeout(start);
  }, [signedIn]);
  const [onboardingError, setOnboardingError] = useState<string | null>(null);
  const [onboardingPending, setOnboardingPending] = useState(false);
  const autoOidcStarted = useRef(false);
  const [autoOidcSuppressed, setAutoOidcSuppressed] = useState(hasRecentAutoOidcAttempt);
  // Captured once, during the first render, so the code leaves the URL before
  // anything can paint it or persist it in history.
  const [setupToken] = useState(takeSetupToken);
  // Setup carries on into the app it just set up. The address is chosen before
  // the router first reads it, so Home never mounts underneath setup and a
  // notification the window was opened for still wins.
  useState(() => {
    if (openSetup && window.location.pathname === "/" && notificationTarget === null) {
      window.history.replaceState(window.history.state, "", setupPath + window.location.search);
    }
  });
  // Setup stays on screen through the session and settings waits below, and
  // hands back only once the app it continues into can draw.
  const [continuingSetup, setContinuingSetup] = useState(openSetup);
  // The Host writes this person's settings (the agent's home folder) on first sign-in: settings
  // read and still absent are that first-run moment. Settings not read yet are only unknown, and
  // the workspace mounts on the shell with its settings-dependent parts in their neutral state.
  const settingsAbsent =
    snapshot.loadedResources.includes("settings") && snapshot.personalSettings === null;
  const shellReady = snapshot.session === "authenticated" && !settingsAbsent;
  useEffect(() => {
    if (!continuingSetup || !shellReady) return;
    setContinuingSetup(false);
    onSetupOpened?.();
  }, [continuingSetup, onSetupOpened, shellReady]);
  // Until this Opensteer has answered, its connection is the one thing said:
  // setup's own opening screen while setup continues and nothing is wrong.
  // Only whether it's interrupted: the app never redraws for every connection publish.
  const interrupted = useConnectionInterrupted(hostClient.connection);
  const requestSignOut = useSignOutRequest();
  const gateHome = useGateHome({
    hostClient,
    desktop: desktopBridge !== null,
    hostedHere: desktopDeployment?.onThisComputer === true,
  });
  const appGate = useConnectionGate(hostClient.connection, {
    scope: "app",
    ready: snapshot.session !== "checking" && !interrupted,
    // Signing out, where this app can: the one dialog the window keeps.
    secondary: requestSignOut ? { label: "Sign out…", onPress: requestSignOut } : null,
    // The Home this window last reached, read only if the gate says it can't be reached.
    unreachableAside: (
      <UnreachableHomeLine
        desktopBridge={desktopBridge}
        home={() => {
          const identity = snapshot.identityConfig;
          return identity && snapshot.deploymentId
            ? {
                exposure: identity.exposure,
                deploymentId: snapshot.deploymentId,
                hostedHere: false,
                portalOrigin: identity.portalOrigin,
              }
            : null;
        }}
      />
    ),
    onSignIn: () => void hostClient.refresh().catch(() => undefined),
    home: gateHome,
  });
  const gate = continuingSetup && !interrupted ? null : appGate;
  // The Home waits for its company: its screen takes the window, whatever was open in it.
  const companyGated = useCompanyGated(hostClient.connection);
  const [recoveryToken] = useState(takeRecoveryToken);
  const nativeOAuthQuery = useNativeOAuthQuery();
  const [authorizationError, setAuthorizationError] = useState(() =>
    consumeOAuthErrorQuery(window.location, (url) => window.history.replaceState(null, "", url)),
  );
  const [setupAdmission, setSetupAdmission] = useState<
    "absent" | "admitted" | "exchanging" | "rejected"
  >(setupToken ? "exchanging" : "absent");
  const [setupExchangeAttempt, setSetupExchangeAttempt] = useState(0);
  const [setupExchangeError, setSetupExchangeError] = useState<string | null>(null);
  const recoveryRoute = window.location.pathname === "/recover";
  // Whether this page has been signed in: a session the Home ends under it stays signed out.
  const wasSignedIn = useRef(false);
  const login = useRef(false);
  useEffect(() => {
    if (desktopBridge) return;
    if (snapshot.session === "authentication-required") {
      login.current = true;
      if (document.documentElement.dataset.customInterface) window.location.reload();
    } else if (
      login.current &&
      snapshot.session === "authenticated" &&
      !nativeOAuthQuery &&
      !recoveryRoute
    ) {
      login.current = false;
      window.location.reload();
    }
  }, [snapshot.session, desktopBridge, nativeOAuthQuery, recoveryRoute]);
  if (snapshot.session === "authenticated") wasSignedIn.current = true;
  const endedHere = sessionEndedHere(wasSignedIn.current, snapshot.session);
  useEffect(() => {
    if (endedHere) rememberSignedOutHere();
    else if (
      !desktopBridge &&
      snapshot.session === "authentication-required" &&
      (!websiteSignInOrigin(snapshot.identityConfig) ||
        snapshot.identityConfig?.localPasswordEnabled)
    )
      forgetFirstTask();
  }, [endedHere, desktopBridge, snapshot.session, snapshot.identityConfig]);
  // The agent's page owns this choice, including whether the website can sign in by itself.
  const launchAgent =
    snapshot.session === "authentication-required" &&
    snapshot.identityConfig?.setupState === "complete" &&
    desktopBridge === null &&
    nativeOAuthQuery === null &&
    window.location.pathname === "/mcp-authorization";
  const autoOidcProvider =
    !launchAgent &&
    snapshot.session === "authentication-required" &&
    snapshot.identityConfig &&
    shouldAutoStartOidc(snapshot.identityConfig, {
      desktop: desktopBridge !== null,
      hasAuthorizationError: authorizationError !== null,
      hasNativeOAuthQuery: nativeOAuthQuery !== null,
      recentAttempt: autoOidcSuppressed,
      setupInProgress: setupAdmission !== "absent",
      signedOut: endedHere || signedOutHere(),
    })
      ? snapshot.identityConfig.oidcProviders[0]
      : undefined;

  useEffect(() => {
    if (!setupToken) return;
    let cancelled = false;
    setSetupAdmission("exchanging");
    setSetupExchangeError(null);
    // Before sign-in there is no session to be unready: these go straight out.
    void runAction(null, {
      label: "check this setup link",
      done: "checked",
      happened: "this setup link was checked",
      execute: async () =>
        unwrapRpcResult(await hostClient.rpc["auth.setup.exchange"]({ token: setupToken.trim() })),
    }).then((outcome) => {
      if (cancelled) return;
      if (outcome.kind === "confirmed") {
        setSetupAdmission("admitted");
        return;
      }
      setSetupExchangeError(outcomeWords(outcome));
      setSetupAdmission("rejected");
    });
    return () => {
      cancelled = true;
    };
  }, [hostClient, setupExchangeAttempt, setupToken]);

  useEffect(() => {
    if (snapshot.session !== "authenticated") return;
    forgetSignedOutHere();
    autoOidcStarted.current = false;
    if (clearAutoOidcAttempt()) setAutoOidcSuppressed(false);
  }, [snapshot.session]);

  useEffect(() => {
    if (!autoOidcProvider || autoOidcStarted.current) return;
    autoOidcStarted.current = true;
    if (!recordAutoOidcAttempt()) {
      setAutoOidcSuppressed(true);
      return;
    }
    void startOidc(autoOidcProvider.id, true);
  }, [autoOidcProvider]);

  async function signIn(input: PasswordSignInInput) {
    setOnboardingError(null);
    setOnboardingPending(true);
    const outcome = await runAction(null, {
      label: "sign in",
      done: "signed in",
      happened: "you were signed in",
      execute: async () => {
        const { redirectUrl } = unwrapRpcResult(
          await hostClient.rpc["auth.password.signIn"]({
            email: input.email.trim(),
            ...(nativeOAuthQuery ? { oauthQuery: nativeOAuthQuery } : {}),
            password: input.password,
          }),
        );
        if (redirectUrl) window.location.assign(redirectUrl);
        else await hostClient.refresh();
      },
    });
    setOnboardingPending(false);
    const words = outcomeWords(outcome);
    if (words)
      setOnboardingError(
        nativeOAuthQuery
          ? `${words} You can close this browser and start sign-in again in the Opensteer app.`
          : words,
      );
  }

  async function claimInitialOwner(input: InitialOwnerClaimInput) {
    setOnboardingError(null);
    setOnboardingPending(true);
    const outcome = await runAction(null, {
      label: "create this account",
      done: "created",
      happened: "this account was created",
      execute: async () => {
        unwrapRpcResult(
          await hostClient.rpc["auth.setup.claim"]({
            email: input.email.trim(),
            kind: "password",
            password: input.password,
          }),
        );
        await hostClient.refresh();
      },
    });
    setOnboardingPending(false);
    setOnboardingError(outcomeWords(outcome));
  }

  async function admitInitialOwner(token: string) {
    setSetupExchangeError(null);
    unwrapRpcResult(await hostClient.rpc["auth.setup.exchange"]({ token: token.trim() }));
    setSetupAdmission("admitted");
  }

  async function startOidc(providerId: string, automatic = false, chooseAccount = false) {
    setOnboardingError(null);
    setOnboardingPending(true);
    const outcome = await runAction(null, {
      label: "sign in",
      done: "signed in",
      happened: "you were signed in",
      execute: () =>
        startHostOidcSignIn({
          ...(chooseAccount ? { chooseAccount: true } : {}),
          desktopBridge,
          deploymentId: desktopDeployment?.id ?? null,
          hostClient,
          navigate: launchAgent ? leaveToSignIn : (url) => window.location.assign(url),
          oauthQuery: nativeOAuthQuery,
          providerId,
        }),
    });
    if (outcome.kind === "confirmed") {
      if (!outcome.value) setOnboardingPending(false);
      return;
    }
    if (automatic) {
      recordAutoOidcAttempt();
      setAutoOidcSuppressed(true);
    }
    setOnboardingError(outcomeWords(outcome));
    setOnboardingPending(false);
  }

  // An authorization that failed before anyone could act on it. It reports
  // itself ahead of every other screen, including the ones that wait on the
  // Host, because the reason only exists in the URL this render just consumed.
  if (authorizationError) {
    const screen = authorizationErrorScreen(authorizationError);
    const ownerProvider = snapshot.identityConfig?.oidcProviders[0];
    return (
      <OnboardingCard
        description={
          screen.action === "sign-in-as-owner"
            ? "The Opensteer account signed in to this browser doesn’t own this Opensteer."
            : "Go back to the Opensteer app you were signing in from and start again."
        }
        eyebrow="Authorization"
        footnote={`Error code: ${authorizationError.error}`}
        title={screen.title}
        titleId="authorization-error-heading"
      >
        <ErrorNotice message={onboardingError ?? screen.message} />
        <div className="onboarding__actions">
          {screen.action === "sign-in-as-owner" ? (
            // The same Account session would be refused again: ask the Account who signs in.
            <button
              className="btn btn--primary onboarding__primary"
              disabled={!ownerProvider || onboardingPending}
              onClick={() => {
                if (ownerProvider) void startOidc(ownerProvider.id, false, true);
              }}
              type="button"
            >
              Sign in as its owner
            </button>
          ) : (
            <button
              className="btn btn--primary onboarding__primary"
              onClick={() => setAuthorizationError(null)}
              type="button"
            >
              Continue
            </button>
          )}
        </div>
      </OnboardingCard>
    );
  }

  if (recoveryRoute) {
    return (
      <PasswordRecovery
        onReset={async (token, newPassword) => {
          unwrapRpcResult(await hostClient.rpc["auth.password.recover"]({ newPassword, token }));
          window.location.replace("/");
        }}
        token={recoveryToken}
      />
    );
  }

  if (companyGated)
    return (
      <Suspense fallback={null}>
        <CompanyGate
          bridge={desktopBridge}
          hostClient={hostClient}
          onSignOut={requestSignOut}
          ownComputer={desktopDeployment?.onThisComputer === true}
        />
      </Suspense>
    );

  if (snapshot.session === "authentication-required") {
    if (!snapshot.identityConfig) {
      return <Splash detail="Opensteer couldn’t load its sign-in. Reload to try again." />;
    }
    // A setup code is still being exchanged, so hold the screen rather than
    // flashing a sign-in form that is about to become a claim form.
    if (
      setupToken &&
      setupAdmission === "exchanging" &&
      snapshot.identityConfig.setupState === "required"
    ) {
      return <Splash detail="Getting Opensteer ready…" quiet />;
    }
    if (
      setupToken &&
      setupAdmission === "rejected" &&
      snapshot.identityConfig.setupState === "required"
    ) {
      return (
        <SetupAdmissionFailure
          error={setupExchangeError ?? "The setup link could not be validated."}
          onRetry={() => setSetupExchangeAttempt((attempt) => attempt + 1)}
        />
      );
    }
    if (autoOidcProvider) {
      // The browser is already on its way to the provider. Nothing here is
      // actionable, so the screen stays quiet rather than flashing a form.
      return <Splash detail="Signing you in…" quiet />;
    }
    // A browser the website opened this Opensteer in (at its Connect address) signs in again the
    // same way, through the website. A page at this Opensteer's own address signs in here, with
    // its own sign-in: the website would only send it back.
    const portalOrigin = websiteSignInOrigin(snapshot.identityConfig);
    if (launchAgent) {
      const target = agentSignInTarget();
      const launch = (onSignIn?: () => void, checking = false) => (
        <Suspense fallback={<p>Opening agent connection…</p>}>
          <McpAuthorizationLaunch
            requestId={target?.requestId ?? null}
            deploymentId={target?.deploymentId ?? null}
            onSignIn={onSignIn}
            pending={onboardingPending || checking}
            error={onboardingError}
          />
        </Suspense>
      );
      const { homeKind, machineOwner, oidcProviders } = snapshot.identityConfig;
      const cloud = homeKind === "cloud-computer" || (!homeKind && !machineOwner);
      if (!target || !cloud) return launch();
      if (portalOrigin)
        return (
          <SignInAgain
            agent={launch}
            leaving={<Splash detail="Signing you in…" quiet />}
            opening={<Splash detail="Getting Opensteer ready…" quiet />}
            portalOrigin={portalOrigin}
          />
        );
      // At its own address a Cloud Computer signs in through its managed account provider.
      const provider = oidcProviders[0];
      return launch(provider ? () => void startOidc(provider.id) : undefined);
    }
    if (
      portalOrigin &&
      desktopBridge === null &&
      nativeOAuthQuery === null &&
      snapshot.identityConfig.setupState === "complete" &&
      !snapshot.identityConfig.localPasswordEnabled
    )
      return (
        <SignInAgain
          leaving={<Splash detail="Signing you in…" quiet />}
          opening={<Splash detail="Getting Opensteer ready…" quiet />}
          portalOrigin={portalOrigin}
        />
      );
    return (
      <HostAccessOnboarding
        admitted={setupAdmission === "admitted"}
        config={snapshot.identityConfig}
        error={onboardingError}
        onAdmit={admitInitialOwner}
        onClaim={claimInitialOwner}
        onOidc={startOidc}
        onSignIn={signIn}
        pending={onboardingPending}
      />
    );
  }

  if (snapshot.session === "checking") {
    return gate ?? <SetupOpening deployment={desktopDeployment} />;
  }

  if (nativeOAuthQuery)
    return <NativeOAuthConsent oauthQuery={nativeOAuthQuery} rpc={hostClient.rpc} />;

  // This tab is opened before an attempt exists so the browser sees the open
  // as part of the person's click. The provider return reloads the same route
  // with only the opaque durable-attempt id in its query.
  if (mcpAuthorizationRequestId || window.location.pathname === "/mcp-authorization")
    return (
      <Suspense fallback={<p role="status">Loading connection request…</p>}>
        <McpAuthorization
          client={hostClient}
          requestId={
            mcpAuthorizationRequestId ?? new URLSearchParams(window.location.search).get("request")
          }
          onClose={onMcpAuthorizationClosed}
          // Approved here for a sign-in another browser started: once the agent finishes
          // signing in there, its page in Settings is where this app goes next.
          onConnected={(connectionId) => {
            const path = `/settings/external-agents/${encodeURIComponent(connectionId)}`;
            if (!onMcpAuthorizationClosed) return window.location.assign(path);
            window.history.replaceState(null, "", path);
            onMcpAuthorizationClosed();
          }}
        />
      </Suspense>
    );

  if (window.location.pathname === pluginAuthorizationCompletionPath) {
    return (
      <PluginSignInCompletion
        client={hostClient}
        integrationAttempt={new URLSearchParams(window.location.search).get("integrationAttempt")}
      />
    );
  }

  // Setup goes on into an app whose agent's home is written. Anybody else keeps the app they see:
  // on a new Cloud Computer the settings are found absent after it is on screen.
  if (settingsAbsent && continuingSetup)
    return interrupted ? gate : <SetupOpening deployment={desktopDeployment} />;

  return (
    <ScreenVisibility value={screenVisibility}>
      <PopUpProvider>
        <BrowserRouter>
          <AppRoutes
            deploymentAccess={deploymentAccess}
            desktopBridge={desktopBridge}
            desktopDeployment={desktopDeployment}
            hostClient={hostClient}
            onNotificationTargetOpened={onNotificationTargetOpened}
            notificationTarget={notificationTarget}
          />
        </BrowserRouter>
      </PopUpProvider>
    </ScreenVisibility>
  );
}

/**
 * The boot and hand-off screen. `quiet` is for the moments that are a redirect
 * rather than a wait — an automatic OIDC start, a setup code being exchanged —
 * where the screen should stay out of the way if it is about to be replaced,
 * and still explain itself if it is not.
 */
function Splash({
  children,
  detail,
  quiet = false,
}: {
  children?: React.ReactNode;
  detail: string;
  quiet?: boolean;
}) {
  return (
    <main className={quiet ? "splash splash--quiet" : "splash"}>
      <div className="splash__inner">
        <BrandMark large />
        <p className="splash__detail">{detail}</p>
        {children}
      </div>
    </main>
  );
}

function hasRecentAutoOidcAttempt(): boolean {
  try {
    const stored = window.sessionStorage.getItem(autoOidcAttemptKey);
    if (stored === null) return false;
    const attemptedAt = Number(stored);
    const age = Date.now() - attemptedAt;
    return Number.isFinite(attemptedAt) && age >= 0 && age < autoOidcAttemptWindowMs;
  } catch {
    return true;
  }
}

function recordAutoOidcAttempt(): boolean {
  try {
    window.sessionStorage.setItem(autoOidcAttemptKey, String(Date.now()));
    return true;
  } catch {
    return false;
  }
}

function clearAutoOidcAttempt(): boolean {
  try {
    window.sessionStorage.removeItem(autoOidcAttemptKey);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads the first-owner code out of the opening URL and removes it from history
 * in the same turn.
 *
 * A Host reachable only from its own machine opens the browser on this URL so
 * nobody has to carry the code by hand. It rides in the fragment, which is never
 * transmitted with the request, and is replaced immediately so it does not
 * survive in the address bar, session history, or a shared screenshot.
 */
function takeSetupToken(): string | null {
  if (window.location.pathname !== "/setup") return null;
  const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
  window.history.replaceState(null, "", "/");
  return token && token.length >= 16 ? token : null;
}

/** Password-recovery secrets receive the same fragment-only treatment as setup codes. */
function takeRecoveryToken(): string | null {
  if (window.location.pathname !== "/recover") return null;
  const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
  window.history.replaceState(null, "", "/recover");
  return token && /^olpr_[A-Za-z0-9_-]{43}$/u.test(token) ? token : null;
}
