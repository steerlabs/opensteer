// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import { hostedTabId, workspaceBrowsers } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { tabFixture } from "@opensteer/client/test-support";
import { isCommittedPrimaryPress, preopenHostedTab } from "./preopen-hosted.js";

describe("preopenHostedTab", () => {
  it("warms admission for an open hosted tab and never wakes asleep or missing tabs", () => {
    const client = new MockHostClient({ latencyMs: 0 });
    const open = vi.fn(async () => ({
      ok: true as const,
      data: { url: "https://frame.example/run/?door=once" },
    }));
    Object.assign(client.rpc, { "browser.hosted.open": open });

    const runnerId = createId("runner");
    const profileId = createId("browserProfile");
    const browserId = "cloud-second";
    const hostedPlacement = { browserId, computerId: runnerId, profileId };
    const openTabId = hostedTabId(browserId, "tab-open");
    const asleepTabId = hostedTabId(browserId, "tab-asleep");
    const unavailableTabId = hostedTabId(browserId, "tab-unavailable");

    client.upsertLocalTab(
      tabFixture({
        tabId: openTabId,
        profile: { profileId, name: "Second" },
        url: "https://example.org/open",
        state: "open",
      }),
    );
    client.upsertLocalTab(
      tabFixture({
        tabId: asleepTabId,
        profile: { profileId, name: "Second" },
        url: "https://example.org/asleep",
        state: "asleep",
      }),
    );
    client.upsertLocalTab(
      tabFixture({
        tabId: unavailableTabId,
        profile: { profileId, name: "Second" },
        url: "https://example.org/unavail",
        state: "unavailable",
        unavailableCode: "computer-offline",
        unavailableReason: "Offline",
      }),
    );

    const snapshot = client.getSnapshot();
    vi.spyOn(client, "getSnapshot").mockReturnValue({
      ...snapshot,
      session: "authenticated",
      browserPlacements: [
        {
          kind: "runner",
          runnerId,
          runtimeId: null,
          environmentIds: [],
          label: "Cloud",
          available: true,
          hosted: hostedPlacement,
        },
      ],
    });

    // Sleeping, unavailable, and non-hosted tabs MUST NEVER trigger /open.
    preopenHostedTab(client, asleepTabId);
    preopenHostedTab(client, unavailableTabId);
    preopenHostedTab(client, "local-tab-1");
    expect(open).not.toHaveBeenCalled();

    // Running (state === "open") hosted tab starts a single admission request.
    preopenHostedTab(client, openTabId);
    expect(open).toHaveBeenCalledTimes(1);
    // Repeated preopen while in flight or holding a ticket is a no-op.
    preopenHostedTab(client, openTabId);
    expect(open).toHaveBeenCalledTimes(1);

    client.dispose();
  });

  it("goes by whether the browser is missing now, not by when it was first used", () => {
    const client = new MockHostClient({ latencyMs: 0 });
    const open = vi.fn(async () => ({ ok: true as const, data: { waiting: "starting" as const } }));
    Object.assign(client.rpc, { "browser.hosted.open": open });
    const runnerId = createId("runner");
    const place = (browserId: string) => ({
      browserId,
      computerId: runnerId,
      profileId: createId("browserProfile"),
    });
    const main = place("cloud-main");
    const other = place("cloud-other");
    const tabId = hostedTabId(other.browserId, "tab");
    client.upsertLocalTab(
      tabFixture({
        tabId,
        profile: { profileId: other.profileId, name: "Other" },
        url: "https://example.org/other",
        state: "open",
      }),
    );
    const snapshot = client.getSnapshot();
    const list = (missing?: "unlisted" | "erased") =>
      vi.spyOn(client, "getSnapshot").mockReturnValue({
        ...snapshot,
        session: "authenticated",
        browserPlacements: [
          {
            kind: "runner",
            runnerId,
            runtimeId: null,
            environmentIds: [],
            label: "Cloud",
            available: true,
            hosted: main,
            hostedOthers: [{ ...other, missing }],
          },
        ],
      });

    // The controller is made while the browser is there. Then the browser goes missing.
    list();
    expect(workspaceBrowsers(client).forTab(tabId).hosted).toBeDefined();
    list("unlisted");
    preopenHostedTab(client, tabId);
    list("erased");
    preopenHostedTab(client, tabId);
    expect(open).not.toHaveBeenCalled();

    list();
    preopenHostedTab(client, tabId);
    expect(open).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it("only treats unmodified primary button presses as committed", () => {
    const base = { button: 0, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
    expect(isCommittedPrimaryPress(base)).toBe(true);
    expect(isCommittedPrimaryPress({ ...base, button: 1 })).toBe(false);
    expect(isCommittedPrimaryPress({ ...base, button: 2 })).toBe(false);
    expect(isCommittedPrimaryPress({ ...base, metaKey: true })).toBe(false);
    expect(isCommittedPrimaryPress({ ...base, ctrlKey: true })).toBe(false);
    expect(isCommittedPrimaryPress({ ...base, shiftKey: true })).toBe(false);
    expect(isCommittedPrimaryPress({ ...base, altKey: true })).toBe(false);
  });
});
