import { useAgentEditor } from "./agent-access-editor.js";
import { useOpenAccess } from "./access-settings.js";
import { classifyClientFailure } from "@opensteer/client/connections";
import {
  connectionAccessModeOptions,
  connectionModeDescriptions,
  isPresenceCancelled,
  agentClaim,
  agentConsentHeading,
  agentWhoOriginParts,
  phoneSentence,
  workWords,
  agentBrowserOptions,
  agentHomeName,
  agentSignInFacts,
  agentWords,
  answerAgentConnection,
  signInAgentPart,
  signInCodeInput,
  signInCodeRefusal,
  connectedAgentIdentity,
  connectionDestination,
  consentVerificationChanged,
  createDedicatedProfile,
  grantFromDraft,
  unwrapRpcResult,
  type AgentGrantDraft,
  type HostClient,
  type HostSnapshot,
  type SentencePart,
  agentSentence,
  consentFinePrintId,
} from "@opensteer/client/host";
import {
  useAgentAppOptions,
  useAgentPluginOptions,
  useAgentSignIns,
  useConnectedAgents,
  useHostSelector,
} from "@opensteer/client/react";
import type { ThreadAccessMode } from "@opensteer/core";
import type { AgentConnectionConsent } from "@opensteer/protocol";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AgentAuthorizationForm } from "./agent-authorization-form.js";
import { agentAuthorizationFinePrint } from "./agent-authorization-form.types.js";
import { AgentGrantSheetPage } from "./agent-grant-sheet.js";
import {
  agentGrantSections,
  agentModeSection,
  type AgentGrantSheet,
} from "./agent-grant-sections.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";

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

const selectProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;
const selectHomes = (snapshot: HostSnapshot) => snapshot.browserProfileHomes;
const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;
const selectIdentity = (snapshot: HostSnapshot) => snapshot.identityConfig;

function AgentAuthorization(props: {
  readonly deploymentId: string;
  readonly host: HostClient;
  readonly requestId: string;
}) {
  const navigation = useNavigation();
  const { deploymentId, host, requestId } = props;
  const signIns = useAgentSignIns(host);
  const agents = useConnectedAgents(host);
  const profiles = useHostSelector(host, selectProfiles);
  const homes = useHostSelector(host, selectHomes);
  const machines = useHostSelector(host, selectMachines);
  const identityConfig = useHostSelector(host, selectIdentity);
  const browser = agentBrowserOptions({
    browserProfiles: profiles,
    ...(homes === undefined ? {} : { browserProfileHomes: homes }),
    machines,
  });
  const home = agentHomeName({ machines, identityConfig });
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const grantsAvailable = load.kind === "ready" && load.consent.grantsAvailable === true;
  const [label, setLabel] = useState("");
  const [mode, setMode] = useState<ThreadAccessMode>("approval-required");
  const [draft, setDraft] = useState<AgentGrantDraft | null>(null);
  const [sheet, setSheet] = useState<AgentGrantSheet | null>(null);
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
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
  // A retried approval reuses the profile the first attempt created.
  const createdProfile = useRef<string | null>(null);
  const mounted = useRef(true);
  // The device lists and accounts are read once this flow can choose things.
  const editor = useAgentEditor(host, grantsAvailable);
  const openAccess = useOpenAccess(deploymentId);
  const apps = useAgentAppOptions(host, grantsAvailable && !editor);
  const plugins = useAgentPluginOptions(host, grantsAvailable && !editor);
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
        setLoad(
          classifyClientFailure(failure).code === "not_found"
            ? { kind: "expired" }
            : { kind: "failed" },
        );
      });
    return () => controller.abort();
  }, [attempt, host, requestId]);

  const canCreate = browser.homes === null || browser.homes.length > 0;
  const chosen: AgentGrantDraft = draft ?? {
    scope: editor ? "everything" : "selected",
    tasks: false,
    resources: [],
    newProfile: !editor && canCreate ? { homeRunnerId: browser.defaultHome } : null,
  };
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
  const decide = async (approve: boolean) => {
    if (load.kind !== "ready" || busy !== null || (approve && !label.trim())) return;
    if (approve && (code.length !== 6 || (editor && !editor.valid(chosen, mode)))) return;
    const { consent } = load;
    setBusy(approve ? "allow" : "deny");
    setError(null);
    setChanged(false);
    setCodeWrong(false);
    try {
      let grant;
      if (approve && grantsAvailable) {
        if (chosen.scope === "selected" && chosen.newProfile && !createdProfile.current) {
          try {
            createdProfile.current = await createDedicatedProfile(host, {
              name: label,
              homeRunnerId: chosen.newProfile.homeRunnerId,
            });
          } catch {
            if (!mounted.current) return;
            setBusy(null);
            setError(agentWords("consent.error.newProfile"));
            return;
          }
        }
        grant = grantFromDraft(
          chosen,
          chosen.scope === "selected" && chosen.newProfile
            ? (createdProfile.current ?? undefined)
            : undefined,
        );
      }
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
              ...(grant ? { grant } : {}),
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
      const classified = classifyClientFailure(failure);
      if (classified.code === "conflict") setLoad({ kind: "answered" });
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
      setLoad(
        classifyClientFailure(failure).code === "not_found"
          ? { kind: "expired" }
          : { kind: "failed" },
      );
    }
    setBusy(null);
  }

  if (load.kind === "loading") return <AgentAuthorizationForm kind="loading" />;
  if (load.kind !== "ready")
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
  const identity = connectedAgentIdentity(
    {
      label,
      clientName: consent.clientName,
      ...(consent.identity ? { identity: consent.identity } : {}),
      ...(consent.identityAtConsent ? { identityAtConsent: consent.identityAtConsent } : {}),
    },
    consent.redirectUri,
  );
  const who = identity.who;
  const heading = agentConsentHeading(who);
  // The Home's verified name is a name; with none, Opensteer's own words for it.
  const agent: SentencePart = heading.mark ? { name: heading.title } : workWords("who.thisAgent");
  // Inside a sentence: its verified name, or the name it gave itself.
  const named = signInAgentPart(identity);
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
  const facts = agentSignInFacts(signIns, consent.requestId);
  const disabled = busy !== null;
  const context = {
    agent,
    home,
    browser,
    machines,
    apps,
    plugins,
    disabled,
  };
  return (
    <>
      <AgentAuthorizationForm
        kind="ready"
        selectionInvalid={editor !== null && !editor.valid(chosen, mode)}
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
        destination={who.verified ? null : connectionDestination(consent.redirectUri)}
        expected={
          facts?.expected
            ? phoneSentence(agentSentence("consent.expected", { agent: named }))
            : null
        }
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
        error={error}
        finePrint={
          grantsAvailable
            ? phoneSentence(agentSentence(consentFinePrintId(chosen.scope, mode), { agent }))
            : agentAuthorizationFinePrint
        }
        label={label}
        mark={
          heading.mark
            ? { providerId: identity.providerId, initial: Array.from(heading.title)[0] ?? "A" }
            : null
        }
        mode={mode}
        // A connected agent's work never runs with the person's engine settings,
        // so each mode reads as it does for a connection.
        modes={connectionAccessModeOptions("agent").map((option) => ({
          ...option,
          description: connectionModeDescriptions[option.mode],
        }))}
        notice={changed ? agentWords("consent.error.verificationChanged") : null}
        onAllow={() => void decide(true)}
        onDeny={() => void decide(false)}
        onLabel={setLabel}
        onMode={setMode}
        sections={
          editor
            ? editor.sections({
                draft: chosen,
                mode,
                disabled,
                agent,
                open: openAccess,
                createProfile: true,
                onChange: setDraft,
                onMode: setMode,
              })
            : grantsAvailable
              ? [
                  ...agentGrantSections({
                    ...context,
                    draft: chosen,
                    mode,
                    onScope: (scope) => setDraft({ ...chosen, scope }),
                    onOpen: setSheet,
                    onChange: setDraft,
                  }),
                  agentModeSection({
                    mode,
                    disabled,
                    onMode: setMode,
                  }),
                ]
              : null
        }
        title={heading.title}
        who={{
          heading: heading.claimParts
            ? phoneSentence(heading.claimParts)
            : workWords("who.verified"),
          origins: who.verified
            ? who.origins.map((origin) => phoneSentence(agentWhoOriginParts(origin)))
            : [],
          verified: who.verified,
          // Nobody chose to connect it from Opensteer: said so, in place of the Home's warning.
          warning: facts
            ? phoneSentence(agentSentence("consent.unexpected", { agent: named }))
            : who.warning,
        }}
      />
      {sheet === null || !grantsAvailable ? null : (
        <AgentGrantSheetPage
          context={context}
          draft={chosen}
          onChange={setDraft}
          onClose={() => setSheet(null)}
          // A flow pushes no page: an empty list says what to change on a device instead.
          onOpenDevices={null}
          sheet={sheet}
        />
      )}
    </>
  );
}
