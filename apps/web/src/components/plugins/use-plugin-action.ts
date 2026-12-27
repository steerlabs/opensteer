import { useState } from "react";
import { useShell } from "../app-shell.js";
import { act, failureWords } from "../use-action.js";

/** Runs a person's action once at a time, with its failure shown where they acted. */
export function usePluginAction() {
  const { hostClient } = useShell();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = (key: string, action: () => Promise<unknown>) => {
    if (pending) return;
    setPending(key);
    setError(null);
    void act(hostClient, { label: "change this", done: "changed" }, action)
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(null));
  };
  return { pending, error, run };
}
