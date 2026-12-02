// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestView } from "@opensteer/client/host";
import type { ChromeConnectEnvironment } from "./chrome/chrome-environment.js";
import {
  BrowserSignInRequestBody,
  type BrowserSignInRequestClient,
} from "./thread-browser-sign-in-action.js";
import { localSession } from "./use-action.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/*
 * How the card could sign in with a Chrome the person did not choose, or keep
 * re-sending on its own:
 * - the allowed Chrome reports a problem while another reads signed in, and
 *   the card allows the other one;
 * - the allowed Chrome keeps reading signed in although its export failed, and
 *   every inspection re-sends;
 * - the site is removed after the Allow, and a retry adds
 *   it back;
 * - the problem is one no inspection can clear (the browser is too old), and
 *   the card retries whenever Chrome reads signed in.
 * The one retry it may make: the allowed Chrome turning signed in, once.
 */

const site = "https://github.com";
const macId = "bsr_00000000-0000-4000-8000-000000000001";
const workId = "bsr_00000000-0000-4000-8000-000000000002";
const newId = "bsr_00000000-0000-4000-8000-000000000003";
type Status = "available" | "stopped" | "offline";
interface Candidate {
  readonly lastSeenAt?: string | null;
  readonly name: string;
  readonly reconnectReason?: "route-changed" | "update-required" | null;
  readonly sourceId: string;
  readonly status: Status;
}

let root: Root | null = null;
let container: HTMLElement | null = null;
let statuses: Record<string, Status>;
let grantSource: string | null;
let waitForGrant: Promise<void> | undefined;
let outcomes: object[];
let dispatch: ReturnType<typeof vi.fn>;
/** When set, the Chromes inspection lists instead of Chrome on Mac and Work Chrome. */
let candidates: Candidate[] | null;
let connectedSources: object[];
/** What the Host supports: both are unset on Hosts that predate them. */
let supportsSkip: boolean | undefined;
let supportsReplaceSource: boolean | undefined;
let bundledExtensionVersion: string | null;
let pairingId: string | undefined;
/** The site is removed between the card's grant read and its retry reaching the Host. */
let removedBeforeRetry: boolean;
let inspectFails: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-18T12:00:00.000Z"));
  grantSource = macId;
  waitForGrant = undefined;
  outcomes = [];
  candidates = null;
  connectedSources = [];
  supportsSkip = true;
  supportsReplaceSource = true;
  bundledExtensionVersion = null;
  pairingId = undefined;
  removedBeforeRetry = false;
  inspectFails = false;
  dispatch = vi.fn(async (command: { type: string; decision?: { decision: string } }) => {
    if (command.type === "browser.source.pair") {
      return {
        pairing: {
          destinations: [{ origin: "http://127.0.0.1:4100", remote: false }],
          expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          invitation: "opensteer-browser-source:test",
          ...(pairingId ? { pairingId } : {}),
        },
        type: "browser.source.pair",
      };
    }
    if (command.decision?.decision === "retry" && removedBeforeRetry) {
      return { outcome: problem("site-removed"), type: "browser.sign-in.respond" };
    }
    return {
      outcome:
        command.decision?.decision === "allow" || command.decision?.decision === "retry"
          ? (outcomes.shift() ?? {
              profileName: null,
              site,
              sourceName: "Chrome on Mac",
              status: "applied",
            })
          : null,
      type: "browser.sign-in.respond",
    };
  });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.useRealTimers();
});

describe("BrowserSignInRequestBody after Allow", () => {
  it("never allows another Chrome and never repeats a failed Allow on its own", async () => {
    statuses = { [macId]: "available", [workId]: "available" };
    outcomes = [problem("stopped")];
    await render();
    await click("Chrome on Mac");
    await click("Allow");
    expect(allowedSources()).toEqual([macId]);

    // Chrome on Mac still reads signed in; Work Chrome too. Nothing is re-sent.
    await tick(3);
    expect(allowedSources()).toEqual([macId]);

    // Chrome on Mac now reads stopped while Work Chrome is signed in: still nothing.
    statuses = { [macId]: "stopped", [workId]: "available" };
    await tick(3);
    expect(allowedSources()).toEqual([macId]);
    expect(text()).toContain("Sharing github.com is stopped in Chrome on Mac");
    expect(text()).toContain("Opensteer tries again once that’s fixed");
  });

  it("retries the allowed Chrome once, when it turns signed in", async () => {
    statuses = { [macId]: "available", [workId]: "offline" };
    outcomes = [problem("stopped")];
    await render();
    await click("Allow");
    expect(allowedSources()).toEqual([macId]);

    statuses = { ...statuses, [macId]: "stopped" };
    await tick(2);
    expect(allowedSources()).toEqual([macId]);

    statuses = { ...statuses, [macId]: "available" };
    await tick(1);
    expect(allowedSources()).toEqual([macId, macId]);
    // The Host guards the retry itself, so a removal racing it can't add the site back.
    expect(decisions().at(-1)).toEqual({ decision: "retry", sourceId: macId });
    expect(text()).toContain("Signed in to github.com.");

    await tick(3);
    expect(allowedSources()).toHaveLength(2);
  });

  it("does not retry once the site was removed", async () => {
    statuses = { [macId]: "available", [workId]: "offline" };
    outcomes = [problem("stopped")];
    await render();
    await click("Allow");
    statuses = { ...statuses, [macId]: "stopped" };
    await tick(1);

    grantSource = null;
    statuses = { ...statuses, [macId]: "available" };
    await tick(3);
    expect(allowedSources()).toEqual([macId]);
    expect(text()).toContain("Choose Try again once that’s fixed.");

    await click("Try again");
    expect(allowedSources()).toEqual([macId, macId]);
  });

  it("stops retrying when the Host says the site was removed", async () => {
    statuses = { [macId]: "available", [workId]: "offline" };
    outcomes = [problem("stopped")];
    await render();
    await click("Allow");
    statuses = { ...statuses, [macId]: "stopped" };
    await tick(1);

    removedBeforeRetry = true;
    statuses = { ...statuses, [macId]: "available" };
    await tick(1);
    expect(decisions().at(-1)).toEqual({ decision: "retry", sourceId: macId });
    expect(text()).toContain("Choose Try again once that’s fixed.");

    statuses = { ...statuses, [macId]: "stopped" };
    await tick(1);
    statuses = { ...statuses, [macId]: "available" };
    await tick(2);
    expect(allowedSources()).toEqual([macId, macId]);
  });

  it("sends an older Host a plain Allow, never a retry it would reject", async () => {
    supportsSkip = undefined;
    statuses = { [macId]: "available", [workId]: "offline" };
    outcomes = [problem("stopped")];
    await render();
    await click("Allow");
    statuses = { ...statuses, [macId]: "stopped" };
    await tick(1);
    statuses = { ...statuses, [macId]: "available" };
    await tick(1);
    expect(decisions()).toEqual([
      { decision: "allow", sourceId: macId },
      { decision: "allow", sourceId: macId },
    ]);
  });

  it("offers Reconnect when the allowed Chrome went offline", async () => {
    candidates = [{ name: "Chrome on Mac", sourceId: macId, status: "available" }];
    outcomes = [problem("chrome-offline")];
    await render();
    await click("Allow");
    candidates = [{ name: "Chrome on Mac", sourceId: macId, status: "offline" }];
    await tick(1);
    expect(primaryButton()).toBe("Try again");
    expect(buttonLabels()).toContain("Reconnect");
  });

  it("keeps the grant check running across repeated signed-in inspections", async () => {
    statuses = { [macId]: "available", [workId]: "offline" };
    outcomes = [problem("stopped")];
    const grant = Promise.withResolvers<void>();
    waitForGrant = grant.promise;
    await render();
    await click("Allow");
    statuses = { ...statuses, [macId]: "stopped" };
    await tick(1);
    statuses = { ...statuses, [macId]: "available" };
    await tick(2);
    expect(allowedSources()).toEqual([macId]);

    await act(async () => grant.resolve());
    await settle();
    expect(allowedSources()).toEqual([macId, macId]);
    await tick(2);
    expect(allowedSources()).toHaveLength(2);
  });

  it("leaves a problem no inspection can clear to the person", async () => {
    statuses = { [macId]: "available", [workId]: "offline" };
    outcomes = [problem("runtime-outdated")];
    await render();
    await click("Allow");
    statuses = { ...statuses, [macId]: "stopped" };
    await tick(1);
    statuses = { ...statuses, [macId]: "available" };
    await tick(3);
    expect(allowedSources()).toEqual([macId]);
    expect(text()).toContain("This browser can’t take a Chrome sign-in yet");

    await click("Try again");
    expect(allowedSources()).toEqual([macId, macId]);
  });
});

describe("BrowserSignInRequestBody, one line per Chrome", () => {
  it("names the site and the Chrome it signs in with", async () => {
    candidates = [{ name: "Chrome on Mac", sourceId: macId, status: "available" }];
    await render({ profileName: "Personal" });
    expect(text()).toContain("Sign in to github.com");
    expect(text()).toContain("Using your Chrome on Mac sign-in · saves to Personal");
    expect(primaryButton()).toBe("Allow");
    await click("Allow");
    expect(allowedSources()).toEqual([macId]);
  });

  it("says when an offline Chrome was last seen and lets the agent sign in another way", async () => {
    candidates = [
      {
        lastSeenAt: "2026-09-17T12:00:00.000Z",
        name: "Helium on Mac",
        sourceId: macId,
        status: "offline",
      },
    ];
    await render();
    expect(text()).toContain("Helium on Mac isn’t connected · last seen 1d ago");
    expect(text()).not.toContain("finishes by itself");
    expect(primaryButton()).toBe("Sign in another way");
    expect(buttonLabels()).not.toContain("Allow");

    await click("Sign in another way");
    expect(decisions()).toEqual([{ decision: "skip" }]);
  });

  it("keeps an older Host’s offline Allow and never offers it Sign in another way", async () => {
    supportsSkip = undefined;
    candidates = [{ name: "Helium on Mac", sourceId: macId, status: "offline" }];
    await render();
    expect(primaryButton()).toBe("Allow");
    expect(buttonLabels()).toContain("Reconnect");
    expect(buttonLabels()).not.toContain("Sign in another way");
    await click("Allow");
    expect(decisions()).toEqual([{ decision: "allow", sourceId: macId }]);
  });

  it("shows the agent’s reason when it says more than the site", async () => {
    candidates = [{ name: "Chrome on Mac", sourceId: macId, status: "available" }];
    await render();
    expect(text()).toContain("Open the pull request");
  });

  it("offers Try again when the first check fails", async () => {
    inspectFails = true;
    await render();
    expect(buttonLabels()).toContain("Try again");
    expect(buttonLabels()).not.toContain("Sign in another way");
    inspectFails = false;
    candidates = [{ name: "Chrome on Mac", sourceId: macId, status: "available" }];
    await click("Try again");
    expect(primaryButton()).toBe("Allow");
  });

  it("keeps Sign in another way beside Cancel while reconnecting", async () => {
    candidates = [
      {
        name: "Helium on Mac",
        reconnectReason: "route-changed",
        sourceId: macId,
        status: "offline",
      },
    ];
    await render({ environment: desktop() });
    await click("Reconnect");
    expect(buttonLabels()).toEqual(expect.arrayContaining(["Sign in another way", "Cancel"]));
    await click("Sign in another way");
    expect(decisions()).toEqual([{ decision: "skip" }]);
  });

  it("never sends an older Host a reconnect in place", async () => {
    supportsReplaceSource = undefined;
    candidates = [
      {
        name: "Helium on Mac",
        reconnectReason: "route-changed",
        sourceId: macId,
        status: "offline",
      },
    ];
    await render({ environment: desktop() });
    await click("Reconnect");
    expect(text()).toContain("Update Opensteer on this computer to reconnect in place");
    const open = [...(container?.querySelectorAll("button") ?? [])].find((button) =>
      button.textContent?.includes("Open in"),
    );
    expect(open?.disabled).toBe(true);
    expect(pairCommands()).toEqual([]);
  });

  it("finishes a reconnect only on the Chrome its link created", async () => {
    pairingId = "pairing-1";
    candidates = [
      {
        name: "Helium on Mac",
        reconnectReason: "route-changed",
        sourceId: macId,
        status: "offline",
      },
    ];
    await render({ environment: desktop() });
    await click("Reconnect");
    await click("Open in Helium");

    // Another Chrome connecting meanwhile, and this link's before its socket opens, don't count.
    connectedSources = [
      source(workId, "Work Chrome", { pairingId: "pairing-other" }),
      source(newId, "Helium on Mac", { connected: false, pairingId }),
    ];
    await tick(1);
    expect(text()).toContain("Finish in Helium");

    connectedSources = [source(newId, "Helium on Mac", { pairingId })];
    candidates = [{ name: "Helium on Mac", sourceId: newId, status: "available" }];
    await tick(1);
    expect(buttonLabels()).not.toContain("Cancel");
    await click("Allow");
    expect(allowedSources()).toEqual([newId]);
  });

  it("asks for the update first and says when Chrome came back outdated", async () => {
    bundledExtensionVersion = "1.4.0";
    pairingId = "pairing-1";
    candidates = [
      {
        name: "Helium on Mac",
        reconnectReason: "update-required",
        sourceId: macId,
        status: "offline",
      },
    ];
    await render({ environment: desktop() });
    await click("Reconnect");
    expect(text()).toContain("Update the extension first to v1.4.0");
    await click("Open in Helium");

    connectedSources = [source(newId, "Helium on Mac", { extensionVersion: "1.3.0", pairingId })];
    await tick(1);
    expect(text()).toContain("That browser still connected with extension v1.3.0");
    expect(buttonLabels()).toContain("Cancel");

    // Reconnecting again replaces the outdated connection it just made.
    await click("Open in Helium");
    expect(pairCommands().at(-1)?.replaceSourceId).toBe(newId);
  });

  it("makes Reconnect the answer when Opensteer’s address changed", async () => {
    candidates = [
      {
        name: "Helium on Mac",
        reconnectReason: "route-changed",
        sourceId: macId,
        status: "offline",
      },
    ];
    await render();
    expect(text()).toContain("Helium on Mac needs to reconnect · Opensteer’s address changed");
    expect(primaryButton()).toBe("Reconnect");
    expect(buttonLabels()).toContain("Sign in another way");
  });

  it("reconnects in the card, in the browser the person picks, replacing the old Chrome", async () => {
    candidates = [
      {
        name: "Helium on Mac",
        reconnectReason: "route-changed",
        sourceId: macId,
        status: "offline",
      },
    ];
    const openInChrome = vi.fn(async () => "opened" as const);
    await render({ environment: desktop(openInChrome) });
    await click("Reconnect");
    // The browser the Chrome is named for is picked already; another can be.
    expect(buttonLabels()).toContain("Open in Helium");
    await click("Chrome");
    expect(buttonLabels()).toContain("Open in Chrome");
    await click("Helium");
    await click("Open in Helium");

    const pair = dispatch.mock.calls
      .map(([command]) => command as { replaceSourceId?: string; type: string })
      .find((command) => command.type === "browser.source.pair");
    expect(pair?.replaceSourceId).toBe(macId);
    expect(openInChrome).toHaveBeenCalledWith(
      expect.stringContaining("/connect/chrome#opensteer-browser-source:test"),
      "helium",
    );
    expect(text()).toContain("Finish in Helium");

    // The new connection appears; the card closes the tray and uses it.
    connectedSources = [
      {
        connected: true,
        createdAt: "2026-09-18T12:00:00.000Z",
        id: newId,
        lastSeenAt: "2026-09-18T12:00:00.000Z",
        name: "Helium on Mac",
      },
    ];
    candidates = [{ name: "Helium on Mac", sourceId: newId, status: "available" }];
    await tick(1);
    expect(text()).toContain("Using your Helium on Mac sign-in");
    expect(buttonLabels()).not.toContain("Cancel");
    await click("Allow");
    expect(allowedSources()).toEqual([newId]);
  });

  it("lists every Chrome and switches away from one that failed after Allow", async () => {
    statuses = { [macId]: "available", [workId]: "available" };
    outcomes = [problem("chrome-offline")];
    await render();
    expect(text()).toContain("Use the sign-in from");
    await click("Chrome on Mac");
    await click("Allow");
    expect(allowedSources()).toEqual([macId]);

    statuses = { [macId]: "offline", [workId]: "available" };
    await tick(1);
    expect(text()).toContain("Chrome on Mac isn’t connected");
    expect(primaryButton()).toBe("Try again");

    await click("Use another browser");
    // Both stay listed: the offline one says so, and choosing it offers Reconnect.
    expect(text()).toContain("Not connected");
    await click("Chrome on Mac");
    expect(buttonLabels()).toContain("Reconnect");
    expect(buttonLabels()).not.toContain("Allow");

    await click("Work Chrome");
    expect(primaryButton()).toBe("Allow");
    await click("Allow");
    expect(allowedSources()).toEqual([macId, workId]);
  });
});

describe("BrowserSignInRequestBody once answered", () => {
  it.each([
    [
      { outcome: "chrome-unreachable" },
      "Skipped Chrome sign-in · your agent will sign in another way.",
    ],
    [
      { outcome: "not-signed-in" },
      "github.com isn’t signed in there · your agent will help you sign in another way.",
    ],
    [
      { outcome: "applied", profileName: null, sourceName: "Chrome on Mac" },
      "Signed in to github.com.",
    ],
  ])("says what happened for %o", async (value, words) => {
    await render({
      request: {
        ...signInRequest(),
        response: { kind: "external", value },
        status: "fulfilled",
      } as unknown as RequestView,
    });
    expect(text()).toContain("Sign in to github.com");
    expect(text()).toContain(words);
  });

  it("says a declined sign-in was not allowed", async () => {
    await render({
      request: { ...signInRequest(), status: "declined" } as unknown as RequestView,
    });
    expect(text()).toContain("Not allowed.");
  });
});

function desktop(
  openInChrome: ChromeConnectEnvironment["openInChrome"] = async () => "opened",
): ChromeConnectEnvironment {
  return {
    copy: async () => true,
    hostHere: true,
    listInstalledBrowsers: async () => [
      { id: "chrome", name: "Chrome" },
      { id: "helium", name: "Helium" },
    ],
    openExtensionConnect: () => true,
    openInChrome,
    place: "desktop",
    probeExtension: async () => true,
  } as ChromeConnectEnvironment;
}

function source(id: string, name: string, extra: object = {}) {
  return {
    connected: true,
    createdAt: "2026-09-18T12:00:00.000Z",
    id,
    lastSeenAt: "2026-09-18T12:00:00.000Z",
    name,
    ...extra,
  };
}

function pairCommands(): { replaceSourceId?: string; type: string }[] {
  return dispatch.mock.calls
    .map(([command]) => command as { replaceSourceId?: string; type: string })
    .filter((command) => command.type === "browser.source.pair");
}

function problem(name: string) {
  return { problem: name, site, sourceName: "Chrome on Mac", status: "problem" };
}

async function render(
  options: {
    readonly environment?: ChromeConnectEnvironment;
    readonly profileName?: string | null;
    readonly request?: RequestView;
  } = {},
): Promise<void> {
  const client = {
    connection: localSession.connection,
    dispatch,
    rpc: {
      "browser.sources.get": vi.fn(async () => {
        await waitForGrant;
        return {
          data: {
            bundledExtensionVersion,
            extensionDirectory: null,
            ...(supportsReplaceSource === undefined ? {} : { supportsReplaceSource }),
            sites: grantSource
              ? [
                  {
                    createdAt: "2026-09-18T12:00:00.000Z",
                    lastSignedInAt: null,
                    preferredSourceId: grantSource,
                    site,
                  },
                ]
              : [],
            sources: connectedSources,
          },
          ok: true,
        };
      }),
      "browser.sources.inspect": vi.fn(async () =>
        inspectFails
          ? { error: { code: "unavailable", message: "Host unreachable" }, ok: false }
          : {
              data: {
                candidates: candidates ?? [
                  { name: "Chrome on Mac", sourceId: macId, status: statuses[macId] },
                  { name: "Work Chrome", sourceId: workId, status: statuses[workId] },
                ],
                site,
                ...(supportsSkip === undefined ? {} : { supportsSkip }),
              },
              ok: true,
            },
      ),
    },
  } as unknown as BrowserSignInRequestClient;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <BrowserSignInRequestBody
        client={client}
        disabled={false}
        environment={options.environment ?? ({} as ChromeConnectEnvironment)}
        profileName={options.profileName ?? null}
        request={options.request ?? signInRequest()}
      />,
    ),
  );
  await settle();
}

function decisions(): { decision: string; sourceId?: string }[] {
  return dispatch.mock.calls
    .map(([command]) => command as { decision?: { decision: string; sourceId?: string } })
    .flatMap((command) => (command.decision ? [command.decision] : []));
}

function allowedSources(): (string | undefined)[] {
  return decisions()
    .filter(({ decision }) => decision === "allow" || decision === "retry")
    .map(({ sourceId }) => sourceId);
}

function buttonLabels(): string[] {
  return [...(container?.querySelectorAll("button") ?? [])].map(
    (button) => button.textContent?.trim() ?? "",
  );
}

function primaryButton(): string | undefined {
  const buttons = container?.querySelectorAll(".sign-in-card__foot .btn--primary") ?? [];
  return [...buttons].at(-1)?.textContent?.trim();
}

async function tick(times: number): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await act(async () => vi.advanceTimersByTime(4_000));
    await settle();
  }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 6; index += 1) await act(async () => undefined);
}

async function click(label: string): Promise<void> {
  const target = [...(container?.querySelectorAll("button, label") ?? [])].find((element) =>
    element.textContent?.includes(label),
  );
  if (!target) throw new Error(`No control named ${label}: ${text()}`);
  const input = target.querySelector("input");
  await act(async () => (input ?? (target as HTMLElement)).click());
  await settle();
}

function text(): string {
  return container?.textContent ?? "";
}

function signInRequest(): RequestView {
  return {
    callId: "call-1",
    cancellationReason: null,
    createdAt: "2026-09-18T12:00:00.000Z",
    id: "req_00000000-0000-4000-8000-000000000004",
    kind: "browser.sign-in",
    reviewedRevision: "12",
    mode: "durable",
    originatingOccurrenceId: null,
    originatingRunId: null,
    originatingThreadId: "thr_00000000-0000-4000-8000-000000000003",
    payload: {
      kind: "browser.sign-in",
      reason: "Open the pull request",
      sessionId: "bss_1",
      site,
    },
    presentation: {
      kind: "external",
      subject: { id: site, kind: "browser-site" },
      title: "Sign in to github.com",
    },
    requestedBy: "usr_00000000-0000-4000-8000-000000000001",
    requiredActor: "owner",
    resolvedAt: null,
    resolvedBy: null,
    response: null,
    status: "pending",
  } as unknown as RequestView;
}
