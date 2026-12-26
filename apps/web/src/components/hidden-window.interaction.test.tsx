// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import type { HostClient, MessageEntry } from "@opensteer/client/host";
import {
  MockHostClient,
  mockCardUseRequest,
  mockPasswordSignInRequest,
} from "@opensteer/client/mock";
import { useTranscriptMessage } from "@opensteer/client/react";
import { Markdown } from "./markdown.js";
import { CardUseRequestBody } from "./thread-card-use-action.js";
import { PasswordSignInRequestBody } from "./thread-password-sign-in-action.js";
import { Elapsed } from "./trace.js";

/**
 * A window covered by another, on a locked screen or on a computer that slept runs no animation
 * frames, may run no timers, and must do no work. What it shows when the person looks again must be
 * what is true then, though nothing else happens to prompt it.
 */
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
let frames: FrameRequestCallback[] = [];
let visible = true;

beforeEach(() => {
  vi.useFakeTimers({
    now: new Date("2026-11-17T18:00:00.000Z"),
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
  });
  visible = true;
  frames = [];
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (visible ? "visible" : "hidden"),
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames[id - 1] = () => undefined;
  });
});
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(document, "visibilityState");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mount(element: React.ReactNode) {
  const page = document.createElement("div");
  document.body.append(page);
  const root = createRoot(page);
  roots.push(root);
  await act(async () => root.render(element));
  return page;
}

/** Time passes with the page as it is: its timers run, and its frames only while it is seen. */
async function pass(ms: number) {
  for (let spent = 0; spent < ms; spent += 100)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(Math.min(100, ms - spent));
      if (visible) for (const frame of frames.splice(0)) frame(performance.now());
    });
}
async function show(next: boolean) {
  visible = next;
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}
/** The computer sleeps: the clock moves on and no timer runs. */
async function sleep(ms: number) {
  await show(false);
  vi.setSystemTime(Date.now() + ms);
  await show(true);
}

describe("a window seen again", () => {
  it("reads how long work has gone on, each second and at once after being hidden or asleep", async () => {
    const since = new Date(Date.now() - 5_000).toISOString();
    const page = await mount(<Elapsed live since={since} />);
    expect(page.textContent).toBe("5s");
    await pass(3_000);
    expect(page.textContent).toBe("8s");
    await show(false);
    await pass(60_000);
    await show(true);
    await pass(1_000);
    expect(page.textContent).toBe("1m 9s");
    await sleep(3_600_000);
    await pass(1_000);
    expect(page.textContent).toMatch(/^1h 1m/u);
  });

  it("shows the reply as far as it was written meanwhile, and the saved one if it ended", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    const threadId = createId("thread");
    const itemId = createId("message");
    const store = client.getThreadItemText(threadId)!;
    const frame = {
      type: "host.live" as const,
      subscriptionId: "detail:0" as const,
      generation: 1,
      scope: { kind: "thread" as const, threadId },
      liveBootId: crypto.randomUUID(),
      runId: createId("run"),
      attemptId: createId("runAttempt"),
      bindingGeneration: 1,
      streamId: itemId,
      itemId,
      afterSequence: "0",
    };
    let length = 0;
    const write = async (text: string) => {
      const offset = length;
      length += text.length;
      await act(async () => {
        store.apply(
          { ...frame, update: { operation: "append", text, offset, totalLength: length } },
          "1",
        );
      });
    };
    const message = {
      id: itemId,
      itemId,
      kind: "message",
      body: "Saved reply",
    } as unknown as MessageEntry;
    function Reply() {
      const shown = useTranscriptMessage(client as HostClient, threadId, message, false);
      return <Markdown streaming={shown.streaming === true} text={shown.body} />;
    }
    try {
      const page = await mount(<Reply />);
      expect(page.textContent).toBe("Saved reply");
      await write("One **two**");
      await pass(200);
      expect(page.textContent).toBe("One two");
      await show(false);
      for (const word of [" three", " four", " five"]) {
        await write(word);
        await pass(500);
      }
      await show(true);
      await pass(200);
      expect(page.textContent).toBe("One two three four five");
      await show(false);
      await write(" never seen");
      await act(async () => {
        store.apply({ ...frame, update: { operation: "close" } }, "1");
      });
      await show(true);
      await pass(200);
      expect(page.textContent).toBe("Saved reply");
    } finally {
      client.dispose();
    }
  });
});

describe.each(["a saved password", "a saved card"] as const)("an approval to use %s", (kind) => {
  const lastsMs = 60_000;
  async function ask() {
    const request = kind === "a saved card" ? mockCardUseRequest() : mockPasswordSignInRequest();
    if (request.payload.kind !== "browser.password-sign-in") throw new Error("Wrong request");
    request.payload.expiresAt = new Date(Date.now() + lastsMs).toISOString();
    const client = new MockHostClient({ latencyMs: 0, pendingRequests: [request] });
    const reviewed = await client.readRequest(request.originatingThreadId!, request.id);
    if (!reviewed) throw new Error("The request never appeared");
    const Body = kind === "a saved card" ? CardUseRequestBody : PasswordSignInRequestBody;
    const page = await mount(<Body client={client} disabled={false} request={reviewed} />);
    await pass(100);
    const choice = page.querySelector<HTMLInputElement>("input[type=radio]:not(:checked)");
    if (choice) await act(async () => choice.click());
    const offered = () =>
      [...page.querySelectorAll<HTMLButtonElement>(".btn--primary")].some(
        (button) => !button.disabled,
      );
    expect(offered(), page.innerHTML).toBe(true);
    return { offered, done: () => client.dispose() };
  }

  it("is offered to its end and not after it, with nothing else happening", async () => {
    const card = await ask();
    try {
      await pass(lastsMs - 1_000);
      expect(card.offered()).toBe(true);
      await pass(7_000);
      expect(card.offered()).toBe(false);
    } finally {
      card.done();
    }
  });

  it("is no longer offered on a computer that slept past its end", async () => {
    const card = await ask();
    try {
      await pass(1_000);
      await sleep(lastsMs * 10);
      await pass(6_000);
      expect(card.offered()).toBe(false);
    } finally {
      card.done();
    }
  });
});
