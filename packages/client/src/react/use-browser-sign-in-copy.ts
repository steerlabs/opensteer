import type { BrowserProfileId, BrowserSourceId } from "@opensteer/core";
import type { BrowserSourceReconnectReason } from "@opensteer/protocol/browser-sources";
import { useState } from "react";
import { createClientAction } from "../actions/client-action.js";
import { failureSentence, presentClientIssue, type ClientIssue } from "../feedback/client-issue.js";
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

function profileLabel({ profile, device }: BrowserProfileSettingsRow) {
  return device ? `${profile.name} (${device.name})` : profile.name;
}

function copyScope(source: ReturnType<typeof useSignInSources>["available"][number]) {
  const scope =
    "chrome" in source
      ? "Copies cookies for all sites Chrome can share."
      : "Copies cookies and other data for all available sites.";
  return `${scope} Some sites require a new sign-in on each computer.`;
}

function chromeUnavailable(reason?: BrowserSourceReconnectReason | null) {
  if (reason === "update-required")
    return { label: "update required", notice: "Chrome’s Opensteer extension needs an update." };
  if (reason === "route-changed")
    return { label: "reconnect", notice: "Chrome needs to reconnect." };
  return { label: "offline", notice: "Chrome is offline." };
}

export function useSignInSources(
  client: HostClient,
  rows: readonly BrowserProfileSettingsRow[],
  enabled: boolean,
) {
  const read = useHostRead(
    enabled
      ? async () => unwrapRpcResult(await client.rpc["browser.sources.get"]({})).sources
      : null,
    "browser-sign-in-sources",
    client,
  );
  const chrome = read.error ? [] : (read.data ?? []);
  const profiles = rows.map((row) => ({
    identity: row.identity,
    id: row.profile.id,
    label: profileLabel(row),
  }));
  const options = [
    ...profiles,
    ...chrome.map(({ connected, id, name, reconnectReason }) => ({
      chrome: true,
      disabled: !connected,
      id,
      label: connected
        ? chromeLabel(name)
        : `${chromeLabel(name)} (${chromeUnavailable(reconnectReason).label})`,
    })),
  ];
  const available = options.filter((option) => !("disabled" in option && option.disabled));
  const notice = !enabled
    ? null
    : read.error
      ? "Couldn’t load Chrome profiles."
      : read.loading
        ? "Checking Chrome…"
        : chrome.length && !chrome.some((source) => source.connected)
          ? chromeUnavailable(chrome.length === 1 ? chrome[0]?.reconnectReason : null).notice
          : null;
  return { available, options, profiles, notice };
}

type Target = Pick<BrowserProfileSummary, "id" | "name">;

function copyRefusal(issue: ClientIssue) {
  if (issue.code === "action-failed" && issue.reason === "runner_offline")
    return "Couldn’t reach a browser. Check that both browsers are online.";
  if (issue.code === "rejected" && (issue.reason === "bad_request" || issue.reason === "conflict"))
    return "Couldn’t copy sign-ins. Sign in on the site instead.";
  return failureSentence(presentClientIssue(issue));
}

export function useBrowserSignInCopy(client: HostClient) {
  const [pendingTo, setPendingTo] = useState<string | null>(null);
  const [result, setResult] = useState<{
    to: string;
    outcome?: ReturnType<typeof browserSignInCopyResultWords>;
    error?: string;
    /** Only for a known outdated browser with an approved replacement. Never repeats the copy. */
    update?: { readonly name: string; readonly pending: boolean; readonly reopen: () => void };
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
    setPendingTo(to);
    clear();
    try {
      const answer = await action.run(undefined);
      if (answer.kind === "confirmed" && answer.value?.type === "browser.sign-in.copy") {
        setResult({ to, outcome: browserSignInCopyResultWords(answer.value, target.name) });
      } else {
        const error =
          answer.kind !== "confirmed" && answer.issue
            ? copyRefusal(answer.issue)
            : answer.kind === "not-sent"
              ? "Copy cancelled."
              : "Couldn’t confirm the sign-ins were copied.";
        const uncertain = answer.kind === "unconfirmed" || answer.kind === "confirmed";
        setResult({
          to,
          error: uncertain ? error + " Check the profile before copying again." : error,
        });
      }
    } finally {
      action.dispose();
      setPendingTo(null);
    }
  };
  return { clear, copy, pending: pendingTo !== null, pendingTo, result };
}

/** Only the row the person opened can be replaced. Never infer a source. */
export function useProfileSignIns(
  client: HostClient,
  rows: readonly BrowserProfileSettingsRow[],
  target: BrowserProfileSettingsRow,
  menuOpen: boolean,
  editing: boolean,
  created?: ReturnType<typeof useBrowserSignInCopy>["result"],
) {
  // With a single profile only Chrome could supply another choice.
  const check = editing || (menuOpen && rows.length === 1);
  const { available, options, notice } = useSignInSources(
    client,
    check ? rows.filter((row) => row.profile.id !== target.profile.id) : [],
    check,
  );
  const { copy, clear, pending, result } = useBrowserSignInCopy(client);
  // Opening another copy supersedes the receipt from creation, even once Done is pressed.
  const [source, setFrom] = useState<string | null>(null);
  const from = source ?? "";
  const selected = available.find((option) => option.id === from);
  const ready = !pending && !result && !!selected;
  const hint =
    from && !selected
      ? "Choose another source."
      : `${selected ? copyScope(selected) + " " : ""}Replaces matching sign-ins in ${profileLabel(target)}.`;
  return {
    available,
    options,
    from,
    hint,
    pending,
    result: source === null ? created : result,
    dismiss: clear,
    ready,
    notice,
    offered: rows.length > 1 || available.length > 0,
    choose: (id: string) => {
      clear();
      setFrom(id);
    },
    submit: () => {
      if (ready) void copy(from, target.profile);
    },
  };
}

/** Only an explicit choice and a confirmed create receipt can start a copy. */
export function useNewProfileSignIns(
  client: HostClient,
  rows: readonly BrowserProfileSettingsRow[],
  enabled: boolean,
) {
  const { available } = useSignInSources(client, rows, enabled);
  const { copy, pending, pendingTo, result } = useBrowserSignInCopy(client);
  // A refresh can move the default computer even while this form is open.
  const [{ from, destination }, setSource] = useState<{ from: string; destination: string | null }>(
    { from: "", destination: null },
  );
  const choose = (from: string, home: string | null = null) =>
    setSource({ from, destination: home });
  const sources = enabled ? available : [];
  const selected = sources.find((o) => o.id === from);
  const choices = [{ id: "", label: "None" }, ...sources];
  const forHome = (home: string | null) => {
    const changed = !!from && home !== destination;
    const unavailable = changed || (!!from && !selected);
    const hint = changed
      ? "The computer changed. Choose a source again or select None."
      : unavailable
        ? "Choose another source."
        : selected
          ? copyScope(selected)
          : null;
    return { unavailable, hint, onChoose: (id: string) => choose(id, home) };
  };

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
  return { choices, choose, create, from, forHome, pending, pendingTo, result };
}
