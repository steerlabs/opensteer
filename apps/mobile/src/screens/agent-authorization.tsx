import { agentConsentWarning, agentUseWords, availableDraft } from "@opensteer/client/access";
import { useAgentEditor } from "./agent-access-editor.js";
import { useOpenAccess } from "./access-settings.js";
import { classifyClientFailure } from "@opensteer/client/connections";
import {
  isPresenceCancelled,
  agentClaim,
  agentConsentHeading,
  agentWhoOriginParts,
  phoneSentence,
  workWords,
  agentSignInFacts,
  agentConsentReadFailure,
  agentWords,
  answerAgentConnection,
  signInAgentPart,
  signInCodeInput,
  signInCodeRefusal,
  signInIdentity,
  connectionDestination,
  consentBrowserRefusal,
  draftChoosesSomething,
  consentVerificationChanged,
  grantFromDraft,
  startingAgentDraft,
  unwrapRpcResult,
  type AgentGrantDraft,
  type HostClient,
  type SentencePart,
  agentSentence,
  consentFinePrintId,
  companyRefuses,
} from "@opensteer/client/host";
import {
  useAnswerPlace,
  useConnectedAgentRoster,
  useAgentSignIns,
  useConnectedAgents,
  useHostSelector,
  type AnswerElement,
} from "@opensteer/client/react";
import type { ThreadAccessMode } from "@opensteer/core";
import { agentConnectionConsentRefusals, type AgentConnectionConsent } from "@opensteer/protocol";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo } from "react-native";
import { AgentAuthorizationForm } from "./agent-authorization-form.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { useScreenShowing } from "../thread/screen-showing.js";

const systemForm: AnswerElement = {
  parentElement: null,
  scrollLeft: 0,
  scrollTop: 0,
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
};

type Props = StaticScreenProps<{ readonly deploymentId: string; readonly requestId: string }>;

/**
 * An agent asking to use Opensteer, opened from the link its sign-in page hands this
 * phone, from the code a computer shows for it, or from Connected agents' waiting sign-ins.
 * This app never started the sign-in, so the person types the code its starting page shows;
 * that page then finishes the sign-in by itself, and this one never opens its completion.
 */
export function AgentAuthorizationScreen({ route }: Props): ReactNode {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <AgentAuthorization
      key={route.params.requestId}
      deploymentId={route.params.deploymentId}
      host={host}
      requestId={route.params.requestId}
    />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly consent: AgentConnectionConsent }
  | { readonly kind: "expired" }
  /** Too many wrong codes were entered for it: the Home ended it. */
  | { readonly kind: "ended" }
  | { readonly kind: "answered" }
  | { readonly kind: "failed" };

function AgentAuthorization(props: {
  readonly deploymentId: string;
  readonly host: HostClient;
  readonly requestId: string;
}) {
  const navigation = useNavigation();
  const { deploymentId, host, requestId } = props;
  const roster = useConnectedAgentRoster(host);
  const signIns = useAgentSignIns(host);
  const agents = useConnectedAgents(host);
  const refused = useHostSelector(host, ({ company }) => companyRefuses(company, "agents"));
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [label, setLabel] = useState("");
  const [mode, setMode] = useState<ThreadAccessMode>("approval-required");
  const [draft, setDraft] = useState<AgentGrantDraft | null>(null);
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const [browserRefused, setBrowserRefused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The Home refused an approval because who the agent is changed: it was read again.
  const [changed, setChanged] = useState(false);
  const [code, setCode] = useState("");
  const [codeWrong, setCodeWrong] = useState(false);
  // A wrong code before means the Home ending the sign-in was for too many of them.
  const wrongCodes = useRef(0);
  /**
   * Answered here: the page that started it finishes by itself. `before` holds the connections
   * listed before an approval, so the new one is the one not among them.
   */
  const [answered, setAnswered] = useState<{
    readonly approved: boolean;
    readonly before: ReadonlySet<string> | null;
  } | null>(null);
  const mounted = useRef(true);
  const editor = useAgentEditor(host);
  const openAccess = useOpenAccess(deploymentId);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setLoad({ kind: "loading" });
    void host.rpc["connections.authorization.get"]({ requestId }, { signal: controller.signal })
      .then(unwrapRpcResult)
      .then((result) => {
        if (controller.signal.aborted) return;
        setLoad({ kind: "ready", consent: result });
        setLabel((current) => current || agentClaim(result.clientName, 120));
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        setLoad(agentConsentReadFailure(failure));
      });
    return () => controller.abort();
  }, [attempt, host, requestId]);

  const placed = draft && editor.placed(draft);
  const chosen =
    placed && editor.view
      ? availableDraft(placed, editor.browser, editor.view, editor.machines)
      : (draft ?? startingAgentDraft(editor.browser));
  const dropped = !!placed && !!editor.view && chosen !== placed;
  // Approved here: once the agent finishes signing in where it started, its page is next.
  const before = answered?.approved ? answered.before : null;
  const arrived =
    before !== null && load.kind === "ready"
      ? (agents.connections?.find(
          (connection) =>
            !before.has(connection.id) && connection.clientName === load.consent.clientName,
        )?.id ?? null)
      : null;
  useEffect(() => {
    if (arrived === null) return;
    navigation.goBack();
    navigation.navigate("ConnectedAgent", { deploymentId, connectionId: arrived });
  }, [arrived, deploymentId, navigation]);
  const valid = load.kind === "ready" && refused === null && editor.valid(chosen, mode);
  const facts = load.kind === "ready" ? agentSignInFacts(signIns, load.consent.requestId) : null;
  const identity =
    load.kind === "ready"
      ? signInIdentity({ ...load.consent, expected: facts?.expected === true })
      : null;
  const named = identity ? signInAgentPart(identity) : workWords("who.thisAgent");
  const disabled = busy !== null;
  const {
    sections,
    warning,
    facts: shown,
  } = editor.review({
    presentation: { appearance: "consent", roster },
    draft: chosen,
    mode,
    disabled,
    agent: named,
    open: openAccess,
    onChange: setDraft,
    onMode: setMode,
  });
  const showing = useScreenShowing();
  const allowDisabled =
    disabled || answered !== null || !valid || !label.trim() || code.length !== 6;
  const review = useAnswerPlace(
    showing,
    JSON.stringify([
      load.kind === "ready" && load.consent,
      facts,
      changed,
      editor.more,
      shown,
      dropped,
      chosen,
      mode,
      valid,
    ]),
  );
  // The system draws this form and tells no positions: time on screen and what it says still count.
  const { ref } = review;
  useLayoutEffect(() => ref(systemForm), [ref]);
  const [allowAgain, setAllowAgain] = useState(0);
  const allowAgainState = useRef({ count: 0, armed: review.armed });
  useEffect(() => {
    const previous = allowAgainState.current;
    allowAgainState.current = { count: allowAgain, armed: review.armed };
    if (!showing || allowDisabled) {
      if (allowAgain !== 0) setAllowAgain(0);
      return;
    }
    if (allowAgain !== 0 && allowAgain === previous.count && !previous.armed && review.armed)
      setAllowAgain(0);
  }, [allowAgain, review.armed, showing, allowDisabled]);
  const decide = async (approve: boolean) => {
    if (load.kind !== "ready" || busy !== null || (approve && !label.trim())) return;
    if (approve && (code.length !== 6 || !valid)) return;
    if (approve && !review.ready()) {
      setAllowAgain((count) => count + 1);
      AccessibilityInfo.announceForAccessibility(agentWords("consent.allowAgain"));
      return;
    }
    setAllowAgain(0);
    const { consent } = load;
    setBusy(approve ? "allow" : "deny");
    setError(null);
    setBrowserRefused(false);
    setChanged(false);
    setCodeWrong(false);
    try {
      const newProfile = chosen.scope === "selected" ? chosen.newProfile : null;
      const listed = agents.connections;
      // The completion is not opened here: it works only in the browser that started the
      // sign-in, which finishes it by itself once it hears the answer.
      await answerAgentConnection(
        host,
        consent,
        approve
          ? {
              kind: "approve",
              label,
              accessMode: mode,
              grant: grantFromDraft(chosen),
              newBrowser: newProfile,
              confirmationCode: code,
            }
          : { kind: "deny" },
      );
      if (!mounted.current) return;
      setAnswered({
        approved: approve,
        before: listed === null ? null : new Set(listed.map(({ id }) => id)),
      });
      setBusy(null);
    } catch (failure) {
      if (isPresenceCancelled(failure)) {
        setBusy(null);
        return;
      }
      if (!mounted.current) return;
      const refusal = signInCodeRefusal(failure);
      if (refusal !== null) {
        if (refusal === "mismatch") wrongCodes.current += 1;
        setCodeWrong(true);
        setBusy(null);
        return;
      }
      if (approve && consentVerificationChanged(failure)) {
        await reviewAgain(consent.requestId);
        return;
      }
      setBusy(null);
      const noRoom = approve && consentBrowserRefusal(failure, chosen);
      if (noRoom) {
        setDraft(noRoom.draft);
        editor.refuseBrowser(noRoom.runnerId);
        setBrowserRefused(true);
        return;
      }
      const classified = classifyClientFailure(failure);
      if (classified.reason === agentConnectionConsentRefusals.answered)
        setLoad({ kind: "answered" });
      else if (classified.said) setError(classified.said);
      else if (classified.code === "conflict") setLoad({ kind: "answered" });
      else if (classified.code === "not_found")
        setLoad(approve && wrongCodes.current > 0 ? { kind: "ended" } : { kind: "expired" });
      // A lost answer may have decided it; only a refusal says it didn't.
      else
        setError(
          agentWords(
            classified.kind === "rejection"
              ? approve
                ? "consent.error.approve"
                : "consent.error.deny"
              : approve
                ? "consent.error.approveUnknown"
                : "consent.error.denyUnknown",
          ),
        );
    }
  };

  /** Shows the consent as the Home now presents it, keeping the person’s choices. */
  async function reviewAgain(id: string) {
    try {
      const fresh = unwrapRpcResult(
        await host.rpc["connections.authorization.get"]({ requestId: id }),
      );
      if (!mounted.current) return;
      setLoad({ kind: "ready", consent: fresh });
      setChanged(true);
    } catch (failure) {
      if (!mounted.current) return;
      setLoad(agentConsentReadFailure(failure));
    }
    setBusy(null);
  }

  if (load.kind === "loading") return <AgentAuthorizationForm kind="loading" />;
  if (load.kind !== "ready" || !identity)
    return (
      <AgentAuthorizationForm
        kind="failed"
        {...(load.kind === "expired" || load.kind === "ended"
          ? {
              title: agentWords("consent.edge.expired.title"),
              detail: agentWords(
                load.kind === "ended" ? "consent.code.ended" : "consent.edge.expired.detailUnnamed",
              ),
              onRetry: null,
            }
          : load.kind === "answered"
            ? {
                title: agentWords("consent.edge.answered.title"),
                detail: agentWords("consent.edge.answered.detail"),
                onRetry: null,
              }
            : {
                title: agentWords("consent.edge.failed.title"),
                detail: agentWords("consent.edge.failed.detail"),
                onRetry: () => setAttempt((n) => n + 1),
              })}
      />
    );
  const { consent } = load;
  const who = identity.who;
  const heading = agentConsentHeading(who);
  // The Home's verified name is a name; with none, Opensteer's own words for it.
  const agent: SentencePart = heading.mark ? { name: heading.title } : workWords("who.thisAgent");
  if (answered)
    return (
      <AgentAuthorizationForm
        kind="done"
        approved={answered.approved}
        title={phoneSentence(
          agentSentence(
            answered.approved ? "consent.answeredElsewhere" : "consent.deniedElsewhere",
            { agent: named },
          ),
        )}
      />
    );
  return (
    <>
      <AgentAuthorizationForm
        kind="ready"
        editing={sections.some((section) => section.key === "scope")}
        warning={warning}
        selectionInvalid={!valid}
        allowAgain={allowAgain > 0}
        busy={busy}
        code={{
          value: code,
          prompt: phoneSentence(agentSentence("consent.code.prompt", { agent: named })),
          error: codeWrong ? agentWords("consent.code.mismatch") : null,
          onChange: (value) => {
            setCode(signInCodeInput(value));
            setCodeWrong(false);
          },
        }}
        destination={who.verified ? null : connectionDestination(consent.redirectUri, false)}
        sameAgent={
          facts && facts.sameAgent > 1
            ? phoneSentence(
                agentSentence(
                  "consent.sameAgentWaiting",
                  { agent: named },
                  { count: facts.sameAgent },
                ),
              )
            : null
        }
        error={error ?? refused}
        finePrint={[
          phoneSentence(agentSentence(consentFinePrintId(chosen.scope, mode), { agent })),
          agentUseWords.disconnect,
        ].join(" ")}
        label={label}
        mark={heading.mark ? { providerId: who.providerId, initial: identity.initial } : null}
        notice={
          [
            changed && agentWords("consent.error.verificationChanged"),
            browserRefused &&
              chosen.scope === "selected" &&
              !chosen.newProfile &&
              editor.noBrowserRoom &&
              agentUseWords.browserRefused,
            !draftChoosesSomething(chosen) && agentUseWords.emptyConsent,
            dropped && agentUseWords.dropped,
          ]
            .filter(Boolean)
            .join(" ") || null
        }
        onAllow={() => void decide(true)}
        onDeny={() => void decide(false)}
        onLabel={setLabel}
        sections={sections}
        title={heading.mark ? heading.title : agentUseWords.wantsIn}
        who={{
          heading: heading.claimParts
            ? phoneSentence(heading.claimParts)
            : workWords("who.verified"),
          origins: who.verified
            ? who.origins.map((origin) => phoneSentence(agentWhoOriginParts(origin)))
            : [],
          verified: who.verified,
          warning: agentConsentWarning(who.verified, facts?.expected === true),
        }}
      />
    </>
  );
}
