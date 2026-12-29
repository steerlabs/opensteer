import { useWebAnswer } from "./answer-place.js";
import { agentAskAnswers, chromeSignInQuestion, requestDecision } from "@opensteer/client/host";
import {
  useSkippedChromeSignIn,
  useHostSelector,
  useTab,
  useTabIcon,
} from "@opensteer/client/react";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { BrowserSourceId } from "@opensteer/core";
import {
  browserSignInProblemClearsInChrome,
  browserSignInProblemMessage,
  browserSiteLabel,
  browserSitePreferredSource,
  browserSourceLastSeenText,
  browserSourceReconnectReasonText,
  chromeSignInAvailability,
  mutationIdempotencyKey,
  unwrapRpcResult,
  type BrowserFavicon,
  type ChromeSignInAvailability,
  type ChromeSignInChoice,
  type HostClient,
  type HostSnapshot,
  type RequestView,
} from "@opensteer/client/host";
import {
  BrowserSignInRequestResponseSchema,
  type BrowserSignInOutcome,
  type BrowserSourceInspection,
} from "@opensteer/protocol/browser-sources";
import { outcomeWords, runAction } from "./use-action.js";
import { ActionNote } from "./action-rows.js";
import { useShell } from "./app-shell.js";
import type { ChromeConnectEnvironment } from "./chrome/chrome-environment.js";
import { ConnectChrome } from "./chrome/connect-chrome.js";
import { useChromeInspection } from "./chrome/use-chrome-inspection.js";
import { useShellChromeEnvironment } from "./chrome/use-shell-chrome-environment.js";
import { Icon } from "./icon.js";
import { SiteMark } from "./site-mark.js";
import { InlineFailure } from "./notice.js";

export type BrowserSignInRequestClient = Pick<HostClient, "connection" | "dispatch" | "rpc">;

export function ThreadBrowserSignInAction({
  disabled,
  request,
}: {
  readonly disabled: boolean;
  readonly request: RequestView;
}) {
  const { hostClient } = useShell();
  const environment = useShellChromeEnvironment();
  const payload = request.payload.kind === "browser.sign-in" ? request.payload : null;
  const sessionId = payload?.sessionId ?? null;
  // The stable shell leaves browser sessions out; the profile signing in is read live.
  const selectProfileName = useCallback(
    (snapshot: HostSnapshot) => {
      const session = snapshot.browserSessions.find(({ id }) => id === sessionId);
      return session?.profileId
        ? (snapshot.browserProfiles.find(({ id }) => id === session.profileId)?.name ?? null)
        : null;
    },
    [sessionId],
  );
  const profileName = useHostSelector(hostClient, selectProfileName);
  // The page the agent is signing in on shows its own icon at the head of the card.
  const tab = useTab(hostClient, payload?.tabId ?? null);
  const favicon = useTabIcon(hostClient, tab?.tabId ?? null, tab?.iconRef ?? null);
  return (
    <BrowserSignInRequestBody
      client={hostClient}
      disabled={disabled}
      environment={environment}
      favicon={favicon}
      key={JSON.stringify([request.id, request.reviewedRevision])}
      profileName={profileName}
      request={request}
    />
  );
}

/** An Allow the Host answered with a problem, pinned to the Chrome the person chose. */
interface AllowedSignIn {
  readonly outcome: BrowserSignInOutcome;
  readonly sourceId: BrowserSourceId;
}

type Decision = "allow" | "decline" | "skip";

/**
 * An agent wants one site signed in, in its live browser, with the person's
 * own Chrome sign-in. The card names the site, says in one line where the
 * sign-in comes from, and offers the one answer that moves things on: Allow
 * when that Chrome is connected; Reconnect or Sign in another way when it
 * isn't. After an Allow the card never picks a Chrome by itself: it retries
 * only the Chrome the person allowed, once, when that Chrome turns signed in,
 * and only while the site is still allowed. The person can always switch to
 * another Chrome instead.
 */
export function BrowserSignInRequestBody({
  client,
  disabled,
  environment,
  favicon = null,
  profileName,
  request,
}: {
  readonly client: BrowserSignInRequestClient;
  readonly disabled: boolean;
  readonly environment: ChromeConnectEnvironment;
  readonly favicon?: BrowserFavicon;
  readonly profileName: string | null;
  readonly request: RequestView;
}) {
  const payload = request.payload.kind === "browser.sign-in" ? request.payload : null;
  const site = payload?.site ?? null;
  const pending = request.status === "pending";
  const { error: checkError, inspection, refresh } = useChromeInspection(client, site, pending);
  const [chosenId, setChosenId] = useState<BrowserSourceId | null>(null);
  const [answer, setAnswer] = useState<Decision | null>(null);
  const [allowed, setAllowed] = useState<AllowedSignIn | null>(null);
  const [reconnecting, setReconnecting] = useState<ChromeSignInChoice | null>(null);
  // Set when the allowed Chrome turned signed in but the site is no longer
  // allowed with it: only the person's own Try again may allow it again.
  const [retryStopped, setRetryStopped] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The allowed Chrome's status in the last inspection, so a retry fires on
  // its change to `available` and never on a reading that merely repeats.
  const allowedStatus = useRef<string | undefined>(undefined);
  const latestInspection = useRef(inspection);
  latestInspection.current = inspection;
  const groupName = useId();
  // After a reconnect, the inspection read before it may still list the old
  // Chromes; nothing is allowed until one read after it arrives.
  const [reconnectedFrom, setReconnectedFrom] = useState<{
    readonly inspection: BrowserSourceInspection | null;
  } | null>(null);
  const awaitingFresh = reconnectedFrom !== null && reconnectedFrom.inspection === inspection;

  const availability: ChromeSignInAvailability | null = inspection
    ? chromeSignInAvailability(inspection, { offlineCounts: true })
    : null;
  const choices = inspection && availability ? signInChoices(inspection, availability) : [];
  const chosen =
    choices.find((choice) => choice.sourceId === chosenId) ??
    choices.find((choice) => choice.online) ??
    choices[0] ??
    null;
  // Pinned while the person stays with the Chrome they allowed and it is still
  // connected to Opensteer; choosing another Chrome lets it go.
  const pinned =
    allowed?.outcome.status === "problem" &&
    chosenId === allowed.sourceId &&
    (!inspection || inspection.candidates.some(({ sourceId }) => sourceId === allowed.sourceId))
      ? allowed
      : null;

  const delay = useWebAnswer(
    request,
    JSON.stringify(
      pinned ? [pinned.sourceId] : [availability?.kind, chosen?.sourceId, chosen?.online],
    ),
  );

  /** `guarded` sends a `retry`: the Host delivers only while the site is still allowed with `sourceId`. */
  const respond = (
    decision: Decision,
    sourceId: BrowserSourceId | null = null,
    guarded = false,
  ) => {
    const reviewed = delay.read();
    if (!reviewed || answer || disabled || !payload) return;
    if (decision === "allow" && !sourceId) return;
    setAnswer(decision);
    setError(null);
    void runAction(client, {
      label: "send your answer",
      done: "sent",
      happened: "your answer was sent",
      execute: () =>
        client.dispatch({
          decision:
            decision === "allow" && sourceId
              ? { decision: guarded ? "retry" : "allow", sourceId }
              : decision === "skip"
                ? { decision: "skip" }
                : { decision: "decline" },
          idempotencyKey: mutationIdempotencyKey(`browser-sign-in:${request.id}`),
          ...requestDecision(reviewed),
          type: "browser.sign-in.respond",
        }),
    })
      .then((outcome) => {
        if (outcome.kind !== "confirmed") {
          setError(outcomeWords(outcome));
          return;
        }
        const result = outcome.value;
        if (result.type !== "browser.sign-in.respond" || decision !== "allow") return;
        if (!result.outcome || !sourceId) return;
        allowedStatus.current = latestInspection.current?.candidates.find(
          (candidate) => candidate.sourceId === sourceId,
        )?.status;
        setChosenId(sourceId);
        // A removed site is never added back by a retry; only Try again may.
        setRetryStopped(
          result.outcome.status === "problem" && result.outcome.problem === "site-removed",
        );
        setAllowed({ outcome: result.outcome, sourceId });
        if (result.outcome.status === "problem") refresh();
      })
      .finally(() => setAnswer(null));
  };
  const respondRef = useRef(respond);
  respondRef.current = respond;

  const retryable =
    pinned?.outcome.status === "problem" &&
    browserSignInProblemClearsInChrome(pinned.outcome.problem) &&
    !retryStopped;
  const pinnedStatus = inspection?.candidates.find(
    ({ sourceId }) => sourceId === pinned?.sourceId,
  )?.status;
  useEffect(() => {
    if (!pending || !retryable || !pinned || !site || pinnedStatus === undefined) return;
    const before = allowedStatus.current;
    allowedStatus.current = pinnedStatus;
    if (pinnedStatus !== "available" || before === "available") return;
    // Removing the site since the Allow withdraws it; retrying would add it back.
    // This read skips a retry that can't land; the Host guards the retry
    // itself, so a removal racing this read still stops it.
    let current = true;
    void client.rpc["browser.sources.get"]({})
      .then(unwrapRpcResult)
      .then((state) => {
        if (!current) return;
        if (browserSitePreferredSource(state, site) === pinned.sourceId) {
          respondRef.current("allow", pinned.sourceId, true);
        } else {
          setRetryStopped(true);
        }
      })
      .catch(() => {
        if (current) respondRef.current("allow", pinned.sourceId, true);
      });
    return () => {
      current = false;
    };
  }, [client, pending, pinned, pinnedStatus, retryable, site]);

  if (!payload || !site) return <ActionNote alert>This sign-in request is invalid.</ActionNote>;
  const domain = browserSiteLabel(site);
  const head = <SignInHead domain={domain} favicon={favicon} pending={pending} />;
  const reason = agentReason(payload.reason, domain);

  if (!pending) {
    return (
      <div className="sign-in-card">
        {head}
        <SettledLine client={client} domain={domain} request={request} />
      </div>
    );
  }

  const signedIn = allowed?.outcome.status === "applied";
  const busy = disabled || answer !== null || signedIn;
  const reconnectedTo = (sourceId: BrowserSourceId) => {
    setReconnecting(null);
    setAllowed(null);
    setChosenId(sourceId);
    setReconnectedFrom({ inspection: latestInspection.current });
    refresh();
  };

  const decline = (
    <button
      className="btn btn--ghost"
      disabled={busy}
      onClick={() => respond("decline")}
      type="button"
    >
      {answer === "decline" ? "Declining…" : agentAskAnswers.notNow}
    </button>
  );
  const anotherWay = (primary: boolean, small = false) => (
    <button
      className={primary ? "btn btn--primary" : small ? "btn btn--small" : "btn"}
      disabled={busy}
      onClick={() => respond("skip")}
      type="button"
    >
      {answer === "skip" ? <span aria-hidden className="spinner" /> : null}
      Sign in another way
    </button>
  );
  const reconnect = (choice: ChromeSignInChoice, primary: boolean) => (
    <button
      className={primary ? "btn btn--primary" : "btn"}
      disabled={busy}
      onClick={() => setReconnecting(choice)}
      type="button"
    >
      Reconnect
    </button>
  );
  const allow = (sourceId: BrowserSourceId | null, label: string) => (
    <button
      className="btn btn--primary"
      disabled={busy || awaitingFresh || sourceId === null}
      onClick={() => respond("allow", sourceId)}
      type="button"
    >
      {answer === "allow" ? <span aria-hidden className="spinner" /> : null}
      {answer === "allow" ? "Signing in…" : label}
    </button>
  );

  let state: ReactNode;
  let actions: ReactNode = null;
  if (signedIn) {
    state = (
      <p className="sign-in-card__status sign-in-card__status--ok" role="status">
        <Icon name="check-circle" />
        Signed in to {domain}.
      </p>
    );
  } else if (pinned?.outcome.status === "problem") {
    const others = choices.some(({ sourceId }) => sourceId !== pinned.sourceId);
    // An Allowed Chrome that went offline or must reconnect is reconnected here.
    const live = inspection?.candidates.find(({ sourceId }) => sourceId === pinned.sourceId);
    const comeBack: ChromeSignInChoice | null =
      live && (live.status === "offline" || live.reconnectReason)
        ? {
            lastSeenAt: live.lastSeenAt ?? null,
            name: live.name,
            online: false,
            reconnectReason: live.reconnectReason ?? null,
            sourceId: live.sourceId,
          }
        : null;
    state = (
      <SignInProblem
        detail={
          retryable
            ? "Allowed. Opensteer tries again once that’s fixed."
            : "Choose Try again once that’s fixed."
        }
        message={browserSignInProblemMessage(pinned.outcome.problem, {
          context: "request",
          site,
          sourceName: pinned.outcome.sourceName,
        })}
      >
        {others ? (
          <button
            className="link-button"
            disabled={busy}
            onClick={() => {
              setAllowed(null);
              setChosenId(null);
            }}
            type="button"
          >
            Use another browser
          </button>
        ) : null}
      </SignInProblem>
    );
    actions = (
      <>
        {anotherWay(false)}
        {comeBack ? reconnect(comeBack, false) : null}
        {allow(pinned.sourceId, "Try again")}
      </>
    );
  } else if (availability === null) {
    state = (
      <p className="sign-in-card__status" role={checkError ? "alert" : undefined}>
        {checkError ? <Icon name="alert-circle" /> : <span aria-hidden className="spinner" />}
        {checkError ?? "Checking your browsers…"}
      </p>
    );
    actions = checkError ? (
      <button className="btn" disabled={busy} onClick={refresh} type="button">
        Try again
      </button>
    ) : (
      allow(null, agentAskAnswers.allow)
    );
  } else if (availability.kind === "no-chrome") {
    state = (
      <ConnectChrome
        client={client}
        compact
        environment={environment}
        intro={`Connect the browser you’re signed in to ${domain} with, then choose Allow.`}
        onConnected={(source) => reconnectedTo(source.id)}
      />
    );
    actions = anotherWay(false);
  } else if (availability.kind === "problem") {
    state = (
      <SignInProblem
        detail="This updates by itself."
        message={browserSignInProblemMessage(availability.problem, {
          context: "request",
          site,
          sourceName: availability.sourceName,
        })}
      />
    );
    actions = anotherWay(false);
  } else {
    state =
      choices.length > 1 ? (
        <ChromeChoice
          choices={choices}
          chosenId={chosen?.sourceId ?? null}
          disabled={busy}
          name={groupName}
          onChoose={(sourceId) => {
            setChosenId(sourceId);
            setReconnecting(null);
          }}
          profileName={profileName}
        />
      ) : chosen ? (
        <ChoiceStatus choice={chosen} profileName={profileName} />
      ) : null;
    actions = !chosen ? null : chosen.online ? (
      allow(chosen.sourceId, agentAskAnswers.allow)
    ) : chosen.reconnectReason ? (
      <>
        {anotherWay(false)}
        {reconnect(chosen, true)}
      </>
    ) : (
      <>
        {reconnect(chosen, false)}
        {anotherWay(true)}
      </>
    );
  }

  return (
    <div className="sign-in-card">
      {head}
      {reason ? <p className="sign-in-card__reason">{reason}</p> : null}
      <div aria-live="polite" className="sign-in-card__state">
        {state}
      </div>
      {!signedIn && !pinned && !reconnecting && chosen?.online && (
        <p className="sign-in-card__reason">
          Allow adds <bdi>{domain}</bdi> to your allowed sites.
        </p>
      )}
      {error ? (
        <InlineFailure>
          <span>{error}</span>
        </InlineFailure>
      ) : null}
      {reconnecting ? (
        <div className="sign-in-card__tray">
          <ConnectChrome
            client={client}
            compact
            environment={environment}
            intro={`Reconnect ${reconnecting.name} to use its ${domain} sign-in.`}
            onConnected={(source) => reconnectedTo(source.id)}
            replaceSourceId={reconnecting.sourceId}
            requireUpdate={reconnecting.reconnectReason === "update-required"}
            targetName={reconnecting.name}
          />
          <div {...delay.bind} className="sign-in-card__tray-actions">
            <button
              className="btn btn--small btn--ghost"
              onClick={() => setReconnecting(null)}
              type="button"
            >
              Cancel
            </button>
            {anotherWay(false, true)}
          </div>
        </div>
      ) : signedIn ? null : (
        <div {...delay.bind} className="sign-in-card__foot">
          {decline}
          {actions ? <div className="sign-in-card__answers">{actions}</div> : null}
        </div>
      )}
    </div>
  );
}

/**
 * Every Chrome that could give this sign-in: those signed in to the site now,
 * then those that would be once reconnected, so a Chrome that went away never
 * hides another one that is right here.
 */
function signInChoices(
  inspection: BrowserSourceInspection,
  availability: ChromeSignInAvailability,
): readonly ChromeSignInChoice[] {
  if (availability.kind !== "choices") return [];
  const listed = new Set(availability.choices.map(({ sourceId }) => sourceId));
  const offline = inspection.candidates
    .filter(({ sourceId, status }) => status === "offline" && !listed.has(sourceId))
    .map((candidate) => ({
      lastSeenAt: candidate.lastSeenAt ?? null,
      name: candidate.name,
      online: false,
      reconnectReason: candidate.reconnectReason ?? null,
      sourceId: candidate.sourceId,
    }));
  return [...availability.choices, ...offline];
}

/** The agent's own words, when they say more than the site the card names. */
function agentReason(reason: string, domain: string): string | null {
  const words = reason.trim();
  const plain = words.toLowerCase().replace(/[.!]+$/u, "");
  const site = domain.toLowerCase();
  if (!plain || plain === site || plain === `sign in to ${site}`) return null;
  return words;
}

function SignInHead({
  domain,
  favicon,
  pending,
}: {
  readonly domain: string;
  readonly favicon: BrowserFavicon;
  /** While it waits on the person, the head is the question itself. */
  readonly pending: boolean;
}) {
  return (
    <div className="sign-in-card__head">
      <SiteMark favicon={favicon} />
      <span className="sign-in-card__title">
        {pending ? chromeSignInQuestion(domain) : `Sign in to ${domain}`}
      </span>
    </div>
  );
}

function SettledLine({
  client,
  domain,
  request,
}: {
  readonly domain: string;
  readonly request: RequestView;
  readonly client: BrowserSignInRequestClient;
}) {
  const skipped = useSkippedChromeSignIn(
    client,
    request.payload.kind === "browser.sign-in" ? request.payload.site : null,
    request.response?.kind === "external" ? request.response.value : null,
  );
  const response = BrowserSignInRequestResponseSchema.safeParse(
    request.response?.kind === "external" ? request.response.value : null,
  );
  const outcome = response.success ? response.data.outcome : null;
  const signedIn = request.status !== "declined" && outcome === "applied";
  const words =
    request.status === "declined"
      ? "Not allowed."
      : outcome === "applied"
        ? `Signed in to ${domain}.`
        : skipped
          ? skipped
          : outcome === "not-signed-in"
            ? `${domain} isn’t signed in there · your agent will help you sign in another way.`
            : outcome === "unconfirmed"
              ? `The ${domain} sign-in may have been applied; check the page.`
              : "Answered.";
  return (
    <p className={`sign-in-card__status${signedIn ? " sign-in-card__status--ok" : ""}`}>
      {signedIn ? <Icon name="check-circle" /> : null}
      {words}
    </p>
  );
}

/** One Chrome, said in one line: where the sign-in comes from, or what keeps it. */
function ChoiceStatus({
  choice,
  profileName,
}: {
  readonly choice: ChromeSignInChoice;
  readonly profileName: string | null;
}) {
  const { meta, ok, text } = choiceWords(choice, profileName, "line");
  return (
    <p className="sign-in-card__status">
      <span aria-hidden className={`status-dot ${ok ? "status-dot--ok" : "status-dot--warn"}`} />
      <span>
        {text}
        {meta ? <span className="sign-in-card__meta"> · {meta}</span> : null}
      </span>
    </p>
  );
}

function choiceWords(
  choice: ChromeSignInChoice,
  profileName: string | null,
  form: "line" | "row",
): { readonly meta: string | null; readonly ok: boolean; readonly text: string } {
  const savesTo = profileName ? `saves to ${profileName}` : null;
  if (choice.online) {
    return {
      meta: savesTo,
      ok: true,
      text: form === "line" ? `Using your ${choice.name} sign-in` : "Signed in",
    };
  }
  if (choice.reconnectReason) {
    return {
      meta: browserSourceReconnectReasonText(choice.reconnectReason),
      ok: false,
      text: form === "line" ? `${choice.name} needs to reconnect` : "Needs to reconnect",
    };
  }
  return {
    meta: browserSourceLastSeenText(choice.lastSeenAt),
    ok: false,
    text: form === "line" ? `${choice.name} isn’t connected` : "Not connected",
  };
}

function SignInProblem({
  children,
  detail,
  message,
}: {
  readonly children?: ReactNode;
  readonly detail: string;
  readonly message: string;
}) {
  return (
    <div className="sign-in-card__problem">
      <Icon name="alert-circle" />
      <p>
        {message} <span className="sign-in-card__problem-detail">{detail}</span>
        {children ? <> {children}</> : null}
      </p>
    </div>
  );
}

function ChromeChoice({
  choices,
  chosenId,
  disabled,
  name,
  onChoose,
  profileName,
}: {
  readonly choices: readonly ChromeSignInChoice[];
  readonly chosenId: string | null;
  readonly disabled: boolean;
  readonly name: string;
  readonly onChoose: (sourceId: BrowserSourceId) => void;
  readonly profileName: string | null;
}) {
  return (
    <fieldset className="browser-choice sign-in-card__choice" disabled={disabled}>
      <legend>Use the sign-in from</legend>
      {choices.map((choice) => {
        const { meta, ok, text } = choiceWords(choice, profileName, "row");
        return (
          <label className="browser-choice__option" key={choice.sourceId}>
            <input
              checked={choice.sourceId === chosenId}
              name={name}
              onChange={() => onChoose(choice.sourceId)}
              type="radio"
            />
            <span className="browser-choice__text">
              <span className="browser-choice__label">{choice.name}</span>
              <span className="browser-choice__detail sign-in-card__row-status">
                <span
                  aria-hidden
                  className={`status-dot ${ok ? "status-dot--ok" : "status-dot--warn"}`}
                />
                {meta ? `${text} · ${meta}` : text}
              </span>
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}
