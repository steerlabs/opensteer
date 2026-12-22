import { workspaceBrowsers, type HostClient } from "@opensteer/client/host";
import { browserPoolRefusalWords } from "@opensteer/client/feedback";
import { computerReasonWords } from "@opensteer/client/integrations";
import type { TabId, TabTarget } from "@opensteer/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { withOpeningViewport } from "../browser/browser-viewport.js";
import { closeOnPhone, openOnPhone } from "../browser/local-tabs.js";
import { preconnectRemotePageMedia } from "../browser/preconnect-remote-page-media.js";
import type { ActionLineValue } from "../ui/action-line.js";
import { actOnce, failureLine, outcomeLine } from "../ui/client-feedback.js";

/** One thing to open as a new tab. */
export interface OpenRequest {
  /** The row or tile that asked, which shows that it is opening. */
  readonly key: string;
  /** What a refusal calls it. */
  readonly name: string;
  readonly target: () => TabTarget | Promise<TabTarget>;
  /** The person typed this address themselves. */
  readonly typed?: boolean;
}

export interface TabOpener {
  readonly dismiss: () => void;
  /** The Guest page the Home needs a computer named for, asked for again once one is. */
  readonly guest: { readonly request: OpenRequest; readonly url: string } | null;
  readonly line: ActionLineValue | null;
  readonly open: (request: OpenRequest) => void;
  readonly openingKey: string | null;
  /** Says why something can't be opened, where a failed open is said. */
  readonly refuse: (text: string) => void;
}

interface Outcome {
  readonly tabId?: TabId;
  readonly guest?: TabOpener["guest"];
  readonly line?: ActionLineValue | null;
}

interface Config {
  readonly hereId: string | null;
  readonly hostClient: HostClient;
  readonly onOpened: (tabId: TabId) => void;
  readonly viewport: { width: number; height: number };
}

/**
 * Opens one new tab at a time and shows it once it exists; until then whoever asked stays in
 * front, and a refusal is said there. Editing what was asked for, or leaving, lets the request go:
 * its answer moves nothing, and the page it made closes.
 */
export function useTabOpener(config: Config): TabOpener {
  const [opening, setOpening] = useState<OpenRequest | null>(null);
  const [outcome, setOutcome] = useState<Outcome>({});
  const asked = useRef<AbortController | null>(null);
  const latest = useRef(config);
  latest.current = config;
  const settle = useCallback((next: Outcome) => {
    asked.current?.abort();
    asked.current = null;
    setOpening(null);
    setOutcome(next);
  }, []);
  const dismiss = useCallback(() => settle({}), [settle]);
  useEffect(() => () => asked.current?.abort(), []);
  const open = useCallback(
    (request: OpenRequest) => {
      if (asked.current !== null) return;
      const { signal } = (asked.current = new AbortController());
      setOpening(request);
      setOutcome({});
      const run = async (): Promise<Outcome | null> => {
        try {
          const target = await request.target();
          return signal.aborted ? null : await openTab(latest.current, request, target, signal);
        } catch (error) {
          return { line: failureLine(error, words, "open", failedWords) };
        }
      };
      void run().then((next) => {
        if (next === null || signal.aborted) return;
        asked.current = null;
        settle(next);
        if (next.tabId !== undefined) latest.current.onOpened(next.tabId);
      });
    },
    [settle],
  );
  const refusals = useRef(0);
  const refuse = useCallback(
    (text: string) =>
      settle({
        line: { haptic: "warning", key: `refused:${++refusals.current}`, text, tone: "muted" },
      }),
    [settle],
  );
  return {
    dismiss,
    guest: outcome.guest ?? null,
    line: outcome.line ?? null,
    open,
    openingKey: opening?.key ?? null,
    refuse,
  };
}

const words = { label: "open it", done: "opened", happened: "it opened" } as const;
/** What a page this phone's own browser could not make says. */
const failedWords = "Couldn’t open this page. Try again.";

async function openTab(
  config: Config,
  request: OpenRequest,
  asked: TabTarget,
  signal: AbortSignal,
): Promise<Outcome> {
  const { hostClient } = config;
  const target = withOpeningViewport(asked, config.viewport);
  // This phone's own browser opens it with or without a connection.
  const local = openOnPhone(hostClient, target);
  if (local !== null) {
    signal.addEventListener("abort", () => {
      void closeOnPhone(hostClient, local.tabId)?.catch(() => undefined);
    });
    await local.opened;
    return { tabId: local.tabId };
  }
  preconnectRemotePageMedia(hostClient, target, { localMachineId: config.hereId });
  const browsers = workspaceBrowsers(hostClient);
  const outcome = await actOnce(hostClient, words, () => {
    const browser = browsers.forTarget(target);
    return request.typed ? browser.openTab(target, { typed: true }) : browser.openTab(target);
  });
  if (outcome.kind === "confirmed") {
    const { tabId } = outcome.value;
    // A page always gets a tab of its own; an app, a window or a phone may have had one already.
    if (signal.aborted && target.kind === "page")
      void browsers.closeTabs([tabId]).catch(() => undefined);
    return { tabId };
  }
  const line = outcomeLine(outcome);
  const reason = outcome.kind === "rejected" ? outcome.issue?.reason : undefined;
  if (line === null || reason === undefined) return { line };
  if (
    reason === "browser-placement-ambiguous" &&
    target.kind === "page" &&
    !("profileId" in target)
  )
    return { guest: { request, url: target.url } };
  const said = computerReasonWords(reason, {
    machine: machineName(hostClient, target),
    phone: target.kind === "phone",
    target: request.name,
  });
  return { line: { ...line, text: browserPoolRefusalWords(reason) ?? said } };
}

function machineName(hostClient: HostClient, target: TabTarget): string {
  const id = "computerId" in target ? target.computerId : undefined;
  return (
    hostClient.getSnapshot().machines.find((machine) => machine.id === id)?.name ?? "This computer"
  );
}
