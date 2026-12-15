// @vitest-environment happy-dom
import { signInCodeInput } from "@opensteer/client/host";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InputRow } from "./settings-form-primitives.android.js";

/** Every text value written back to the field from reconciliation/reset: each one moves the caret. */
const writes = vi.hoisted(() => [] as string[]);
/**
 * Models Android's two-thread boundary (`ExpoUIModule.kt:126-136` + `TextFieldShared.kt:288-294`):
 * - `onUiThread` tracks whether code is currently running on the Android main Looper.
 * - `deferUi` queues `scheduleOnUI` tasks (and off-main-thread `ObservableState.set` calls) so
 *   tests can interleave newer native typing/pastes before a queued write executes.
 * - `deferRn` queues `scheduleOnRN` deliveries so tests can model delayed JS event delivery.
 */
const runtime = vi.hoisted(() => {
  const uiQueue: (() => void)[] = [];
  const rnQueue: (() => void)[] = [];
  const state = {
    deferUi: false,
    deferRn: false,
    onUiThread: false,
    runOnUi(fn: () => void) {
      const previous = state.onUiThread;
      state.onUiThread = true;
      try {
        fn();
      } finally {
        state.onUiThread = previous;
      }
    },
    enqueueUi(fn: () => void) {
      if (state.deferUi) {
        uiQueue.push(fn);
      } else {
        state.runOnUi(fn);
      }
    },
    enqueueRn(fn: () => void) {
      if (state.deferRn) {
        rnQueue.push(fn);
      } else {
        fn();
      }
    },
    flushUi() {
      while (uiQueue.length > 0) {
        const next = uiQueue.shift()!;
        state.runOnUi(next);
      }
    },
    flushRnNext() {
      const next = rnQueue.shift();
      next?.();
    },
    flushRnAll() {
      while (rnQueue.length > 0) {
        const next = rnQueue.shift()!;
        next();
      }
    },
    pendingUiCount: () => uiQueue.length,
    pendingRnCount: () => rnQueue.length,
    reset() {
      uiQueue.length = 0;
      rnQueue.length = 0;
      state.deferUi = false;
      state.deferRn = false;
      state.onUiThread = false;
    },
  };
  return state;
});
/** The field's own native UI-thread edit trigger: writes native buffer and runs `onValueChange` synchronously on UI thread. */
const field = vi.hoisted(() => ({
  key: (_text: string): void => undefined,
}));

vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) =>
    runtime.enqueueRn(() => fn(...args)),
  scheduleOnUI: (fn: () => void) => runtime.enqueueUi(fn),
}));

vi.mock("@expo/ui/jetpack-compose", async () => {
  const { compose } = await import("../../test-support/jetpack-compose-mock.js");
  const { useRef, useState } = await import("react");
  return {
    ...compose,
    // Mirrors `@expo/ui`'s `ObservableState` (`ExpoUIModule.kt:122-137`):
    // - `.get()` / `.value` reads the live buffer synchronously.
    // - `.set()` applies synchronously on the UI thread, and queues onto the UI thread when called off-main.
    useNativeState: <T,>(initial: T) => {
      const [, setRenderValue] = useState(initial);
      const liveRef = useRef(initial);
      const isText = typeof initial === "string";
      const handleRef = useRef<{
        readonly value: T;
        get: () => T;
        set: (next: T) => void;
        typed: (next: T) => void;
      } | null>(null);
      if (handleRef.current === null) {
        const get = () => liveRef.current;
        const applySet = (next: T) => {
          if (isText) writes.push(String(next));
          liveRef.current = next;
          setRenderValue(next);
        };
        const set = (next: T) => {
          if (runtime.onUiThread) {
            applySet(next);
          } else {
            runtime.enqueueUi(() => applySet(next));
          }
        };
        const typed = (next: T) => {
          liveRef.current = next;
          setRenderValue(next);
        };
        handleRef.current = {
          get value() {
            return get();
          },
          get,
          set,
          typed,
        };
      }
      return handleRef.current;
    },
    // As `TextFieldShared.kt:288-294`: native updates `state.value` on the UI thread, then runs
    // the worklet `onValueChange` synchronously on that same UI thread.
    OutlinedTextField: Object.assign(
      ({
        value,
        onValueChange,
      }: {
        readonly value: { readonly value: string; typed(next: string): void };
        readonly onValueChange: (next: string) => void;
      }) => {
        field.key = (text) => {
          runtime.runOnUi(() => {
            value.typed(text);
            onValueChange(text);
          });
        };
        return (
          <textarea
            onChange={(event) => field.key(event.currentTarget.value)}
            value={value.value}
          />
        );
      },
      { Label: () => null },
    ),
  };
});
vi.mock(
  "@expo/ui/jetpack-compose/modifiers",
  async () => (await import("../../test-support/jetpack-compose-mock.js")).composeModifiers,
);
vi.mock("expo-symbols", () => ({ SymbolView: () => null }));
vi.mock("react-native", () => ({ useWindowDimensions: () => ({ fontScale: 1 }) }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../theme.js", () => ({ color: new Proxy({}, { get: () => "#000000" }) }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let element: HTMLDivElement;
let root: Root;
let setValue: (value: string) => void = () => undefined;

/**
 * A caller holding the value in state, as a form does: it takes each key as it comes (`take`
 * shapes it first, as a code field keeps only six digits), and can set the value itself.
 */
function Caller(props: {
  readonly onChange?: (value: string) => void;
  readonly take?: (value: string) => string | null;
}) {
  const [value, set] = useState("");
  setValue = set;
  return (
    <InputRow
      label="Name"
      onChange={(next) => {
        props.onChange?.(next);
        const taken = props.take === undefined ? next : props.take(next);
        if (taken !== null) set(taken);
      }}
      value={value}
    />
  );
}

/** Several keys delivered in one React batch before the first commit. */
function typeBatch(keys: readonly string[]) {
  act(() => {
    for (const key of keys) field.key(key);
  });
}

function shown(): string {
  return element.querySelector("textarea")!.value;
}

beforeEach(() => {
  writes.length = 0;
  runtime.reset();
  element = document.createElement("div");
  root = createRoot(element);
});

afterEach(() => {
  act(() => root.unmount());
});

function type(text: string) {
  const field = element.querySelector("textarea")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("never writes the field while the caller keeps up with fast typing", () => {
  const onChange = vi.fn();
  act(() => root.render(<Caller onChange={onChange} />));

  for (const text of ["a", "ab", "abc", "ab", "abd"]) type(text);

  expect(onChange.mock.calls.map(([value]) => value)).toEqual(["a", "ab", "abc", "ab", "abd"]);
  expect(shown()).toBe("abd");
  // Each answer was a key the field had drawn: the caret never moved.
  expect(writes).toEqual([]);
});

it("never writes the field when native typing runs ahead of the JS event queue or arrives in a batch", () => {
  const onChange = vi.fn();
  act(() => root.render(<Caller onChange={onChange} />));

  // Native UI thread draws "a" and "ab" before JS processes the "a" event: committing "a" must
  // not overwrite the native buffer ("ab").
  runtime.deferRn = true;
  act(() => {
    field.key("a");
    field.key("ab");
  });
  act(() => runtime.flushRnNext());
  expect(shown()).toBe("ab");
  expect(writes).toEqual([]);

  act(() => runtime.flushRnNext());
  expect(shown()).toBe("ab");
  expect(writes).toEqual([]);
  runtime.deferRn = false;

  // Multiple accepted keystrokes batched into one commit also skip `text.set`.
  typeBatch(["abc", "abcd"]);
  expect(shown()).toBe("abcd");
  expect(writes).toEqual([]);
});

it("reconciles batched typing through the real six-digit normalizer without leaving extra digits", () => {
  const seen: string[] = [];
  act(() =>
    root.render(
      <Caller onChange={(raw) => seen.push(signInCodeInput(raw))} take={signInCodeInput} />,
    ),
  );

  type("48291");
  expect(writes).toEqual([]);

  // Typing "3" and "7" before React commits: the normalizer clamps both to "482913", so the
  // native buffer ("4829137") must reconcile immediately back to 6 digits instead of drifting.
  typeBatch(["482913", "4829137"]);
  expect(seen.at(-1)).toBe("482913");
  expect(shown()).toBe("482913");
  expect(writes).toEqual(["482913"]);
});

it("never lets a delayed rejected edit overwrite newer native input during normalization", () => {
  let committed = "";
  function TrackedCaller(props: { readonly take: (value: string) => string }) {
    const [value, set] = useState("");
    committed = value;
    setValue = set;
    return <InputRow label="Code" onChange={(next) => set(props.take(next))} value={value} />;
  }

  act(() => root.render(<TrackedCaller take={signInCodeInput} />));
  type("482913");
  expect(committed).toBe("482913");
  expect(shown()).toBe("482913");

  // Case 1: native types 7th digit then backspaces twice (`482913 -> 4829137 -> 482913 -> 48291`)
  // before the delayed `4829137` event reaches JS.
  runtime.deferRn = true;
  act(() => {
    field.key("4829137");
    field.key("482913");
    field.key("48291");
  });
  act(() => runtime.flushRnNext());
  act(() => runtime.flushRnNext());
  act(() => runtime.flushRnNext());
  expect(committed).toBe("48291");
  expect(shown()).toBe("48291");
  expect(writes).toEqual([]);

  // Case 2: native types 7th digit then pastes a new 6-digit code (`482913 -> 4829137 -> 137904`)
  // before the delayed `4829137` event reaches JS. Displayed and submitted code MUST match.
  runtime.deferRn = false;
  type("482913");
  runtime.deferRn = true;
  act(() => {
    field.key("4829137");
    field.key("137904");
  });
  act(() => runtime.flushRnNext());
  act(() => runtime.flushRnNext());
  expect(committed).toBe("137904");
  expect(shown()).toBe("137904");
  expect(writes).toEqual([]);

  // Case 3: native types 7th digit then pastes a formatted code (`137 904`) that ALSO normalizes.
  runtime.deferRn = false;
  type("482913");
  runtime.deferRn = true;
  act(() => {
    field.key("4829137");
    field.key("137 904");
  });
  act(() => runtime.flushRnNext());
  expect(writes).toEqual([]);
  act(() => runtime.flushRnNext());
  expect(committed).toBe("137904");
  expect(shown()).toBe("137904");
  expect(writes).toEqual(["137904"]);

  // Case 4: stateful rejection cycle (`482913 -> 4829137 -> 137904 -> 4829137`) where native ends
  // on the same rejected text as the first delayed event: JS still reconciles to the committed code.
  runtime.deferRn = false;
  writes.length = 0;
  function StatefulRejectCaller() {
    const [value, set] = useState("482913");
    committed = value;
    setValue = set;
    return (
      <InputRow
        label="Code"
        onChange={(next) => set((prev) => (next.length <= 6 ? next : prev))}
        value={value}
      />
    );
  }
  act(() => root.render(<StatefulRejectCaller />));
  runtime.deferRn = true;
  act(() => {
    field.key("4829137");
    field.key("137904");
    field.key("4829137");
  });
  act(() => runtime.flushRnNext());
  act(() => runtime.flushRnNext());
  act(() => runtime.flushRnNext());
  expect(committed).toBe("137904");
  expect(shown()).toBe("137904");
});

it("drops a queued UI-thread reconciliation write when a newer paste lands before the write executes", () => {
  let committed = "";
  let triggerRerender: () => void = () => undefined;
  function DeferredCaller() {
    const [value, set] = useState("482913");
    const [, bump] = useState(0);
    committed = value;
    setValue = set;
    triggerRerender = () => bump((n) => n + 1);
    return <InputRow label="Code" onChange={(next) => set(signInCodeInput(next))} value={value} />;
  }

  act(() => root.render(<DeferredCaller />));
  expect(committed).toBe("482913");
  expect(shown()).toBe("482913");

  // Enable deferred UI-thread execution (matching Android's main Looper queue).
  runtime.deferUi = true;

  // 1. Rejecting `4829137` queues a UI-thread write to restore `482913` (not yet executed).
  act(() => field.key("4829137"));
  expect(committed).toBe("482913");
  expect(runtime.pendingUiCount()).toBe(1);

  // 2. Before that queued write runs on the UI thread, the user pastes `137904` and JS commits it.
  act(() => field.key("137904"));
  expect(committed).toBe("137904");
  expect(shown()).toBe("137904");

  // 3. Now the queued write from step 1 executes on the UI thread: because `revision` advanced,
  // it MUST NOT overwrite `137904` with `482913`.
  act(() => runtime.flushUi());
  expect(writes).toEqual([]);
  expect(committed).toBe("137904");
  expect(shown()).toBe("137904");

  // 4. An unrelated parent re-render keeps displayed and committed values identical.
  act(() => triggerRerender());
  expect(committed).toBe("137904");
  expect(shown()).toBe("137904");
  expect(writes).toEqual([]);

  // 5. Conversely, when no newer edit arrives before `flushUi()`, the queued rejection DOES apply.
  act(() => field.key("1379049"));
  expect(committed).toBe("137904");
  expect(shown()).toBe("1379049");
  act(() => runtime.flushUi());
  expect(shown()).toBe("137904");
  expect(writes).toEqual(["137904"]);
});

it("reconciles multiple pending edits delivered after an external reset without leaving the field blank", () => {
  let committed = "";
  let triggerRerender: () => void = () => undefined;
  function ResetRaceCaller() {
    const [value, set] = useState("482913");
    const [, bump] = useState(0);
    committed = value;
    setValue = set;
    triggerRerender = () => bump((n) => n + 1);
    return <InputRow label="Code" onChange={(next) => set(signInCodeInput(next))} value={value} />;
  }

  act(() => root.render(<ResetRaceCaller />));
  expect(committed).toBe("482913");
  expect(shown()).toBe("482913");

  // 1. Two native edits happen on the UI thread before JS receives either.
  runtime.deferRn = true;
  runtime.deferUi = true;
  act(() => {
    field.key("13790");
    field.key("137904");
  });

  // 2. An external reset clears the field to "" and executes on the UI thread first.
  act(() => setValue(""));
  act(() => runtime.flushUi());
  expect(committed).toBe("");
  expect(shown()).toBe("");

  // 3. Deliver each pending JS edit separately and flush UI reconciliation after each:
  // the first edit's check is rejected by the newer revision, and the second edit restores
  // the field to "137904" so displayed and committed values stay identical.
  act(() => runtime.flushRnNext());
  act(() => runtime.flushUi());
  expect(committed).toBe("13790");
  expect(shown()).toBe("");

  act(() => runtime.flushRnNext());
  act(() => runtime.flushUi());
  expect(committed).toBe("137904");
  expect(shown()).toBe("137904");

  act(() => triggerRerender());
  expect(committed).toBe("137904");
  expect(shown()).toBe("137904");
});

it("shows at once the value the caller made of a key, such as a seventh digit refused", () => {
  act(() => root.render(<Caller take={signInCodeInput} />));

  type("48291");
  type("482913");
  expect(writes).toEqual([]);

  // The caller keeps "482913": its value does not change, and the field takes it back anyway.
  type("4829137");
  expect(shown()).toBe("482913");

  // A paste with a space is kept as its digits.
  act(() => setValue(""));
  type("482 913");
  expect(shown()).toBe("482913");
});

it("takes a value the caller sets itself, such as a reset", () => {
  act(() => root.render(<Caller />));

  type("draft");
  act(() => setValue(""));

  expect(shown()).toBe("");
});

it("takes a reset to a value typed before, every time", () => {
  act(() => root.render(<Caller />));

  type("abc");
  act(() => setValue(""));
  expect(shown()).toBe("");

  // The same text typed again and reset again: neither is mistaken for a key's late answer.
  type("a");
  type("ab");
  type("abc");
  act(() => setValue(""));
  expect(shown()).toBe("");

  type("x");
  act(() => setValue("abc"));
  expect(shown()).toBe("abc");
});
