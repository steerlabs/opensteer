import { mainComputerWords, moveHereProblemLine } from "@opensteer/client/computers";
import type { DeploymentAccessSnapshot, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { useState } from "react";
import { act, failureWords } from "../use-action.js";

/** What the switch to this computer waits for, with the one button that helps; null while it goes on. */
export function useSwitchHere(
  bridge: OpensteerDesktopBridge | null,
  snapshot: Pick<DeploymentAccessSnapshot, "account" | "mainComputer"> | null,
) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const move = snapshot?.mainComputer?.move;
  const line = move ? moveHereProblemLine(move) : null;
  if (!bridge || !snapshot || !move || !line) return null;
  const button = (label: string, press: () => Promise<unknown>) => ({
    disabled: pending,
    label,
    run: () => {
      setPending(true);
      setError(null);
      void act(null, { label: "do this", done: "done" }, async () => void (await press()))
        .catch((reason: unknown) => setError(failureWords(reason)))
        .finally(() => setPending(false));
    },
  });
  if (snapshot.account.status === "authorizing")
    return {
      action: bridge.reopenSignIn
        ? button(mainComputerWords("moveHere.openAgain"), () => bridge.reopenSignIn!())
        : null,
      error,
      line: mainComputerWords("moveHere.inBrowser"),
    };
  return {
    action:
      move.problem === "sign-in"
        ? button(mainComputerWords("moveHere.signInAction"), () => bridge.reauthorize())
        : move.problem === "download" && bridge.retryMoveHere
          ? button(mainComputerWords("moveHere.tryAgain"), () => bridge.retryMoveHere!())
          : null,
    error,
    line,
  };
}
