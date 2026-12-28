import { useWebAnswer } from "./answer-place.js";
import { useExpiryClock } from "./use-expiry-clock.js";
import { agentAskAnswers, requestDecision } from "@opensteer/client/host";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { Request } from "@opensteer/core";
import {
  cardUseConsent,
  cardUseEmpty,
  cardUseNoCard,
  cardUseOutcome,
  cardUseTitle,
  cardChoiceLabel,
  mutationIdempotencyKey,
  passwordSignInExpiry,
} from "@opensteer/client/host";
import {
  useHostSignIn,
  VaultMac,
  useVaultMacName,
  type PasswordSignInRequestClient,
} from "./thread-password-sign-in-action.js";
import { outcomeWords, runAction } from "./use-action.js";

export function CardUseRequestBody({
  client,
  disabled,
  request,
}: {
  readonly client: PasswordSignInRequestClient;
  readonly disabled: boolean;
  readonly request: Request;
}) {
  const pending = request.status === "pending";
  const chooser = useHostSignIn(client, pending && !disabled ? request.id : null);
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = useExpiryClock(
    pending
      ? request.payload.kind === "browser.password-sign-in"
        ? request.payload.expiresAt
        : undefined
      : undefined,
  );
  const declineKey = useRef<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const name = useId();
  const stage = chooser.state?.stage;
  const cards = chooser.state?.stage === "card-approval" ? chooser.state.cards : [];
  const chosen = cards.length === 1 ? cards[0] : cards.find(({ id }) => id === chosenId);
  const delay = useWebAnswer(request, JSON.stringify([stage, chosen?.id, chosen?.revision]));
  const mac = useVaultMacName(
    request.payload.kind === "browser.password-sign-in"
      ? request.payload
      : { computerName: "", runnerId: "" },
  );
  useEffect(() => {
    if (stage !== "card-approval") return;
    const active = document.activeElement;
    if (
      (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) &&
      !root.current?.contains(active)
    )
      return;
    root.current?.querySelector<HTMLElement>("input")?.focus();
  }, [stage]);
  if (request.payload.kind !== "browser.password-sign-in") return null;
  const payload = request.payload;
  const outcome = cardUseOutcome(request);
  if (outcome) return <p role="status">{outcome.text}</p>;
  // Asked with no card saved on the Mac: the card says so and offers only Not now.
  const nothingSaved = stage === "card-approval" && cards.length === 0;
  const expired = Date.parse(payload.expiresAt) <= now.getTime();
  const locked = disabled || busy || stage === "authorized";
  async function respond(allow: boolean) {
    const reviewed = delay.read();
    if (!reviewed || locked || (allow && (!chosen || expired || stage !== "card-approval"))) return;
    setBusy(true);
    setError(null);
    declineKey.current ??= mutationIdempotencyKey(`card-use:${request.id}`);
    const idempotencyKey = allow
      ? mutationIdempotencyKey(`card-use:${request.id}`)
      : declineKey.current;
    const outcome = await runAction(client, {
      label: "send your answer",
      done: "sent",
      happened: "your answer was sent",
      execute: () =>
        client.dispatch({
          type: "browser.password-sign-in.respond",
          ...requestDecision(reviewed),
          idempotencyKey,
          decision:
            allow && chosen
              ? {
                  kind: "approve-card",
                  cardId: chosen.id,
                  revision: chosen.revision,
                  permissionVersion: 7,
                }
              : { kind: "decline" },
        }),
    });
    if (outcome.kind !== "confirmed") {
      setError(outcomeWords(outcome));
      chooser.retry();
      setBusy(false);
      return;
    }
    const result = outcome.value;
    if (result.type === "browser.password-sign-in.respond") {
      if (result.card) chooser.apply(result.card);
      if (result.message) setError(result.message);
      if (result.status === "pending" && allow) setBusy(false);
    }
  }
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.repeat || event.nativeEvent.isComposing) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      void respond(false);
    }
    if (event.key === "Enter" && !event.shiftKey && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault();
      void respond(true);
    }
  }
  return (
    <div className="sign-in-card" ref={root} onKeyDown={keyDown}>
      <p className="sign-in-card__lead">
        {nothingSaved ? cardUseNoCard(mac) : cardUseTitle(payload.site)}
      </p>
      <div className="action-field">
        <span className="eyebrow eyebrow--micro">Agent’s reason</span>
        <span>{payload.reason}</span>
      </div>
      {nothingSaved ? null : <VaultMac payload={payload} />}
      {stage === "card-approval" ? (
        cards.length === 0 ? (
          <p>{cardUseEmpty(mac)}</p>
        ) : (
          <fieldset className="account-choice__list">
            <legend>Choose a card</legend>
            {cards.map((card) => (
              <label className="account-choice__option" key={card.id}>
                <input
                  type="radio"
                  name={name}
                  checked={chosen?.id === card.id}
                  disabled={locked || expired}
                  onChange={() => setChosenId(card.id)}
                />
                {cardChoiceLabel(card)}
              </label>
            ))}
          </fieldset>
        )
      ) : (
        <p role="status">
          {stage === "gone"
            ? "This card use is no longer running."
            : stage === "authorized"
              ? "Allowed card use"
              : "Loading cards…"}
        </p>
      )}
      {/* An ended card use says only what is true now: no deadline it no longer has. */}
      {stage === "gone" || nothingSaved ? null : (
        <p>{cardUseConsent(payload.site, payload.expiresAt)}</p>
      )}
      {/* Gone has no time left on it: never "no longer running" beside "Expires in". */}
      {stage === "gone" ? null : (
        <span className="sign-in-card__expiry">{passwordSignInExpiry(payload.expiresAt, now)}</span>
      )}
      {chooser.readError ? (
        <p role="alert">
          {chooser.readError}{" "}
          <button className="btn" onClick={chooser.retry}>
            Try again
          </button>
        </p>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
      <div {...delay.bind} className="action-buttons">
        <button className="btn" disabled={locked} onClick={() => void respond(false)}>
          {agentAskAnswers.notNow}
        </button>
        {chosen ? (
          <button
            className="btn btn--primary"
            disabled={locked || expired}
            onClick={() => void respond(true)}
          >
            {agentAskAnswers.allow}
          </button>
        ) : null}
      </div>
    </div>
  );
}
