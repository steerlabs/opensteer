import type { BrowserProfileId, BrowserSourceId } from "@opensteer/core";
import type { BrowserSourceReconnectReason } from "@opensteer/protocol/browser-sources";
import { useEffect, useRef, useState } from "react";
import { clientScopeKey } from "../connections/connection-controller.js";
import type { PopUps } from "../feedback/pop-ups.js";
import { updateAfterCopyRefusal } from "../host/browser-update.js";
import { createClientAction } from "../actions/client-action.js";
import { failureSentence, presentClientIssue, type ClientIssue } from "../feedback/client-issue.js";
import {
  browserSignInCopyResultWords,
  type BrowserProfileSettingsRow,
} from "../host/browser-profile-settings.js";
import { createNamedProfile } from "../host/connected-agents.js";
import type { BrowserProfileSummary, HostClient } from "../host/client.js";
import { mutationIdempotencyKey, unwrapRpcResult } from "../host/rpc-result.js";
import { accessRead } from "../access/client.js";
import { accessCopy } from "../access/copy.js";
import { useClientRead } from "./use-client-read.js";
import { chromeSkipWords, skippedChromeSignIn } from "../host/browser-sign-in.js";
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

type CopyNotices = Pick<PopUps, "done" | "failed">;
const settings = new WeakMap<HostClient, CopyNotices>();

// The request may belong to the new-profile form or to a row that has since closed.
// Only its first matching Home attempt can silence the reply and its completion notice.
type CopyStatus = NonNullable<BrowserProfileSettingsRow["signInCopy"]>;
type PendingCopy = { observe: (copy: CopyStatus) => void; dismiss: (id: string) => void };
const pendingCopies = new WeakMap<HostClient, Set<PendingCopy>>();

/** Only the window that asked, and only if its profile list has since closed. */
export function useProfileCopyNotices(client: HostClient, notices: CopyNotices, visible = true) {
  useEffect(() => {
    if (!visible) return;
    settings.set(client, notices);
    return () => {
      settings.delete(client);
    };
  }, [client, notices, visible]);
}

export function useBrowserSignInCopy(client: HostClient) {
  const [pendingTo, setPendingTo] = useState<string | null>(null);
  const [result, setResult] = useState<{
    to: string;
    previous?: string | null;
    updateFor?: { from: string; reason: string | undefined; attemptId: string | undefined };
    outcome?: ReturnType<typeof browserSignInCopyResultWords>;
    error?: string;
    /** Only for a known outdated browser with an approved replacement. Never repeats the copy. */
    update?: { readonly name: string; readonly pending: boolean; readonly reopen: () => void };
  } | null>(null);
  const receipt = useRef<AbortController | null>(null);
  useEffect(() => () => receipt.current?.abort(), [client]);
  const clear = () => {
    receipt.current?.abort();
    setPendingTo(null);
    setResult(null);
  };
  const offerUpdate = (
    to: string,
    previous: string | null,
    from: string,
    reason: string | undefined,
    approved: NonNullable<Awaited<ReturnType<typeof updateAfterCopyRefusal>>>,
    signal: AbortSignal,
    // A later refusal can have the same endpoints and reason while the check is in flight.
    attemptId = client
      .getSnapshot()
      .browserSignInCopies?.find((c) => c.to === to && c.from === from && c.id !== previous)?.id,
  ) => {
    const followUp = { to, previous, updateFor: { from, reason, attemptId } };
    const { name } = approved;
    let started = false;
    const reopen = () => {
      if (started || signal.aborted) return;
      started = true;
      setPendingTo(to);
      setResult({ ...followUp, update: { name, pending: true, reopen } });
      void approved.reopen().then((status) => {
        if (signal.aborted) return;
        setPendingTo(null);
        if (status === "opened") {
          setResult({
            ...followUp,
            outcome: {
              summary: name + " reopened with the update.",
              note: "Select a source again to copy sign-ins.",
            },
          });
          return;
        }
        const error =
          status === "busy"
            ? name + " is still in use. Try again when it’s idle."
            : status === "none"
              ? "This browser update is no longer available."
              : "Couldn’t confirm the update. Check the browser before trying again.";
        setResult({ ...followUp, error });
      });
    };
    setResult({ ...followUp, update: { name, pending: false, reopen } });
  };
  const copy = async (from: string, target: Target) => {
    const to = target.id;
    const previous =
      client.getSnapshot().browserSignInCopies?.find((copy) => copy.to === to)?.id ?? null;
    const notices = settings.get(client);
    const scope = clientScopeKey(client.connection.getSnapshot().scope);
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
    clear();
    setPendingTo(to);
    const request = (receipt.current = new AbortController());
    const { signal } = request;
    const pending = pendingCopies.get(client) ?? new Set<PendingCopy>();
    pendingCopies.set(client, pending);
    const sameScope = () => scope === clientScopeKey(client.connection.getSnapshot().scope);
    let attempt: string | undefined;
    const waiting: PendingCopy = {
      observe(saved) {
        if (saved.from === from && saved.to === to && saved.id !== previous && sameScope())
          attempt ??= saved.id;
      },
      dismiss(id) {
        if (attempt !== id) return;
        pending.delete(waiting);
        if (receipt.current === request) clear();
      },
    };
    pending.add(waiting);
    // Closing the form aborts its UI but still allows a notice. Done retires both.
    const canReport = () => pending.has(waiting) && sameScope();
    try {
      const answer = await action.run(undefined);
      if (!canReport()) return;
      if (answer.kind === "confirmed" && answer.value?.type === "browser.sign-in.copy") {
        const notify = notices && !settings.has(client);
        if (signal.aborted && !notify) return;
        const outcome = browserSignInCopyResultWords(answer.value, target.name);
        if (!signal.aborted) setResult({ to, previous, outcome });
        if (notify) {
          if (answer.value.storage?.some((site) => site.reason === "unknown"))
            notices.failed("Check the copy in Browser profiles before copying again.");
          else notices.done(`${target.name} · ${outcome.summary}`);
        }
      } else {
        const error =
          answer.kind !== "confirmed" && answer.issue
            ? copyRefusal(answer.issue)
            : answer.kind === "not-sent"
              ? "Copy cancelled."
              : "Couldn’t confirm the sign-ins were copied.";
        if (!signal.aborted && answer.kind === "rejected" && answer.issue?.code === "rejected") {
          const approved = await updateAfterCopyRefusal(
            client,
            from,
            target,
            answer.issue.reason,
            signal,
          );
          if (!canReport()) return;
          if (approved && !signal.aborted)
            return offerUpdate(to, previous, from, answer.issue.reason, approved, signal, attempt);
        }
        const uncertain = answer.kind === "unconfirmed" || answer.kind === "confirmed";
        if (notices && !settings.has(client) && answer.kind !== "not-sent")
          notices.failed(
            uncertain ? "Check the copy in Browser profiles before copying again." : error,
          );
        if (signal.aborted) return;
        setResult({
          to,
          previous,
          error: uncertain ? error + " Check the profile before copying again." : error,
        });
      }
    } finally {
      pending.delete(waiting);
      action.dispose();
      if (receipt.current === request) setPendingTo(null);
    }
  };
  return { clear, copy, pending: pendingTo !== null, pendingTo, result };
}

type CopyResult = NonNullable<ReturnType<typeof useBrowserSignInCopy>["result"]>;

function savedCopyResult(
  target: BrowserProfileSettingsRow,
  copy: CopyStatus,
  details: boolean,
): CopyResult {
  const { to, state, result, reason } = copy;
  if (result && (state === "done" || state === "unknown")) {
    const time =
      copy.settledAt &&
      new Date(copy.settledAt).toLocaleTimeString(undefined, {
        hour: "numeric",
        minute: "2-digit",
      });
    const allSites = details || state === "unknown";
    const { summary, note } = browserSignInCopyResultWords(result, target.profile.name, {
      time,
      allSites,
    });
    return {
      to,
      outcome: {
        summary,
        note: allSites ? note : null,
      },
    };
  }
  const error =
    state === "failed"
      ? copyRefusal({
          code: reason === "runner_offline" ? "action-failed" : "rejected",
          reason: reason ?? "conflict",
          done: "copied",
          action: "copy sign-ins",
        })
      : "Couldn’t confirm the sign-ins were copied. Check the profile before copying again.";
  return { to, error };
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
  const saved = target.signInCopy;
  const access = useClientRead(editing ? accessRead(client) : null);
  const profile = access.data?.reach?.browsers.find((b) => b.profileId === target.profile.id);
  const agents =
    profile?.agents
      .filter((a) => profile.withoutAsking?.includes(a.connectionId))
      .map((a) => a.name) ?? [];
  const warning =
    access.issue || !profile?.withoutAsking
      ? accessCopy.possibleSignIns
      : profile.withoutAsking.length
        ? accessCopy.copiedSignIns(agents)
        : null;
  useEffect(() => {
    if (saved) for (const request of pendingCopies.get(client) ?? []) request.observe(saved);
  }, [client, saved]);
  const running = saved?.state === "running";
  const chrome = running && saved.from.startsWith("bsr_");
  const check = editing || (menuOpen && rows.length === 1) || chrome;
  const { available, options, notice } = useSignInSources(
    client,
    check || running ? rows.filter((row) => row.profile.id !== target.profile.id) : [],
    check,
  );
  const { copy, clear, pending: sending, result } = useBrowserSignInCopy(client);
  const [editingAfter, setEditingAfter] = useState<string>();
  // The Home may have settled a copy before the originating window gets its reply.
  const pending = running || (sending && !result?.update && (!saved || saved.id === editingAfter));
  const [detailsFor, setDetailsFor] = useState<string>();
  const [dismissed, setDismissed] = useState<string>();
  const [dismissError, setDismissError] = useState<string>();
  // Opening another copy supersedes the receipt from creation, even once Done is pressed.
  const [source, setFrom] = useState<string | null>(null);
  const from = source ?? "";
  const selected = available.find((option) => option.id === from);
  const local = source === null ? created : result;
  const [replaced, setReplaced] = useState<CopyResult>();
  const newer = saved && saved.id !== local?.previous;
  useEffect(() => {
    if (newer && local) setReplaced(local);
  }, [newer, local]);
  const showSaved =
    saved && saved.id !== dismissed && (!editing || saved.id !== editingAfter) && (!local || newer);
  const updateFor = local?.updateFor;
  const sameRefusal =
    showSaved &&
    saved.state === "failed" &&
    updateFor &&
    updateFor.from === saved.from &&
    updateFor.reason === saved.reason &&
    (!updateFor.attemptId || updateFor.attemptId === saved.id);
  const details = saved?.id === detailsFor;
  const receipt = showSaved
    ? savedCopyResult(target, saved, details)
    : local !== replaced
      ? local
      : null;
  const label = running
    ? (options.find((option) => option.id === saved.from)?.label ??
      (chrome ? "Chrome" : "another profile"))
    : null;
  const ready = !pending && !result && !!selected;
  const hint =
    from && !selected
      ? "Choose another source."
      : `${selected ? copyScope(selected) + " " : ""}Replaces matching sign-ins in ${profileLabel(target)}.${warning ? " " + warning : ""}`;
  return {
    available,
    options,
    from,
    hint,
    pending,
    pendingWords: label ? `Copying sign-ins from ${label}…` : "Copying sign-ins…",
    result: sameRefusal ? local : receipt,
    saved: !!showSaved,
    details:
      showSaved &&
      saved.state === "done" &&
      saved.result &&
      (saved.result.skipped.length ||
        saved.result.storage?.length ||
        saved.result.limitedAccess?.length)
        ? {
            label: details ? "Hide details" : "Details",
            toggle: () => setDetailsFor(details ? undefined : saved.id),
          }
        : null,
    dismissError: showSaved && dismissError === saved.id,
    dismiss: () => {
      clear();
      if (!showSaved) return;
      for (const request of pendingCopies.get(client) ?? []) request.dismiss(saved.id);
      setDismissed(saved.id);
      setDismissError(undefined);
      void client
        .dispatch({
          type: "browser.sign-in.copy.dismiss",
          attemptId: saved.id,
          idempotencyKey: mutationIdempotencyKey("dismiss-copy"),
        })
        .catch(() => {
          setDismissed((current) => (current === saved.id ? undefined : current));
          setDismissError(saved.id);
        });
    },
    ready,
    notice,
    offered: rows.length > 1 || available.length > 0,
    choose: (id: string) => {
      clear();
      setEditingAfter(saved?.id);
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
    const id = await createNamedProfile(client, {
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

/** Read the current permission even if another window answered the earlier question. */
export function useSkippedChromeSignIn(
  client: Pick<HostClient, "connection" | "rpc">,
  site: string | null,
  value: unknown,
) {
  const skipped = site && skippedChromeSignIn(value);
  const read = useHostRead(
    skipped
      ? async () =>
          unwrapRpcResult(await client.rpc["browser.sources.get"]({})).sites.some(
            (grant) => grant.site === site,
          )
      : null,
    "skipped-chrome:" + site,
    client,
  );
  return skipped ? chromeSkipWords(read.data === true) : null;
}
