import { AgentRules } from "./access/agent.js";
import { AgentWhoLine } from "./settings/agent-who.js";
import {
  AgentConnectionAuthorizationTargetSchema,
  agentConnectionConsentRefusals,
  agentConnectionDeepLink,
  type AgentConnectionConsent,
} from "@opensteer/protocol";
import {
  opensteerDesktopClient,
  opensteerMobileClient,
  type ThreadAccessMode,
} from "@opensteer/core";
import { classifyClientFailure } from "@opensteer/client/connections";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "./icon.js";
import { SectionHeader, SettingsRow } from "./settings/primitives.js";
import {
  agentClaim,
  agentConsentHeading,
  workWords,
  agentBrowserOptions,
  agentWords,
  agentSignInFacts,
  answerAgentConnection,
  connectedAgentIdentity,
  connectionDestination,
  consentVerificationChanged,
  createDedicatedProfile,
  grantFromDraft,
  signInAgentPart,
  signInCodeInput,
  signInCodeRefusal,
  signInCodeShown,
  startingAgentDraft,
  unwrapRpcResult,
  type AgentGrantDraft,
  type HostClient,
  type HostSnapshot,
  type SentencePart,
  agentSentence,
  agentSignInStatus,
  agentConsentReadFailure,
  consentFinePrintId,
  waitForAgentSignIn,
  isPresenceCancelled,
  companyRefuses,
} from "@opensteer/client/host";
import { useAgentSignIns, useConnectedAgents, useHostSelector } from "@opensteer/client/react";
import { SentenceText } from "../ui/address-text.js";
import { AgentMark } from "./settings/agent-mark.js";
import { QrCode } from "./first-run/qr-code.js";
import { InlineFailure, Notice } from "./notice.js";

type Load =
  | { readonly kind: "loading" }
  | {
      readonly kind: "ready";
      readonly consent: AgentConnectionConsent;
      /**
       * The sign-in's code, read by this page because it is the browser that started it; null
       * anywhere else, where the person types it.
       */
      readonly ownCode: string | null;
    }
  | { readonly kind: "expired" }
  /** Too many wrong codes were entered for it: the Home ended it. */
  | { readonly kind: "ended" }
  | { readonly kind: "answered" }
  | { readonly kind: "failed" }
  | { readonly kind: "missing" };

/** What happened once the person answered here. */
type Answered =
  /** This browser started the sign-in: it is on its way back to the agent. */
  | { readonly kind: "finishing"; readonly approved: boolean }
  /**
   * Answered outside the starting page. Only the starting browser can offer the completion.
   * `before` holds the connections listed before the answer so we can spot the new one.
   */
  | {
      readonly kind: "elsewhere";
      readonly completion?: string;
      readonly approved: boolean;
      readonly before: ReadonlySet<string> | null;
    };

const selectProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;
const selectProfileHomes = (snapshot: HostSnapshot) => snapshot.browserProfileHomes;
const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;

const assign = (url: string) => window.location.assign(url);

/**
 * An agent asking to use this Opensteer, on its own page: where its sign-in lands when this
 * browser is signed in, and where the desktop app opens one from its link.
 */
export function McpAuthorization({
  client,
  requestId,
  onClose,
  onConnected,
  fetch,
  finish,
}: {
  readonly client: HostClient;
  readonly requestId: string | null;
  readonly onClose?: (() => void) | undefined;
  /** The connection it became, once the agent finished signing in after an answer given here. */
  readonly onConnected?: ((connectionId: string) => void) | undefined;
  /** How the page reads its own sign-in's status; the browser's own by default. */
  readonly fetch?: typeof globalThis.fetch;
  /** Opens the sign-in's completion in this browser; `location.assign` by default. */
  readonly finish?: (url: string) => void;
}) {
  return (
    <main className="page settings settings-layout settings--alone">
      <div className="settings-content">
        <div className="settings-content__inner agent-consent">
          <AgentConsent
            client={client}
            requestId={requestId}
            {...(onConnected ? { onConnected } : {})}
            {...(fetch ? { fetch } : {})}
            {...(onClose ? {} : { finish: finish ?? assign })}
          />
          {onClose ? (
            <button className="btn" type="button" onClick={onClose}>
              Back to Opensteer
            </button>
          ) : null}
        </div>
      </div>
    </main>
  );
}

/**
 * The consent itself, wherever it is shown. The person chooses what the agent can use, defaulting
 * to a new dedicated profile. Only the browser that started the sign-in can read its code, so it approves in
 * one tap. Only the agent’s own page navigates. Another device asks for the code and never opens the
 * completion (it would fail without that browser's cookie): the starting page finishes by itself.
 */
export function AgentConsent({
  client,
  requestId,
  onConnected,
  fetch,
  finish,
  variant = "page",
}: {
  readonly client: HostClient;
  readonly requestId: string | null;
  readonly onConnected?: (connectionId: string) => void;
  readonly fetch?: typeof globalThis.fetch;
  /** Only the standalone page opened by the agent may navigate away. */
  readonly finish?: (url: string) => void;
  /** Inside another surface's own heading (Connect an agent): its title is a second level. */
  readonly variant?: "page" | "embedded";
}) {
  const embedded = variant === "embedded";
  const profiles = useHostSelector(client, selectProfiles);
  const profileHomes = useHostSelector(client, selectProfileHomes);
  const machines = useHostSelector(client, selectMachines);
  const signIns = useAgentSignIns(client);
  const agents = useConnectedAgents(client);
  const refused = useHostSelector(client, ({ company }) => companyRefuses(company, "agents"));
  const browser = agentBrowserOptions({
    browserProfiles: profiles,
    ...(profileHomes === undefined ? {} : { browserProfileHomes: profileHomes }),
    machines,
  });
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // The Home refused an approval because who the agent is changed: it was read again.
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const [answered, setAnswered] = useState<Answered | null>(null);
  const [label, setLabel] = useState("");
  const [mode, setMode] = useState<ThreadAccessMode>("approval-required");
  const [draft, setDraft] = useState<AgentGrantDraft | null>(null);
  const [code, setCode] = useState("");
  const [codeWrong, setCodeWrong] = useState(false);
  // A wrong code before means the Home ending the sign-in was for too many of them.
  const wrongCodes = useRef(0);
  // A retried approval reuses the profile the first attempt created.
  const createdProfile = useRef<string | null>(null);
  const revision = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    ++revision.current;
    setLoad({ kind: "loading" });
    setError(null);
    setChanged(false);
    setBusy(null);
    setAnswered(null);
    setLabel("");
    setMode("approval-required");
    setDraft(null);
    setCode("");
    setCodeWrong(false);
    wrongCodes.current = 0;
    createdProfile.current = null;
    if (!requestId) {
      setLoad({ kind: "missing" });
      return;
    }
    void client.rpc["connections.authorization.get"]({ requestId }, { signal: controller.signal })
      .then(unwrapRpcResult)
      .then(async (result) => {
        const ownCode = await startingPageCode(result, controller.signal, fetch);
        if (controller.signal.aborted) return;
        setLoad({ kind: "ready", consent: result, ownCode });
        setLabel(agentClaim(result.clientName, 120));
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setLoad(agentConsentReadFailure(reason));
      });
    // Back can restore the entire document, including the old editable form.
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) setAttempt((n) => n + 1);
    };
    window.addEventListener("pageshow", restore);
    return () => {
      window.removeEventListener("pageshow", restore);
      controller.abort();
      ++revision.current;
    };
  }, [attempt, client, requestId, fetch]);
  useEffect(() => {
    if (load.kind !== "ready" || busy || answered) return;
    const remaining = Date.parse(load.consent.expiresAt) - Date.now();
    if (remaining <= 0) return setLoad({ kind: "expired" });
    const timer = setTimeout(() => setLoad({ kind: "expired" }), remaining);
    return () => clearTimeout(timer);
  }, [load, busy, answered]);

  // The list is capped. Only a disappearance prompts a fresh read, which tells us why it ended.
  // The starting page has its own held request and must be allowed to finish.
  const listed = useRef<string | null>(null);
  useEffect(() => {
    if (!requestId || !signIns) return;
    if (signIns.some((entry) => entry.requestId === requestId)) listed.current = requestId;
    else if (
      listed.current === requestId &&
      load.kind === "ready" &&
      !busy &&
      !answered &&
      !(finish && load.ownCode !== null)
    ) {
      listed.current = null;
      setAttempt((n) => n + 1);
    }
  }, [requestId, signIns, load, busy, answered, finish]);

  // Only the agent's page goes back to it. The answer can come from another tab.
  const waiting = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!finish || load.kind !== "ready" || load.ownCode === null || busy || answered) return;
    const controller = new AbortController();
    waiting.current = controller;
    void waitForAgentSignIn({
      origin: window.location.origin,
      requestId: load.consent.requestId,
      signal: controller.signal,
      ...(fetch ? { fetch } : {}),
    })
      .then((outcome) => {
        if (controller.signal.aborted) return;
        if (outcome.kind === "decided") {
          setLoad({ kind: "answered" });
          finish(outcome.completion);
        } else setLoad({ kind: "expired" });
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [load, busy, answered, fetch, finish]);
  // Once the agent finishes signing in, its page in Settings is the next step.
  const before = answered?.kind === "elsewhere" && answered.approved ? answered.before : null;
  const arrived =
    before !== null && load.kind === "ready"
      ? (agents.connections?.find(
          (connection) =>
            !before.has(connection.id) && connection.clientName === load.consent.clientName,
        )?.id ?? null)
      : null;
  const connected = useRef(onConnected);
  connected.current = onConnected;
  useEffect(() => {
    if (arrived !== null) connected.current?.(arrived);
  }, [arrived]);
  // The agent tab may be asleep. Never open a second completion automatically.
  const completion = answered?.kind === "elsewhere" && !arrived ? answered.completion : undefined;
  const [offerFinish, setOfferFinish] = useState(false);
  useEffect(() => {
    setOfferFinish(false);
    if (!completion) return;
    const offer = setTimeout(() => setOfferFinish(true), 5000);
    return () => clearTimeout(offer);
  }, [completion]);

  // The default waits for the Devices list, so a new profile lands where the Home keeps them.
  const chosen = draft ?? startingAgentDraft(browser);

  async function decide(approve: boolean) {
    if (load.kind !== "ready" || busy) return;
    const { consent, ownCode } = load;
    if (approve && ownCode === null && code.length !== 6) return;
    const current = revision.current;
    waiting.current?.abort();
    setBusy(approve ? "allow" : "deny");
    setError(null);
    setChanged(false);
    setCodeWrong(false);
    const stale = () => current !== revision.current;
    try {
      const newProfile = chosen.scope === "selected" ? chosen.newProfile : null;
      if (approve && newProfile && !createdProfile.current) {
        try {
          createdProfile.current = await createDedicatedProfile(client, {
            name: label,
            homeRunnerId: newProfile.homeRunnerId,
          });
        } catch {
          if (stale()) return;
          setError(agentWords("consent.error.newProfile"));
          setBusy(null);
          return;
        }
        if (stale()) return;
      }
      const listed = agents.connections;
      const completion = await answerAgentConnection(
        client,
        consent,
        approve
          ? {
              kind: "approve",
              label,
              accessMode: mode,
              grant: grantFromDraft(
                chosen,
                newProfile ? (createdProfile.current ?? undefined) : undefined,
              ),
              confirmationCode: ownCode ?? code,
            }
          : { kind: "deny" },
      );
      if (stale()) return;
      if (ownCode !== null && finish) {
        setAnswered({ kind: "finishing", approved: approve });
        finish(completion);
        return;
      }
      setAnswered({
        kind: "elsewhere",
        ...(approve && ownCode !== null ? { completion } : {}),
        approved: approve,
        before: listed === null ? null : new Set(listed.map(({ id }) => id)),
      });
      setBusy(null);
    } catch (reason) {
      if (stale()) return;
      // The person cancelled "Confirm it's you": nothing was answered, and nothing is an error.
      if (isPresenceCancelled(reason)) {
        setBusy(null);
        return;
      }
      const refusal = signInCodeRefusal(reason);
      if (refusal !== null) {
        if (refusal === "mismatch") wrongCodes.current += 1;
        // Required: this page could not give its own code after all, so the person types it.
        if (refusal === "required") setLoad({ kind: "ready", consent, ownCode: null });
        setCodeWrong(refusal === "mismatch");
        setBusy(null);
        return;
      }
      if (approve && consentVerificationChanged(reason)) {
        await reviewAgain(consent.requestId, ownCode, stale);
        return;
      }
      const { code: failure, kind, said, reason: refusalReason } = classifyClientFailure(reason);
      if (refusalReason === agentConnectionConsentRefusals.answered) setLoad({ kind: "answered" });
      else if (said) setError(said);
      else if (failure === "conflict") setLoad({ kind: "answered" });
      else if (failure === "not_found")
        setLoad(approve && wrongCodes.current > 0 ? { kind: "ended" } : { kind: "expired" });
      else
        setError(
          agentWords(
            kind === "rejection"
              ? approve
                ? "consent.error.approve"
                : "consent.error.deny"
              : approve
                ? "consent.error.approveUnknown"
                : "consent.error.denyUnknown",
          ),
        );
      setBusy(null);
    }
  }

  /** Shows the consent as the Home now presents it, keeping the person’s choices. */
  async function reviewAgain(id: string, ownCode: string | null, stale: () => boolean) {
    try {
      const fresh = unwrapRpcResult(
        await client.rpc["connections.authorization.get"]({ requestId: id }),
      );
      if (stale()) return;
      setLoad({ kind: "ready", consent: fresh, ownCode });
      setChanged(true);
    } catch (reason) {
      if (stale()) return;
      setLoad(agentConsentReadFailure(reason));
    }
    setBusy(null);
  }

  return (
    <>
      {load.kind === "loading" ? <p role="status">{agentWords("consent.loading")}</p> : null}
      {load.kind === "missing" ? (
        <InlineFailure>{agentWords("consent.missing")}</InlineFailure>
      ) : null}
      {load.kind === "expired" ? (
        <ConsentEnded
          embedded={embedded}
          detail={agentWords("consent.edge.expired.detailUnnamed")}
          title={agentWords("consent.edge.expired.title")}
        />
      ) : null}
      {load.kind === "ended" ? (
        <ConsentEnded
          embedded={embedded}
          detail={agentWords("consent.code.ended")}
          title={agentWords("consent.edge.expired.title")}
        />
      ) : null}
      {load.kind === "answered" ? (
        <ConsentEnded
          embedded={embedded}
          detail={agentWords("consent.edge.answered.detail")}
          title={agentWords("consent.edge.answered.title")}
        />
      ) : null}
      {load.kind === "failed" ? (
        <ConsentEnded
          embedded={embedded}
          detail={agentWords("consent.edge.failed.detail")}
          onRetry={() => setAttempt((n) => n + 1)}
          title={agentWords("consent.edge.failed.title")}
        />
      ) : null}
      {load.kind === "ready" && answered ? (
        <ConsentAnswered
          answered={answered}
          consent={load.consent}
          finishLink={offerFinish ? completion : undefined}
        />
      ) : null}
      {load.kind === "ready" && !answered ? (
        <ConsentForm
          embedded={embedded}
          busy={busy}
          changed={changed}
          code={
            load.ownCode === null
              ? {
                  value: code,
                  wrong: codeWrong,
                  onChange: (value) => {
                    setCode(signInCodeInput(value));
                    setCodeWrong(false);
                  },
                }
              : null
          }
          consent={load.consent}
          error={error ?? refused}
          refused={refused !== null}
          facts={agentSignInFacts(signIns, load.consent.requestId)}
          browser={browser}
          client={client}
          draft={chosen}
          label={label}
          mode={mode}
          onDecide={(approve) => void decide(approve)}
          onDraft={setDraft}
          onLabel={setLabel}
          onMode={setMode}
        />
      ) : null}
    </>
  );
}

function ConsentEnded({
  detail,
  embedded,
  onRetry,
  title,
}: {
  readonly detail: string;
  readonly embedded: boolean;
  readonly onRetry?: () => void;
  readonly title: string;
}) {
  return (
    <>
      <ConsentHeading embedded={embedded} lead={detail} title={title} />
      {onRetry ? (
        <div>
          <button className="btn" onClick={onRetry} type="button">
            {agentWords("common.tryAgain")}
          </button>
        </div>
      ) : null}
    </>
  );
}

/** Said once the person answered: where the sign-in goes from here. */
function ConsentAnswered({
  answered,
  finishLink,
  consent,
}: {
  readonly answered: Answered;
  readonly finishLink: string | undefined;
  readonly consent: AgentConnectionConsent;
}) {
  const identity = connectedAgentIdentity(
    {
      label: consent.clientName,
      clientName: consent.clientName,
      ...(consent.identity ? { identity: consent.identity } : {}),
      ...(consent.identityAtConsent ? { identityAtConsent: consent.identityAtConsent } : {}),
    },
    consent.redirectUri,
  );
  const agent = signInAgentPart(identity);
  // Denied in the browser that started it: it is already on its way back, nothing to say.
  if (answered.kind === "finishing" && !answered.approved)
    return <p role="status">{agentWords("consent.denying")}</p>;
  return (
    <div className="card" role="status">
      <SettingsRow
        title={
          <>
            <Icon name={answered.approved ? "check-circle" : "close"} />
            {answered.kind === "finishing" ? (
              agentWords("consent.finishing")
            ) : finishLink ? (
              <a href={finishLink} target="_blank" rel="noopener noreferrer">
                <SentenceText parts={agentSentence("consent.finishIn", { agent })} />
              </a>
            ) : (
              <SentenceText
                parts={agentSentence(
                  answered.approved ? "consent.answeredElsewhere" : "consent.deniedElsewhere",
                  { agent },
                )}
              />
            )}
          </>
        }
      />
    </div>
  );
}

/** The consent's title: the page's own heading, or a second level inside another surface. */
function ConsentHeading({
  embedded,
  lead,
  title,
}: {
  readonly embedded: boolean;
  readonly lead?: string;
  readonly title: string;
}) {
  if (!embedded) return <SectionHeader title={title} {...(lead ? { lead } : {})} />;
  return (
    <header className="settings-section__header">
      <h2 className="settings-section__title agent-consent__title">{title}</h2>
      {lead ? <p className="settings-section__lead">{lead}</p> : null}
    </header>
  );
}

function ConsentForm({
  browser,
  busy,
  changed,
  client,
  code,
  consent,
  draft,
  error,
  facts,
  label,
  mode,
  onDecide,
  onDraft,
  onLabel,
  onMode,
  refused,
  embedded,
}: {
  readonly embedded: boolean;
  readonly busy: "allow" | "deny" | null;
  /** Its verification changed since the person last read it, and it was read again. */
  readonly changed: boolean;
  /** The code to type, on any device but the browser that started the sign-in. */
  readonly code: {
    readonly value: string;
    readonly wrong: boolean;
    readonly onChange: (value: string) => void;
  } | null;
  readonly consent: AgentConnectionConsent;
  readonly error: string | null;
  /** What the list of waiting sign-ins says about this one; null while it is not known. */
  readonly facts: ReturnType<typeof agentSignInFacts>;
  readonly browser: ReturnType<typeof agentBrowserOptions>;
  readonly client: HostClient;
  readonly draft: AgentGrantDraft;
  readonly label: string;
  readonly mode: ThreadAccessMode;
  readonly onDecide: (approve: boolean) => void;
  readonly onDraft: (draft: AgentGrantDraft) => void;
  readonly onLabel: (label: string) => void;
  readonly onMode: (mode: ThreadAccessMode) => void;
  /** The company takes no agents from outside, as `error` says: it can only be denied. */
  readonly refused: boolean;
}) {
  // Who asked, in the Home's words where it said; never a provider guessed from a domain.
  const identity = connectedAgentIdentity(
    {
      label: label,
      clientName: consent.clientName,
      ...(consent.identity ? { identity: consent.identity } : {}),
      ...(consent.identityAtConsent ? { identityAtConsent: consent.identityAtConsent } : {}),
    },
    consent.redirectUri,
  );
  const heading = agentConsentHeading(identity.who);
  // The Home's verified name is a name; with none, Opensteer's own words for it.
  const agent: SentencePart = heading.mark ? { name: heading.title } : workWords("who.thisAgent");
  // Inside a sentence: its verified name, or the name it gave itself.
  const named = signInAgentPart(identity);
  const disabled = busy !== null;
  const [rulesReady, setRulesReady] = useState(false);
  return (
    <>
      <div className="agent-consent__identity">
        {heading.mark ? (
          <AgentMark
            identity={{ ...identity, initial: Array.from(heading.title)[0] ?? "A" }}
            size={44}
          />
        ) : null}
        <ConsentHeading embedded={embedded} title={heading.title} />
      </div>
      {/* Verified: its labelled origins say where access goes. Not: its claim, then where. */}
      {identity.who.verified ? (
        <AgentWhoLine nameShown={false} who={identity.who} />
      ) : (
        <>
          {heading.claimParts ? (
            <p className="agent-who__claim agent-consent__claim">
              <SentenceText parts={heading.claimParts} />
            </p>
          ) : null}
          <p className="agent-consent__where">
            <Icon name={identity.local ? "laptop" : "globe"} />
            <span>{connectionDestination(consent.redirectUri)}</span>
          </p>
        </>
      )}
      {/* The person just chose to connect this agent in Opensteer; otherwise the warning. */}
      {facts?.expected ? (
        <p className="agent-consent__expected" role="note">
          <Icon name="check-circle" />
          <span>
            <SentenceText parts={agentSentence("consent.expected", { agent: named })} />
          </span>
        </p>
      ) : (
        <Notice tone="caution">
          <p>
            {facts ? (
              <SentenceText parts={agentSentence("consent.unexpected", { agent: named })} />
            ) : (
              identity.who.warning
            )}
          </p>
        </Notice>
      )}
      {code && facts && facts.sameAgent > 1 ? (
        <Notice live tone="caution">
          <span>
            <SentenceText
              parts={agentSentence(
                "consent.sameAgentWaiting",
                { agent: named },
                { count: facts.sameAgent },
              )}
            />
          </span>
        </Notice>
      ) : null}
      {code ? (
        <div className="field agent-consent__code-field">
          <label className="field__label" htmlFor="agent-consent-code">
            {agentWords("consent.code.label")}
          </label>
          <span className="field__hint" id="agent-consent-code-prompt">
            <SentenceText parts={agentSentence("consent.code.prompt", { agent: named })} />
          </span>
          <span className="visually-hidden" id="agent-consent-code-warning">
            {agentWords("consent.code.warning")}
          </span>
          <input
            aria-describedby="agent-consent-code-prompt agent-consent-code-warning"
            aria-invalid={code.wrong}
            autoComplete="one-time-code"
            className="text-input agent-consent__code-input"
            disabled={disabled}
            id="agent-consent-code"
            inputMode="numeric"
            onChange={(event) => code.onChange(event.target.value)}
            placeholder={agentWords("consent.code.placeholder")}
            spellCheck={false}
            type="text"
            value={code.value}
          />
          {code.wrong ? <InlineFailure>{agentWords("consent.code.mismatch")}</InlineFailure> : null}
        </div>
      ) : null}
      <AgentRules
        onReady={setRulesReady}
        client={client}
        browser={browser}
        draft={draft}
        mode={mode}
        disabled={disabled}
        onChange={onDraft}
        onMode={onMode}
      />
      <label className="field">
        <span className="field__label">{agentWords("consent.name.title")}</span>
        <input
          className="text-input"
          disabled={disabled}
          maxLength={120}
          onChange={(event) => onLabel(event.target.value)}
          placeholder={agentWords("consent.name.placeholder")}
          value={label}
        />
      </label>
      <p className="settings-footnote">
        <SentenceText parts={agentSentence(consentFinePrintId(draft.scope, mode), { agent })} />
      </p>
      {changed ? (
        <Notice live tone="caution">
          {agentWords("consent.error.verificationChanged")}
        </Notice>
      ) : null}
      {error ? <InlineFailure>{error}</InlineFailure> : null}
      <div className="form-actions">
        <button className="btn" disabled={disabled} onClick={() => onDecide(false)} type="button">
          {busy === "deny" ? agentWords("consent.denying") : agentWords("consent.deny")}
        </button>
        <button
          className="btn btn--primary"
          disabled={
            disabled ||
            refused ||
            !rulesReady ||
            !label.trim() ||
            (code !== null && code.value.length !== 6)
          }
          onClick={() => onDecide(true)}
          type="button"
        >
          {busy === "allow" ? agentWords("consent.allowing") : agentWords("consent.allow")}
        </button>
      </div>
    </>
  );
}

/**
 * The sign-in's code, when this page runs on the Home's origin in the browser that started it:
 * that browser's cookie is the only way to read it. Null anywhere else.
 */
async function startingPageCode(
  consent: AgentConnectionConsent,
  signal: AbortSignal,
  fetch: typeof globalThis.fetch | undefined,
): Promise<string | null> {
  const origin = new URL(consent.resource).origin;
  if (window.location.origin !== origin) return null;
  const status = await agentSignInStatus({
    origin,
    requestId: consent.requestId,
    signal,
    ...(fetch ? { fetch } : {}),
  }).catch(() => null);
  return status?.status === "waiting" ? status.code : null;
}

/**
 * A phone or tablet hands the request to the mobile app; anything else to the
 * desktop app. iPad Safari presents itself as a Mac, so touch tells them apart.
 */
function installedClient() {
  const agent = navigator.userAgent;
  return /Android|iPhone|iPad|iPod/u.test(agent) ||
    (/Macintosh/u.test(agent) && navigator.maxTouchPoints > 1)
    ? { client: opensteerMobileClient, device: "phone" as const }
    : { client: opensteerDesktopClient, device: "computer" as const };
}

type Launch =
  | { readonly kind: "reading" }
  | { readonly kind: "waiting"; readonly code: string }
  | { readonly kind: "finishing" }
  | { readonly kind: "ended" };

/**
 * The page an agent's sign-in lands on where nobody is signed in. It approves nothing: it shows
 * the code to type in Opensteer, offers the request to the installed app (and on a computer to
 * the phone, as a code to scan), and once the person answers on any device it finishes the
 * sign-in itself.
 */
export function McpAuthorizationLaunch({
  requestId,
  deploymentId,
  fetch: request,
  finish = assign,
}: {
  readonly requestId: string | null;
  readonly deploymentId: string | null;
  /** How the page reads its sign-in's status; the browser's own by default. */
  readonly fetch?: typeof globalThis.fetch;
  /** Opens the completion once answered; `location.assign` by default. */
  readonly finish?: (url: string) => void;
}) {
  const target = AgentConnectionAuthorizationTargetSchema.safeParse({ requestId, deploymentId });
  const { client, device } = installedClient();
  const [launch, setLaunch] = useState<Launch>({ kind: "reading" });
  const finishing = useRef(finish);
  finishing.current = finish;
  const id = target.success ? target.data.requestId : null;
  useEffect(() => {
    if (id === null) return;
    const controller = new AbortController();
    setLaunch({ kind: "reading" });
    void waitForAgentSignIn({
      origin: window.location.origin,
      requestId: id,
      signal: controller.signal,
      onWaiting: (waiting) => setLaunch({ kind: "waiting", code: waiting.code }),
      ...(request ? { fetch: request } : {}),
    })
      .then((outcome) => {
        if (outcome.kind === "decided") {
          setLaunch({ kind: "finishing" });
          finishing.current(outcome.completion);
        } else setLaunch({ kind: "ended" });
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [id, request]);
  if (!target.success)
    return (
      <LaunchPage>
        <SectionHeader title={agentWords("consent.launch.title")} />
        <InlineFailure>{agentWords("consent.launch.invalid")}</InlineFailure>
      </LaunchPage>
    );
  if (launch.kind === "ended")
    return (
      <LaunchPage>
        <SectionHeader
          title={agentWords("consent.launch.ended.title")}
          lead={agentWords("consent.launch.ended.detail")}
        />
      </LaunchPage>
    );
  if (launch.kind === "finishing")
    return (
      <LaunchPage>
        <SectionHeader title={agentWords("consent.launch.title")} />
        <p className="agent-consent__status" role="status">
          <Icon name="check-circle" />
          <span>{agentWords("consent.launch.finishing")}</span>
        </p>
      </LaunchPage>
    );
  return (
    <LaunchPage>
      <SectionHeader
        title={agentWords("consent.launch.title")}
        lead={agentWords("consent.launch.lead", { device })}
      />
      {launch.kind === "waiting" ? (
        <div className="card agent-consent__code">
          <span className="field__label">{agentWords("consent.code.label")}</span>
          <p className="agent-consent__code-value">{signInCodeShown(launch.code)}</p>
          <p className="settings-footnote">{agentWords("consent.code.shown")}</p>
        </div>
      ) : null}
      <p className="agent-consent__status" role="status">
        <span aria-hidden className="spinner spinner--tiny" />
        <span>{agentWords("consent.waiting")}</span>
      </p>
      <div>
        <a
          className="btn btn--primary"
          href={agentConnectionDeepLink(client.applicationId, target.data)}
        >
          {agentWords("consent.launch.open")}
        </a>
      </div>
      {device === "computer" ? (
        <div className="agent-consent__handoff">
          <span className="agent-consent__qr">
            <QrCode
              label={agentWords("consent.launch.qrLabel")}
              value={agentConnectionDeepLink(opensteerMobileClient.applicationId, target.data)}
            />
          </span>
          <p className="settings-footnote">{agentWords("consent.launch.qr")}</p>
        </div>
      ) : null}
    </LaunchPage>
  );
}

function LaunchPage({ children }: { readonly children: ReactNode }) {
  return (
    <main className="page settings settings-layout settings--alone">
      <div className="settings-content">
        <div className="settings-content__inner agent-consent">{children}</div>
      </div>
    </main>
  );
}
