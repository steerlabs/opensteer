// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi, type MockInstance } from "vitest";
import { TabTargetSchema } from "@opensteer/core";
import { HostClientRequestError, placeList } from "@opensteer/client/host";
import type { MockHostClient } from "@opensteer/client/mock";
import { beginLocalPage, localOpening, registerOpening, finishLocalOpening } from "./navigation.js";
import { click, client, element, goTo, mount } from "./workspace.interaction.test-support.js";

it("links a stopped plugin tab to its settings", async () => {
  const pluginId = "app_10000000-0000-4000-8000-000000000003";
  await mount("/");
  await act(async () => {
    const tab = await client.openTab({ kind: "plugin", pluginId });
    await goTo!(`/?panel=browser&tab=${tab.tabId}`);
  });
  const state = await vi.waitFor(() => element(".place--opensteer-app:not([hidden]) .place-state"));
  expect(state.textContent).toContain("This plugin's server is stopped.");
  expect(state.querySelector("a")?.getAttribute("href")).toBe(
    `/settings/plugins/installed/${pluginId}`,
  );
});

/*
 * Ways selecting a tab can fail: activation repeats on every republished row,
 * a failure leaves the middle blank with no way back, or Retry and choosing
 * the tab again do nothing.
 */
it("activates a selected tab once across republished rows, then again on Try again and re-selection", async () => {
  let activate!: MockInstance<MockHostClient["activateTab"]>;
  let tabId = "";
  await mount((source) => {
    const page = placeList(source.getSnapshot()).find((place) => place.kind === "page")!;
    tabId = page.key;
    activate = vi
      .spyOn(source, "activateTab")
      .mockRejectedValueOnce(new Error("The browser could not start."))
      .mockRejectedValueOnce(new Error("Still unavailable."));
    return `/?panel=browser&tab=${tabId}`;
  });
  // Selecting a tab is the person's Open: only it, Try again and choosing it again may wake a phone.
  expect(activate).toHaveBeenCalledExactlyOnceWith(tabId, asked(true));
  // The tab's own fact, never the exception's text.
  expect(element(".place-state").textContent).toContain("This tab could not open.");
  expect(element(".place-state").textContent).not.toContain("The browser could not start.");
  for (let revision = 0; revision < 10; revision++)
    await act(async () => client.setBrowserLoading(tabId, revision % 2 === 0));
  expect(activate).toHaveBeenCalledTimes(1);

  await click(element(".place-state .btn"));
  expect(activate).toHaveBeenCalledTimes(2);
  expect(element(".place-state").textContent).toContain("This tab could not open.");

  const other = placeList(client.getSnapshot()).find(
    (place) => place.key !== tabId && place.kind === "window",
  )!;
  await click(element(`.side-tab[data-place-key="${other.key}"] .side-tab__main`));
  await click(element(`.side-tab[data-place-key="${tabId}"] .side-tab__main`));
  expect(activate.mock.calls).toEqual(
    [tabId, tabId, other.key, tabId].map((id) => [id, asked(true)]),
  );
  expect(document.querySelector(".place-state .btn")).toBeNull();
});

it("waits out a refusal that will pass, asking again on its own and waking nothing", async () => {
  let activate!: MockInstance<MockHostClient["activateTab"]>;
  let tabId = "";
  await mount((source) => {
    const page = placeList(source.getSnapshot()).find((place) => place.kind === "page")!;
    tabId = page.key;
    // The other computer drops out for a moment as the Home restarts.
    activate = vi.spyOn(source, "activateTab").mockRejectedValueOnce(
      new HostClientRequestError({
        code: "conflict",
        message: "The profile's computer is away.",
        reason: "browser-profile-home-unavailable",
        retryable: true,
        status: 409,
      }),
    );
    return `/?panel=browser&tab=${tabId}`;
  });
  expect(activate).toHaveBeenCalledExactlyOnceWith(tabId, asked(true));
  expect(document.body.textContent).not.toContain("This tab could not open.");
  await act(async () => {
    await vi.waitFor(() => expect(activate).toHaveBeenCalledTimes(2), { timeout: 10_000 });
  });
  expect(activate).toHaveBeenLastCalledWith(tabId, asked(false));
  expect(document.body.textContent).not.toContain("This tab could not open.");
});

it("asks again for a tab it shows that is not open, so a sleep under the Home's answer never leaves it unopened (TS10)", async () => {
  let activate!: MockInstance<MockHostClient["activateTab"]>;
  let tabId = "";
  await mount((source) => {
    const page = placeList(source.getSnapshot()).find((place) => place.kind === "page")!;
    tabId = page.key;
    activate = vi.spyOn(source, "activateTab");
    return `/?panel=browser&tab=${tabId}`;
  });
  await vi.waitFor(() => expect(activate).toHaveBeenCalledTimes(1));
  // The Home answered with the page; the runtime had just put the tab to sleep.
  await act(async () => client.setBrowserTabState(tabId, "suspended"));
  await vi.waitFor(() => expect(activate).toHaveBeenCalledTimes(2));
  // Asking again spends no Open: it wakes the tab, not a phone.
  expect(activate).toHaveBeenLastCalledWith(tabId, asked(false));
  await act(async () => client.setBrowserTabState(tabId, "live"));
  expect(activate).toHaveBeenCalledTimes(2);
});

/** An ask as the place stage sends it: the person's Open or not, and its answer's reader (V8). */
const asked = (wake: boolean) => ({ wake, answered: expect.any(Function) });

/*
 * V8: an ask has an identity, and what follows it is decided by its answer and the tab's row,
 * never by timing. The old rule asked again whenever the row said asleep under a shown page: an
 * answer that beat the row's own news asked twice, and a tab that slept under the answer itself
 * was left on a dead page with nothing to press.
 */
function answering(state: "open" | "asleep") {
  let tabId = "";
  let activate!: MockInstance<MockHostClient["activateTab"]>;
  return {
    mount: () =>
      mount((source) => {
        const page = placeList(source.getSnapshot()).find((place) => place.kind === "page")!;
        tabId = page.key;
        const real = source.activateTab.bind(source);
        activate = vi.spyOn(source, "activateTab").mockImplementation(async (id, options) => {
          const viewer = await real(id, { wake: options?.wake ?? false });
          // The row this device holds still says asleep when the answer lands.
          source.setBrowserTabState(id, "suspended");
          options?.answered?.({ ...source.getSnapshot().tabs.get(id)!, state });
          return viewer;
        });
        return `/?panel=browser&tab=${tabId}`;
      }),
    get tabId() {
      return tabId;
    },
    get activate() {
      return activate;
    },
  };
}

it("asks once when its answer beats the row's own news that the tab is open (V8)", async () => {
  const run = answering("open");
  await run.mount();
  await vi.waitFor(() => expect(run.activate).toHaveBeenCalledTimes(1));
  // The answer found the tab open; the row has said nothing since: the answer is the newer word.
  await act(async () => {});
  expect(run.activate).toHaveBeenCalledTimes(1);
  await act(async () => client.setBrowserTabState(run.tabId, "live"));
  expect(run.activate).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).not.toContain("went back to sleep");
});

it("shows a tab its answer found asleep with Try again, and asks nothing by itself (V8)", async () => {
  const run = answering("asleep");
  await run.mount();
  await vi.waitFor(() => expect(run.activate).toHaveBeenCalledTimes(1));
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("This tab went back to sleep before it opened."),
  );
  for (let turn = 0; turn < 4; turn++) await act(async () => {});
  expect(run.activate).toHaveBeenCalledTimes(1);
  // Try again is the person's Open: it wakes, and asks once.
  run.activate.mockRestore();
  const again = vi.spyOn(client, "activateTab");
  const button = [...document.querySelectorAll("button")].find(
    (each) => each.textContent?.trim() === "Try again",
  )!;
  await click(button);
  await vi.waitFor(() => expect(again).toHaveBeenCalledTimes(1));
  expect(again).toHaveBeenCalledWith(run.tabId, asked(true));
  await act(async () => client.setBrowserTabState(run.tabId, "live"));
  await vi.waitFor(() =>
    expect(document.body.textContent).not.toContain("went back to sleep before it opened"),
  );
  expect(again).toHaveBeenCalledTimes(1);
});

it("never wakes a tab while the page is hidden, and asks for it the moment the page is seen", async () => {
  let activate!: MockInstance<MockHostClient["activateTab"]>;
  let tabId = "";
  await mount((source) => {
    const page = placeList(source.getSnapshot()).find((place) => place.kind === "page")!;
    tabId = page.key;
    activate = vi.spyOn(source, "activateTab");
    return `/?panel=browser&tab=${tabId}`;
  });
  await vi.waitFor(() => expect(activate).toHaveBeenCalledTimes(1));
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  try {
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    // Left in a background tab, the client lets its viewer go and the Home puts the tab to sleep.
    await act(async () => client.setBrowserTabState(tabId, "suspended"));
    for (let turn = 0; turn < 4; turn++) await act(async () => {});
    expect(activate, "a hidden page woke the tab nobody can see").toHaveBeenCalledTimes(1);
    visibility.mockReturnValue("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await vi.waitFor(() => expect(activate).toHaveBeenCalledTimes(2));
    expect(activate).toHaveBeenLastCalledWith(tabId, asked(false));
  } finally {
    visibility.mockRestore();
    document.dispatchEvent(new Event("visibilitychange"));
  }
});

it("ends a window tab's Opening when its window closes while it opens, and never spins after", async () => {
  let activate!: MockInstance<MockHostClient["activateTab"]>;
  let tabId = "";
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await mount((source) => {
    const window = placeList(source.getSnapshot()).find(
      (place) => place.kind === "window" && place.availability === "ready",
    )!;
    tabId = window.key;
    const real = source.activateTab.bind(source);
    activate = vi.spyOn(source, "activateTab").mockImplementation(async (id, options) => {
      const viewer = await real(id, options);
      await gate;
      return viewer;
    });
    return `/?panel=browser&tab=${tabId}`;
  });
  await vi.waitFor(() => expect(activate).toHaveBeenCalledTimes(1));
  // The person quits the app while its view opens: the Home lists the tab's window closed.
  await act(async () => client.closeWindowTab(tabId as never));
  await act(async () => release());
  for (let turn = 0; turn < 4; turn++) await act(async () => {});
  expect(element(".owner-view").textContent).not.toContain("Opening");
  expect(element(".owner-view").textContent).toContain("has no open window");
  expect(document.querySelector(".owner-view .spinner")).toBeNull();
});

it("lets an activation's late answer end only its own Opening, never a newer one's", async () => {
  let activate!: MockInstance<MockHostClient["activateTab"]>;
  let windowKey = "";
  let pageKey = "";
  const gates: (() => void)[] = [];
  await mount((source) => {
    const places = placeList(source.getSnapshot());
    windowKey = places.find(
      (place) => place.kind === "window" && place.availability === "ready",
    )!.key;
    pageKey = places.find((place) => place.kind === "page")!.key;
    const real = source.activateTab.bind(source);
    activate = vi.spyOn(source, "activateTab").mockImplementation(async (id, options) => {
      // A window tab's answer waits for its gate; until then no view of it exists. The first
      // answer is a failure, so no view appears and only the activation decides the words.
      if (id === windowKey) {
        const first = gates.length === 0;
        await new Promise<void>((resolve) => gates.push(resolve));
        if (first) throw new Error("This activation's computer did not answer.");
      }
      return real(id, options);
    });
    return `/?panel=browser&tab=${windowKey}`;
  });
  await vi.waitFor(() => expect(gates).toHaveLength(1));
  expect(element(".owner-view").textContent).toContain("Opening");
  // The person looks at another tab and back: a second activation of the window tab starts.
  await click(element(`.side-tab[data-place-key="${pageKey}"] .side-tab__main`));
  await click(element(`.side-tab[data-place-key="${windowKey}"] .side-tab__main`));
  await vi.waitFor(() => expect(gates).toHaveLength(2));
  // The first one's late answer arrives: the second is still on its way.
  await act(async () => gates[0]!());
  for (let turn = 0; turn < 4; turn++) await act(async () => {});
  expect(element(".owner-view").textContent).toContain("Opening");
  await act(async () => gates[1]!());
  await vi.waitFor(() => expect(element(".owner-view").textContent).not.toContain("Opening"));
  expect(activate.mock.calls.filter(([id]) => id === windowKey)).toHaveLength(2);
});

it.each(["guest", "profile"])(
  "projects a local %s tab before registration, then retries the same ID",
  async (choice) => {
    await mount("/");
    const snapshot = client.getSnapshot();
    const profile = snapshot.browserProfiles.find((entry) => entry.homeRunnerId)!;
    const machine = snapshot.machines.find((entry) => entry.selfRunnerId === profile.homeRunnerId)!;
    const here = machine.id;
    const listeners = new Set<(event: unknown) => void>();
    vi.stubGlobal("opensteerDesktop", {
      browserPresentation:
        choice === "profile"
          ? {
              localProfiles: async () => ({
                deploymentId: snapshot.deploymentId,
                runnerId: profile.homeRunnerId!,
                profileIds: [profile.id],
              }),
              onEvent: (listener: (event: unknown) => void) => {
                listeners.add(listener);
                return () => listeners.delete(listener);
              },
            }
          : {},
    });
    const url = "https://instant.test/";
    const target = TabTargetSchema.parse(
      choice === "guest"
        ? { kind: "page", guest: true, computerId: machine.id, url }
        : { kind: "page", profileId: profile.id, url },
    );
    const opened = vi.spyOn(client, "openTab");
    const deferred = Promise.withResolvers<Awaited<ReturnType<typeof client.registerLocalTab>>>();
    const register = vi.spyOn(client, "registerLocalTab").mockReturnValueOnce(deferred.promise);
    expect(beginLocalPage(client, target, "another-machine")).toBeNull();
    if (choice === "profile") {
      // Unprovisioned before initial local-profiles arrives -> returns null.
      expect(beginLocalPage(client, target, here)).toBeNull();
      for (const listener of listeners) {
        listener({
          type: "local-profiles",
          deploymentId: snapshot.deploymentId,
          runnerId: profile.homeRunnerId!,
          profileIds: [profile.id],
        });
      }
    }
    let id!: NonNullable<ReturnType<typeof beginLocalPage>>;
    await act(async () => {
      id = beginLocalPage(client, target, here)!;
      expect(id).toMatch(/^bsf_/);
      expect(client.getSnapshot().tabs.get(id)).toMatchObject({
        pendingUrl: url,
        loading: true,
        progress: 0.15,
        residency: "starting",
        url,
      });
      await goTo!(`/?panel=browser&tab=${id}`);
    });
    expect(
      element<HTMLInputElement>('.browser-view input[aria-label="Search or enter address"]').value,
    ).toBe(url);
    expect(element('.browser-toolbar [role="progressbar"]').getAttribute("aria-valuenow")).toBe(
      "15",
    );
    const first = registerOpening(client, id);
    expect(register).toHaveBeenCalledOnce();
    await act(async () => {
      deferred.reject(new Error("Connection lost."));
      await expect(first).rejects.toThrow("Connection lost");
    });
    await act(async () => {
      await registerOpening(client, id);
    });
    expect(register).toHaveBeenCalledTimes(2);
    expect(register.mock.calls.map(([input]) => input.tabId)).toEqual([id, id]);
    expect(opened).not.toHaveBeenCalled();
    expect(client.getSnapshot().tabs.get(id)?.url).toBe(url);
    const opening = localOpening(client, id)!;
    opening.nextUrl = "https://edited.test/";
    expect(finishLocalOpening(client, id)).toBe(opening.nextUrl);
    expect(localOpening(client, id)).toBeUndefined();
  },
);
