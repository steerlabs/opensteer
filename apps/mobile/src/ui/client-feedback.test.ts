// @vitest-environment happy-dom
import { HostTransportError } from "@opensteer/client/connections";
import { controlledClientSession } from "@opensteer/client/test-support";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  notDone,
  observeScreenAction,
  refusal,
  screenAction,
  useScreenAction,
  type ScreenActionSpec,
} from "./client-feedback.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

it("says the verb of the latest spec under a key two verbs share", async () => {
  const session = controlledClientSession();
  session.change({ network: "offline", phase: "recovering" });
  const spec = (done: string) => ({ label: "restart the worker", done, execute: async () => {} });
  screenAction(session, "worker:1", spec("reopened"));
  const outcome = await screenAction(session, "worker:1", spec("resumed")).run(undefined);
  expect(outcome).toMatchObject({ kind: "not-sent", issue: { done: "resumed" } });
});

function countedSession() {
  const session = controlledClientSession();
  let live = 0;
  const subscribe = session.connection.subscribe;
  session.connection.subscribe = (listener) => {
    live += 1;
    const unsubscribe = subscribe(listener);
    return () => {
      live -= 1;
      unsubscribe();
    };
  };
  return { session, live: () => live };
}

const lost = () => new HostTransportError("timed-out");

it("lets go of rows that are gone, keeping a running action and one awaiting Check until settled", async () => {
  vi.useFakeTimers();
  const { session, live } = countedSession();
  const quiet = { label: "close this tab", done: "closed", execute: async () => {} };
  const rows = Array.from({ length: 50 }, (_, i) => [
    observeScreenAction(session, `close:${i}`, quiet),
    observeScreenAction(session, `pin:${i}`, quiet),
  ]).flat();
  expect(live()).toBe(100);

  let finish!: () => void;
  const running = observeScreenAction(session, "close:running", {
    ...quiet,
    execute: () => new Promise<void>((resolve) => (finish = resolve)),
  });
  void running.action.run(undefined);
  const checkable = {
    ...quiet,
    execute: () => Promise.reject(lost()),
    reconcile: async () => notDone("closed"),
  };
  const lostAnswer = observeScreenAction(session, "close:lost", checkable);
  expect(await lostAnswer.action.run(undefined)).toMatchObject({ kind: "unconfirmed" });

  for (const row of [...rows, running, lostAnswer]) row.release();
  await vi.runAllTimersAsync();
  expect(live()).toBe(2);
  expect(screenAction(session, "close:lost", checkable)).toBe(lostAnswer.action);

  finish();
  await vi.runAllTimersAsync();
  expect(live()).toBe(1);

  await lostAnswer.action.reconcile();
  await vi.runAllTimersAsync();
  expect(live()).toBe(0);
  expect(screenAction(session, "close:lost", checkable)).not.toBe(lostAnswer.action);
});

it("keeps at most 32 unwatched outcomes awaiting Check, dropping the oldest", async () => {
  vi.useFakeTimers();
  const { session, live } = countedSession();
  const spec = {
    label: "close this tab",
    execute: () => Promise.reject(lost()),
    reconcile: async () => null,
  };
  const actions = [];
  for (let i = 0; i < 40; i += 1) {
    const row = observeScreenAction(session, `close:${i}`, spec);
    await row.action.run(undefined);
    row.release();
    actions.push(row.action);
    await vi.runAllTimersAsync();
  }
  expect(live()).toBe(32);
  expect(screenAction(session, "close:39", spec)).toBe(actions[39]);
  expect(screenAction(session, "close:0", spec)).not.toBe(actions[0]);
});

type ActionHandle = ReturnType<typeof useScreenAction<undefined, void>>;

function mountActionHook(
  session: ReturnType<typeof controlledClientSession>,
  key: string,
  spec: ScreenActionSpec<undefined, void>,
) {
  let latest: ActionHandle | null = null;
  function Harness() {
    latest = useScreenAction(session, key, spec);
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(createElement(Harness)));
  return {
    get current() {
      return latest!;
    },
    unmount() {
      act(() => root.unmount());
    },
  };
}

it("keeps synchronous offline not-sent feedback visible on a lazy useScreenAction across sweep ticks", async () => {
  vi.useFakeTimers();
  const { session, live } = countedSession();
  session.change({ network: "offline", phase: "recovering" });
  const spec: ScreenActionSpec<undefined, void> = {
    label: "close this tab",
    done: "closed",
    execute: async () => {},
  };

  // Lazy mount allocates no ClientAction until run.
  const hook = mountActionHook(session, "offline:direct", spec);
  expect(live()).toBe(0);
  expect(hook.current.line).toBeNull();

  // Run and let the 0ms sweep fire before React passive effects observe.
  await act(async () => {
    const outcome = await hook.current.run(undefined);
    expect(outcome.kind).toBe("not-sent");
    vi.advanceTimersByTime(0);
  });
  expect(live()).toBe(1);
  expect(hook.current.line).not.toBeNull();

  // Still visible well past the sweep tick, then clears after notSentMs (6s).
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(hook.current.line).not.toBeNull();

  await act(async () => {
    vi.advanceTimersByTime(5_000);
  });
  expect(hook.current.line).toBeNull();

  // External screenAction run targeting a mounted lazy hook also survives the 0ms sweep.
  const externalHook = mountActionHook(session, "offline:external", spec);
  await act(async () => {
    await screenAction(session, "offline:external", spec).run(undefined);
    vi.advanceTimersByTime(0);
  });
  expect(externalHook.current.line).not.toBeNull();

  hook.unmount();
  externalHook.unmount();
  await vi.runAllTimersAsync();
  expect(live()).toBe(0);
});

it("keeps fast-rejected action feedback visible on a lazy useScreenAction across sweep ticks", async () => {
  vi.useFakeTimers();
  const { session, live } = countedSession();
  const spec: ScreenActionSpec<undefined, void> = {
    label: "rename this group",
    execute: () => Promise.reject(refusal("blocked", "Name is already in use.")),
  };

  const hook = mountActionHook(session, "reject:fast", spec);
  await act(async () => {
    const outcome = await hook.current.run(undefined);
    expect(outcome.kind).toBe("rejected");
    vi.advanceTimersByTime(0);
  });
  expect(hook.current.line).toMatchObject({
    haptic: "error",
    text: "Couldn't rename this group.",
    tone: "danger",
  });

  hook.unmount();
  await vi.runAllTimersAsync();
  expect(live()).toBe(0);
});

it("does not dismiss shared-key action state when one of two hooks unmounts, and sweeps when the last unmounts", async () => {
  vi.useFakeTimers();
  const { session, live } = countedSession();
  session.change({ network: "offline", phase: "recovering" });
  const spec: ScreenActionSpec<undefined, void> = {
    label: "pin this tab",
    done: "pinned",
    execute: async () => {},
  };

  let first: ActionHandle | null = null;
  let second: ActionHandle | null = null;
  function First() {
    first = useScreenAction(session, "shared:key", spec);
    return null;
  }
  function Second() {
    second = useScreenAction(session, "shared:key", spec);
    return null;
  }
  function Pair(props: { readonly showFirst: boolean; readonly showSecond: boolean }) {
    return createElement(
      "div",
      null,
      props.showFirst ? createElement(First) : null,
      props.showSecond ? createElement(Second) : null,
    );
  }

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(createElement(Pair, { showFirst: true, showSecond: true })));

  await act(async () => {
    await first!.run(undefined);
    vi.advanceTimersByTime(0);
  });
  expect(first!.line).not.toBeNull();
  expect(second!.line).not.toBeNull();

  // Unmounting the first hook must not dismiss or sweep while the second is still mounted.
  await act(async () => {
    root.render(createElement(Pair, { showFirst: false, showSecond: true }));
    vi.advanceTimersByTime(0);
  });
  expect(live()).toBe(1);
  expect(second!.line).not.toBeNull();
  expect(second!.state.issue).not.toBeNull();

  // Unmounting the last hook dismisses and sweeps the entry cleanly.
  await act(async () => {
    root.render(createElement(Pair, { showFirst: false, showSecond: false }));
  });
  await vi.runAllTimersAsync();
  expect(live()).toBe(0);
});

it("still sweeps an external screenAction cleanly when no hook is mounted", async () => {
  vi.useFakeTimers();
  const { session, live } = countedSession();
  session.change({ network: "offline", phase: "recovering" });
  const spec: ScreenActionSpec<undefined, void> = {
    label: "close this tab",
    done: "closed",
    execute: async () => {},
  };

  const outcome = await screenAction(session, "unwatched:offline", spec).run(undefined);
  expect(outcome.kind).toBe("not-sent");
  expect(live()).toBe(1);

  await vi.runAllTimersAsync();
  expect(live()).toBe(0);
});
