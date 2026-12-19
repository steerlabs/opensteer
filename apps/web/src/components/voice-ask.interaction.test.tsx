// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { commandDecline, type TranscriptFixtureSnapshot } from "@opensteer/client/host";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import type { VoiceSnapshot } from "@opensteer/client/voice";
import { client, mount, settle } from "./workspace/workspace.interaction.test-support.js";

const asking: VoiceSnapshot = {
  available: true,
  phase: "listening",
  muted: false,
  heard: null,
  spoken: null,
  since: null,
  activity: null,
  tasks: 0,
  ask: { kind: "request", requestId: "asked", others: 0 },
  notice: null,
};

const voiceListeners = vi.hoisted(() => new Set<() => void>());
const call = vi.hoisted(() => ({
  call: () => null,
  dispose: () => undefined,
  getSnapshot: () => undefined as unknown,
  refreshContext: () => undefined,
  subscribe: (listener: () => void) => {
    voiceListeners.add(listener);
    return () => voiceListeners.delete(listener);
  },
  subscribeLevel: () => () => undefined,
}));
let voice: VoiceSnapshot = asking;
call.getSnapshot = () => voice;

const laptopId = "rnr_33333333-3333-4333-8333-333333333333";
vi.mock("./computers/here.js", async (actual) => ({
  ...(await actual<typeof import("./computers/here.js")>()),
  useHereId: () => laptopId,
}));

vi.mock("./voice.js", async (actual) => ({
  ...(await actual<typeof import("./voice.js")>()),
  useVoiceRuntime: () => call,
}));

it("shows what a call asks in the real shell, live on a page with a stable shell", async () => {
  const listeners = new Set<() => void>();
  let raised = false;
  let title = "";
  await mount((source) => {
    const snapshot = source.getSnapshot();
    const [threadId, requests] = Object.entries(snapshot.requests).find(([, list]) =>
      list.some(
        ({ status, presentation }) => status === "pending" && presentation.kind === "choice",
      ),
    )!;
    const request = requests.find(({ status }) => status === "pending")!;
    title = request.presentation.title;
    const subscribe = source.subscribe;
    vi.spyOn(source, "subscribe").mockImplementation((listener) => {
      listeners.add(listener);
      const off = subscribe(listener);
      return () => {
        listeners.delete(listener);
        off();
      };
    });
    const real = source.getSnapshot;
    let copy: {
      readonly from: TranscriptFixtureSnapshot;
      readonly raised: boolean;
      to: TranscriptFixtureSnapshot;
    } | null = null;
    // The Voice Thread starts with nothing pending; only its Requests change, as a stable shell ignores.
    vi.spyOn(source, "getSnapshot").mockImplementation(() => {
      const base = real();
      if (copy?.from !== base || copy.raised !== raised)
        copy = {
          from: base,
          raised,
          to: {
            ...base,
            voiceThreadId: threadId,
            requests: { ...base.requests, [threadId]: raised ? [request] : [] },
          },
        };
      return copy.to;
    });
    return "/automations";
  });
  await settle();
  const island = document.querySelector(".voice-island, .voice-notice");
  expect(island).not.toBeNull();
  expect(island!.parentElement!.textContent).not.toContain(title);

  raised = true;
  await act(async () => {
    for (const listener of listeners) listener();
  });
  await settle();
  expect(document.querySelector(".request-card")?.textContent).toContain(title);
});

it("keeps the macOS grant on the call after Always allow resolves the Request and the ask ends", async () => {
  voice = asking;
  const bridge = {
    browserIsLocal: async () => false,
    browserWindowFocused: async () => true,
    checkFullDiskAccess: async () => ({ granted: true }),
    computerUsePermissionsGet: async () => ({
      accessibility: "denied",
      screenRecording: "granted",
    }),
    getLocalVisibility: async () => true,
    onLocalVisibilityChanged: () => () => undefined,
    onPersonalTabCommand: () => () => undefined,
    setBadgeCount: async () => undefined,
  } as unknown as OpensteerDesktopBridge;
  let requestId = "";
  await mount(
    (source) => {
      const [threadId, requests] = Object.entries(source.getSnapshot().requests).find(([, list]) =>
        list.some(({ payload }) => payload.kind === "device.access"),
      )!;
      requestId = requests.find(({ payload }) => payload.kind === "device.access")!.id;
      voice = { ...asking, ask: { kind: "request", requestId, others: 0 } };
      const real = source.getSnapshot;
      let copy: {
        readonly from: TranscriptFixtureSnapshot;
        readonly to: TranscriptFixtureSnapshot;
      } | null = null;
      vi.spyOn(source, "getSnapshot").mockImplementation(() => {
        const base = real();
        // Only the device question is on the call.
        const asked = (base.requests[threadId] ?? []).filter(({ id }) => id === requestId);
        if (copy?.from !== base)
          copy = {
            from: base,
            to: {
              ...base,
              requests: { ...base.requests, [threadId]: asked },
              voiceThreadId: threadId,
            },
          };
        return copy.to;
      });
      return "/automations";
    },
    { mock: { devices: "seeded" }, shell: { desktopBridge: bridge } },
  );
  await settle();
  // The shell's own island, not another control named Voice.
  const island = () =>
    document.querySelector(".voice-island, .voice-notice")?.parentElement ?? null;
  const button = (name: string) =>
    [...document.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === name);
  expect(button("Always allow")).toBeDefined();

  await act(async () => button("Always allow")!.click());
  await vi.waitFor(
    () => {
      const pending = Object.values(client.getSnapshot().requests)
        .flat()
        .some((entry) => entry.id === requestId);
      if (pending) throw new Error("The Request was never resolved");
    },
    { timeout: 2_000 },
  );
  // Voice derives its ask from pending Requests, so resolving it ends the ask.
  voice = { ...asking, ask: null };
  await act(async () => {
    for (const listener of voiceListeners) listener();
  });
  await settle();
  expect(button("Always allow")).toBeUndefined();
  expect(island()?.textContent).toContain("Screen & apps is on for");
  expect(island()?.textContent).toContain("macOS still has to allow it here.");

  await act(async () => button("Do this later")!.click());
  expect(document.body.textContent).not.toContain("Screen & apps is on for");
});

it("shows the same access question on a voice call and removes it when answered elsewhere", async () => {
  await mount(
    (host) => {
      const request = host
        .getSnapshot()
        .waitingRequests.find(
          ({ request }) => request.originatingThreadId && request.command?.type === "access.set",
        )!.request;
      voice = { ...asking, ask: { kind: "request", requestId: request.id, others: 0 } };
      const snapshot = host.getSnapshot;
      let previous: TranscriptFixtureSnapshot | undefined;
      let shown: TranscriptFixtureSnapshot;
      vi.spyOn(host, "getSnapshot").mockImplementation(() => {
        const current = snapshot();
        if (previous !== current) {
          previous = current;
          shown = { ...current, voiceThreadId: request.originatingThreadId };
        }
        return shown;
      });
      return "/automations";
    },
    { mock: { accessRulesAvailable: true } },
  );
  await settle();
  const card = () => document.querySelector(".access-request");
  await vi.waitFor(() =>
    expect(card()?.textContent).toContain("Let this task use Keynote on MacBook Air?"),
  );
  expect(card()?.textContent).toContain("Always allow");
  const ask = client
    .getSnapshot()
    .waitingRequests.find(
      ({ request }) => request.originatingThreadId && request.command?.type === "access.set",
    )!.request;
  await act(async () => {
    await client.dispatch(commandDecline(ask, "voice-test"));
  });
  await settle();
  expect(card()).toBeNull();
});
