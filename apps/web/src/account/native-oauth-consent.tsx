import { useState } from "react";
import { unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import { desktopReturn, openDesktopAppLabel } from "@opensteer/core";
import { consumeNativeOAuthQuery, withoutNativeOAuthQuery } from "./native-oauth-query.js";
import { ErrorNotice, OnboardingCard } from "../components/onboarding-card.js";
import { Icon } from "../components/icon.js";
import { act, failureWords } from "../components/use-action.js";

export function useNativeOAuthQuery(): string | null {
  const [query] = useState(() =>
    consumeNativeOAuthQuery(
      window.location,
      (url, state) => window.history.replaceState(state, "", url),
      window.history.state,
    ),
  );
  return query;
}

export function NativeOAuthConsent({
  oauthQuery,
  rpc,
}: {
  readonly oauthQuery: string;
  readonly rpc: Pick<HostClient["rpc"], "auth.native.complete">;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The desktop app's address this tab was sent to, which leaves the tab here to say so. */
  const [sentTo, setSentTo] = useState<string | null>(null);
  async function complete(accept: boolean) {
    if (pending) return;
    setError(null);
    setPending(true);
    try {
      const { url } = await act(null, { label: "finish signing in" }, async () =>
        unwrapRpcResult(await rpc["auth.native.complete"]({ accept, oauthQuery })),
      );
      window.history.replaceState(withoutNativeOAuthQuery(window.history.state), "");
      if (desktopReturn(url)) setSentTo(url);
      window.location.assign(url);
    } catch (failure) {
      setError(
        `${failureWords(failure) ?? ""} Close this browser and start sign-in again in the Opensteer app.`.trim(),
      );
      setPending(false);
    }
  }
  const ended = sentTo === null ? null : desktopReturn(sentTo);
  if (sentTo !== null && ended)
    return (
      <OnboardingCard
        description={ended.detail}
        title={ended.title}
        titleId="native-authorization-heading"
      >
        <div className="onboarding__form">
          <a className="btn btn--primary" href={sentTo}>
            {openDesktopAppLabel}
          </a>
        </div>
      </OnboardingCard>
    );
  return (
    <OnboardingCard
      description="Allow the Opensteer app that sent you here to use Opensteer as you?"
      eyebrow="Authorization"
      footnote={
        <>
          <Icon name="shield" />
          <span>
            Allowing signs that app in as you, with everything you can do in Opensteer. You can sign
            it out any time from Settings.
          </span>
        </>
      }
      title="Sign in to Opensteer"
      titleId="native-authorization-heading"
    >
      <ErrorNotice message={error} />
      <div className="onboarding__form">
        <button
          className="btn btn--primary"
          disabled={pending}
          onClick={() => void complete(true)}
          type="button"
        >
          {pending ? "Authorizing…" : "Allow"}
        </button>
        <button
          className="btn btn--ghost"
          disabled={pending}
          onClick={() => void complete(false)}
          type="button"
        >
          Deny
        </button>
      </div>
    </OnboardingCard>
  );
}
