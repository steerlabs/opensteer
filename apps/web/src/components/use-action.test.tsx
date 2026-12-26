// @vitest-environment happy-dom
import type { ClientConnectionState, ClientSession } from "@opensteer/client/connections";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localSession, Refusal, useAct, useAction } from "./use-action.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function sessionWith(patch: Partial<ClientConnectionState>): ClientSession {
  const state = { ...localSession.connection.getSnapshot(), ...patch };
  return { connection: { getSnapshot: () => state, subscribe: () => () => {}, retry() {} } };
}

async function mount(session: ClientSession, execute: () => Promise<string>) {
  let latest: ReturnType<typeof useAction<void, string>> | null = null;
  function Probe() {
    latest = useAction<void, string>(session, {
      label: "start this task",
      done: "started",
      happened: "this task started",
      execute,
    });
    return latest.line?.text ?? null;
  }
  const page = document.createElement("div");
  document.body.append(page);
  const root = createRoot(page);
  cleanups.push(() => {
    act(() => root.unmount());
    page.remove();
  });
  // Development's double mount must not leave the action disposed.
  await act(async () =>
    root.render(
      <StrictMode>
        <Probe />
      </StrictMode>,
    ),
  );
  return { page, run: () => latest!.run() };
}

it("runs once mounted under StrictMode and confirms the answer", async () => {
  const execute = vi.fn(async () => "thread");
  const { page, run } = await mount(localSession, execute);
  let outcome: unknown;
  await act(async () => {
    outcome = await run();
  });
  expect(execute).toHaveBeenCalledOnce();
  expect(outcome).toEqual({ kind: "confirmed", value: "thread" });
  expect(page.textContent).toBe("");
});

it("says it didn't start beside the control, without sending, when the device is offline", async () => {
  const execute = vi.fn(async () => "thread");
  const { page, run } = await mount(sessionWith({ network: "offline" }), execute);
  await act(async () => {
    await run();
  });
  expect(execute).not.toHaveBeenCalled();
  expect(page.textContent).toBe("Not started. You're offline.");
});

describe("what a screen starts", () => {
  let latest!: ReturnType<typeof useAct>;
  async function probe(session: ClientSession | null = null) {
    function Probe({ session }: { readonly session: ClientSession | null }) {
      latest = useAct(session);
      return `${latest.pending ? "Working. " : ""}${latest.error ?? ""}`;
    }
    const page = document.body.appendChild(document.createElement("div"));
    const root = createRoot(page);
    cleanups.push(() => {
      act(() => root.unmount());
      page.remove();
    });
    const show = (by: ClientSession | null) =>
      act(async () =>
        root.render(
          <StrictMode>
            <Probe session={by} />
          </StrictMode>,
        ),
      );
    await show(session);
    return { page, show };
  }
  /** Starts work that is settled by hand; `no` refuses it in these words. */
  async function start() {
    const work = Promise.withResolvers<void>();
    let answer!: Promise<boolean>;
    await act(async () => {
      answer = latest.run({ label: "do this" }, () => work.promise);
    });
    const settle = (by: () => void) => act(async () => (by(), void (await answer)));
    return {
      answer,
      ok: () => settle(work.resolve),
      no: (words: string) => settle(() => work.reject(new Refusal(words))),
    };
  }

  it.each([
    ["last", ["B", "A"], ["B was refused.", "B was refused."]],
    ["first", ["A", "B"], ["Working. ", "B was refused."]],
  ])("belongs to the last start when the one before answers %s", async (_when, order, seen) => {
    const { page } = await probe();
    const starts = { A: await start(), B: await start() };
    for (const [at, name] of order.entries()) {
      await starts[name as "A" | "B"].no(`${name} was refused.`);
      expect(page.textContent).toBe(seen[at]);
    }
  });

  it("belongs to the screen once it spoke, and another session begins anew", async () => {
    const { page, show } = await probe();
    const late = await start();
    await act(async () => latest.say("Choose one first."));
    await late.no("Too late.");
    expect(page.textContent).toBe("Choose one first.");
    const left = await start();
    await show(sessionWith({}));
    await show(null);
    await left.no("Too late.");
    expect(page.textContent).toBe("");
  });

  it.each(["works after", "is refused after", "never answers", "was refused before"])(
    "ends with signing out, also when the work %s it",
    async (end) => {
      let state = localSession.connection.getSnapshot();
      const listeners = new Set<() => void>();
      const { page } = await probe({
        connection: {
          getSnapshot: () => state,
          retry() {},
          subscribe: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
      });
      const work = await start();
      if (end === "was refused before") {
        await work.no("Not now.");
        expect(page.textContent).toBe("Not now.");
      }
      await act(async () => {
        state = { ...state, scope: null };
        for (const listener of listeners) listener();
      });
      expect(page.textContent).toBe("");
      if (end === "works after") await work.ok();
      if (end === "is refused after") await work.no("Not yours any more.");
      expect(page.textContent).toBe("");
      if (end !== "never answers") expect(await work.answer).toBe(false);
    },
  );
});
