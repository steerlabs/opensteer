import type { BrowserProfileId, BrowserSourceId } from "@opensteer/core";
import { useState } from "react";
import { createClientAction } from "../actions/client-action.js";
import { failureSentence, presentClientIssue } from "../feedback/client-issue.js";
import {
  browserSignInCopyResultWords,
  type BrowserProfileSettingsRow,
} from "../host/browser-profile-settings.js";
import { createDedicatedProfile } from "../host/connected-agents.js";
import type { BrowserProfileSummary, HostClient } from "../host/client.js";
import { mutationIdempotencyKey, unwrapRpcResult } from "../host/rpc-result.js";
import { useHostRead } from "./use-host-read.js";

function chromeLabel(name: string) {
  if (name.startsWith("Chrome on ")) return `Chrome (${name.slice("Chrome on ".length)})`;
  if (name.startsWith("Chrome · ")) return `Chrome, ${name.slice("Chrome · ".length)}`;
  return /\bChrome\b/i.test(name) ? name : `Chrome, ${name}`;
}

export function useSignInSources(
  client: HostClient,
  rows: readonly BrowserProfileSettingsRow[],
  enabled: boolean,
) {
  const chrome =
    useHostRead(
      enabled
        ? async () => unwrapRpcResult(await client.rpc["browser.sources.get"]({})).sources
        : null,
      "browser-sign-in-sources",
      client,
    ).data ?? [];
  const profiles = rows.map(({ profile, device, identity }) => ({
    identity,
    id: profile.id,
    label: device ? `${profile.name} (${device.name})` : profile.name,
  }));
  const options = [
    ...profiles,
    ...chrome.map(({ connected, id, name }) => ({
      chrome: true,
      disabled: !connected,
      id,
      label: `${chromeLabel(name)}${connected ? "" : " (offline)"}`,
    })),
  ];
  const available = options.filter((option) => !("disabled" in option && option.disabled));
  return { available, profiles, options };
}

type Target = Pick<BrowserProfileSummary, "id" | "name">;

export function useBrowserSignInCopy(client: HostClient) {
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{
    to: string;
    outcome?: ReturnType<typeof browserSignInCopyResultWords>;
    error?: string;
    retry?: () => void;
  } | null>(null);
  const clear = () => setResult(null);
  const copy = async (from: string, target: Target) => {
    const to = target.id;
    const action = createClientAction(client, {
      key: "browser-sign-in-copy",
      label: "copy sign-ins",
      done: "copied",
      happened: "the sign-ins were copied",
      execute: () =>
        client.dispatch({
          from: from as BrowserSourceId | BrowserProfileId,
          idempotencyKey: mutationIdempotencyKey(`browser-sign-in-copy:${from}:${to}`),
          to: to as BrowserProfileId,
          type: "browser.sign-in.copy",
        }),
    });
    setPending(true);
    clear();
    try {
      const answer = await action.run(undefined);
      if (answer.kind === "confirmed" && answer.value?.type === "browser.sign-in.copy") {
        setResult({ to, outcome: browserSignInCopyResultWords(answer.value, target.name) });
      } else {
        const error =
          answer.kind !== "confirmed" && answer.issue
            ? failureSentence(presentClientIssue(answer.issue))
            : "Couldn’t confirm the sign-ins were copied.";
        const uncertain = answer.kind === "unconfirmed" || answer.kind === "confirmed";
        setResult({
          to,
          error: uncertain ? error + " Check the profile before copying again." : error,
          retry: () => void copy(from, target),
        });
      }
    } finally {
      action.dispose();
      setPending(false);
    }
  };
  return { clear, copy, pending, result };
}

/** Only an explicit choice and a confirmed create receipt can start a copy. */
export function useNewProfileSignIns(
  client: HostClient,
  rows: readonly BrowserProfileSettingsRow[],
  enabled: boolean,
) {
  const { available } = useSignInSources(client, rows, enabled);
  const { copy, pending, result } = useBrowserSignInCopy(client);
  const [from, choose] = useState("");
  const sources = enabled ? available : [];
  const selected = sources.find((o) => o.id === from);
  const unavailable = enabled && !!from && !selected;
  const choices = [{ id: "", label: "None" }, ...sources];
  const hint = unavailable
    ? "Choose another source."
    : selected
      ? "Some sites may ask you to sign in again."
      : null;

  const create = async (name: string, home: string | null, signal: AbortSignal) => {
    const id = await createDedicatedProfile(client, {
      name,
      homeRunnerId: home,
      idempotencyKey: mutationIdempotencyKey("browser-profile"),
    });
    if (signal.aborted) return;
    if (selected) void copy(selected.id, { id, name });
    choose("");
    return id;
  };
  return { choices, choose, create, from, hint, unavailable, pending, result };
}
