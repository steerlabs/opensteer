import { DisplayEditingRefusal, DisplayEditingStopped } from "@opensteer/client/integrations";
import { presentFailure } from "../use-action.js";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from "react";
import {
  createEditingState,
  editingRefusalMessages,
  reduceEditing,
  resolveEditingBinding,
  type EditingOperation,
  type EditingProxyEvent,
  type EditingProxyState,
  type EditingTargetAbilities,
  type EditingViewerPlatform,
  type EditingClipboardPayloadItem,
} from "@opensteer/client/editing";
import type { ViewerClipboardResult } from "@opensteer/client/host";
import type { EditingContext } from "@opensteer/protocol/editing";
import { desktopBridge } from "../../desktop/desktop-bridge.js";
import { useWindowInForeground } from "../../ui-utils.js";
import { ProxyField, type RemoteProxyElement } from "./proxy-field.js";
import { editingProxyAttributes } from "./proxy-attributes.js";
import { ViewerClipboard } from "./viewer-clipboard.js";
import "./remote-editing.css";

export interface RemoteEditingWire {
  /** The display receipt is shown by the surface that owns all of its input. */
  readonly showsInputReceipts?: boolean;
  send(operation: EditingOperation): Promise<ViewerClipboardResult | undefined>;
  /** P2: sends a dependent operation group in one atomic batch on display targets. */
  sendBatch?(operations: readonly EditingOperation[]): Promise<ViewerClipboardResult | undefined>;
  subscribeClipboard?(
    onWritten: (items: readonly EditingClipboardPayloadItem[]) => void,
    onError?: (message: string) => void,
  ): () => void;
}
export interface RemoteEditingProxyHandle {
  cancel(): void;
  focus(touch?: boolean): void;
  pointerDown(): void;
  activate(): void;
  perform(operation: EditingOperation): void;
  pasteFromMenu(contextId?: string): void;
  copyText(text: string): void;
}
export interface RemoteCaretPosition {
  readonly left: number;
  readonly top: number;
  readonly height: number;
}
export function viewerEditingPlatform(): EditingViewerPlatform {
  const platform = navigator.platform;
  if (
    /iPad|iPhone|iPod/u.test(navigator.userAgent) ||
    (platform === "MacIntel" && navigator.maxTouchPoints > 1)
  )
    return "ios";
  if (/Mac/u.test(platform)) return "mac";
  if (/Win/u.test(platform)) return "windows";
  if (/CrOS/u.test(navigator.userAgent)) return "chromeos";
  return /Android/u.test(navigator.userAgent) ? "android" : "linux";
}
const snapshot = (element: RemoteProxyElement): EditingProxyState => ({
  value: element.value,
  selectionStart: element.selectionStart ?? element.value.length,
  selectionEnd: element.selectionEnd ?? element.value.length,
});

/** A surface supplies its wire, abilities and mapped caret; native editing stays here. */
export function RemoteEditingProxy({
  abilities,
  caret,
  context,
  enabled,
  label,
  listbox = null,
  onKey,
  onLeave,
  cancelCompositionOnBlur = false,
  platform,
  ref,
  wire,
}: {
  readonly abilities: EditingTargetAbilities;
  readonly caret: RemoteCaretPosition | null;
  readonly context: EditingContext | null;
  readonly enabled: boolean;
  readonly label: string;
  readonly cancelCompositionOnBlur?: boolean;
  /** A list shown for this field, whose highlighted option the field announces. */
  readonly listbox?: { readonly id: string; readonly active: string } | null;
  /** Sees each key first; true keeps the key, and its release, from the target. */
  readonly onKey?: ((event: KeyboardEvent) => boolean) | undefined;
  readonly onLeave?: (() => void) | undefined;
  readonly platform?: EditingViewerPlatform;
  readonly ref?: Ref<RemoteEditingProxyHandle>;
  readonly wire: RemoteEditingWire;
}) {
  const element = useRef<RemoteProxyElement | null>(null);
  const lastElement = useRef<RemoteProxyElement | null>(null);
  const restoreFocus = useRef(false);
  const state = useRef(createEditingState(platform ?? viewerEditingPlatform(), abilities));
  const current = useRef({
    enabled,
    context,
    abilities,
    wire,
    onKey,
    onLeave,
    cancelCompositionOnBlur,
  });
  current.current = { enabled, context, abilities, wire, onKey, onLeave, cancelCompositionOnBlur };
  const keptKeys = useRef(new Set<string>());
  const [preedit, setPreedit] = useState("");
  const [error, setError] = useState<string | null>(null);
  const touchFocus = useRef(false);
  const alive = useRef(true);
  const revision = useRef(0);
  const nativePasteId = useRef(0);
  const pendingNativePaste = useRef<{
    readonly id: number;
    readonly contextId: string | undefined;
  } | null>(null);
  /** What the page copied that this browser would not write without a gesture: one tap writes it. */
  const [copyOffer, setCopyOffer] = useState<readonly EditingClipboardPayloadItem[] | null>(null);
  const clipboard = useRef<ViewerClipboard | null>(null);
  if (!clipboard.current) {
    const native = desktopBridge()?.writeViewerClipboard;
    clipboard.current = new ViewerClipboard(
      (message) => {
        if (alive.current) setError(message);
      },
      native,
      (items) => {
        if (alive.current) setCopyOffer(items);
      },
    );
  }
  // An offer the person leaves alone goes after a while; a newer copy replaces it. One made while
  // they were in another app waits for them.
  const inFront = useWindowInForeground();
  useEffect(() => {
    if (!copyOffer || !inFront) return;
    const timer = setTimeout(() => setCopyOffer(null), 30_000);
    return () => clearTimeout(timer);
  }, [copyOffer, inFront]);
  // A refusal this page explains itself, in its own words.
  const refuse = useCallback((words: string) => {
    if (alive.current) setError(words);
  }, []);
  // What this view sent and the device has not answered, and the refusal of input that never
  // left it is showing: that refusal ("still catching up") is true only until the device has
  // answered everything it was waiting on, and goes then.
  const sending = useRef(0);
  const refusalShown = useRef<string | null>(null);
  const tracked = useCallback(<T,>(sent: Promise<T>): Promise<T> => {
    sending.current += 1;
    const settled = (taken: boolean) => {
      sending.current -= 1;
      const shown = refusalShown.current;
      if (!taken || sending.current > 0 || !shown) return;
      refusalShown.current = null;
      if (alive.current) setError((currentError) => (currentError === shown ? null : currentError));
    };
    return sent.then(
      (result) => {
        settled(true);
        return result;
      },
      (reason: unknown) => {
        settled(false);
        throw reason;
      },
    );
  }, []);
  // A refusal of input that never left says what happened in its own words; anything else is
  // said by the shared presenter, never as the exception's text.
  const failure = useCallback(
    (reason: unknown) => {
      if (reason instanceof DisplayEditingRefusal || reason instanceof DisplayEditingStopped) {
        if (current.current.wire.showsInputReceipts) return;
        refusalShown.current = reason instanceof DisplayEditingRefusal ? reason.message : null;
        refuse(reason.message);
      } else refuse(presentFailure(reason, "edit remotely"));
    },
    [refuse],
  );
  /**
   * CU5, CW9: an operation that never left (the input is off, or the wire refused it) is told back
   * to the reducer, which sends a composition it carried again as a fresh start in the same field.
   */
  const refused = useCallback((operation: EditingOperation) => {
    const step = reduceEditing(state.current, { type: "refused", operation });
    state.current = step.state;
    const set = step.instruction.set;
    if (set && alive.current && !state.current.composition && element.current) {
      element.current.value = set.value;
      element.current.setSelectionRange(set.selectionStart, set.selectionEnd);
    }
  }, []);
  const perform = useCallback(
    (operation: EditingOperation) => {
      if (
        !current.current.enabled &&
        !(operation.kind === "key" && operation.keystroke.action === "up")
      ) {
        refused(operation);
        return;
      }
      const arm =
        operation.kind === "copy" || operation.kind === "cut"
          ? clipboard.current!.arm(operation.kind, current.current.abilities.clipboard === "full")
          : null;
      setError(null);
      try {
        void tracked(current.current.wire.send(operation)).then(
          (result) => {
            if (!arm) {
              if (result?.outcome === "unknown")
                refuse("May have been pasted: check before pasting again.");
              else if (result && !["copied", "cut", "pasted", "empty"].includes(result.outcome))
                refuse(`The remote clipboard operation was ${result.outcome}.`);
              return;
            }
            if (
              result &&
              (result.outcome === "copied" || result.outcome === "cut") &&
              result.items.some((item) => item.bytes.byteLength > 0)
            )
              arm.resolve(result.items);
            else {
              arm.reject();
              if (result?.outcome === "unknown")
                refuse("May have been cut: check before cutting again.");
              else if (result && result.outcome !== "empty")
                refuse(`The remote clipboard operation was ${result.outcome}.`);
            }
          },
          (reason) => {
            arm?.reject();
            refused(operation);
            failure(reason);
          },
        );
      } catch (reason) {
        arm?.reject();
        refused(operation);
        failure(reason);
      }
    },
    [failure, refused, tracked],
  );
  const feed = useCallback(
    (event: EditingProxyEvent, native?: Event) => {
      const step = reduceEditing(state.current, event);
      state.current = step.state;
      if (step.refusal) setError(editingRefusalMessages[step.refusal]);
      const ownRevision = ++revision.current;
      if (step.instruction.preventDefault) native?.preventDefault();
      // A website's own Copy (#783) answers a click, Enter or Space whatever the target's
      // clipboard: wherever the page's writes reach this view, the write is armed under this
      // gesture so a browser that needs one takes it.
      if (
        current.current.wire.subscribeClipboard &&
        event.type === "keydown" &&
        step.operations.some(
          (operation) =>
            operation.kind === "key" &&
            operation.keystroke.action === "down" &&
            (operation.keystroke.key === "Enter" ||
              operation.keystroke.key === " " ||
              // A site's own key for Copy. A browser may ask about each write armed, the app never.
              desktopBridge()?.writeViewerClipboard !== undefined),
        )
      )
        clipboard.current!.armActivation();
      const sendBatch = current.current.wire.sendBatch;
      if (sendBatch && step.operations.some((op) => "follows" in op && op.follows)) {
        for (let i = 0; i < step.operations.length;) {
          const group: EditingOperation[] = [step.operations[i]!];
          i++;
          while (i < step.operations.length) {
            const next = step.operations[i]!;
            if (!("follows" in next && next.follows)) break;
            group.push(next);
            i++;
          }
          if (group.length === 1) {
            perform(group[0]!);
          } else if (!current.current.enabled) {
            for (const op of group) refused(op);
          } else {
            setError(null);
            try {
              void tracked(sendBatch(group)).then(
                (result) => {
                  if (result?.outcome === "unknown")
                    refuse("May have been pasted: check before pasting again.");
                  else if (result && !["copied", "cut", "pasted", "empty"].includes(result.outcome))
                    refuse(`The remote clipboard operation was ${result.outcome}.`);
                },
                (reason) => {
                  for (const op of group) refused(op);
                  failure(reason);
                },
              );
            } catch (reason) {
              for (const op of group) refused(op);
              failure(reason);
            }
          }
        }
      } else {
        for (const operation of step.operations) perform(operation);
      }
      setPreedit(
        step.state.composition?.detached ? "" : (step.state.composition?.nativeText ?? ""),
      );
      const set = step.instruction.set;
      if (set) {
        const apply = () => {
          if (
            !alive.current ||
            revision.current !== ownRevision ||
            state.current.composition ||
            !element.current
          )
            return;
          element.current.value = set.value;
          element.current.setSelectionRange(set.selectionStart, set.selectionEnd);
        };
        // Input/composition listeners must return before touching the native text store.
        if (
          [
            "input",
            "beforeinput",
            "compositionstart",
            "compositionupdate",
            "compositionend",
          ].includes(event.type)
        )
          queueMicrotask(apply);
        else apply();
      }
    },
    [perform],
  );
  const focus = useCallback((touch = false) => {
    if (!current.current.enabled || !element.current) return;
    touchFocus.current = touch;
    if (touch && !current.current.context?.field) return;
    element.current.focus({ preventScroll: true });
  }, []);
  useImperativeHandle(
    ref,
    () => ({
      cancel() {
        state.current = { ...state.current, composition: null, compositionTail: "discard" };
        feed({ type: "blur" });
        if (element.current) element.current.value = "";
      },
      focus,
      pointerDown: () => {
        const composing = state.current.composition !== null;
        feed({ type: "pointerdown" });
        if (composing) element.current?.blur();
      },
      activate: () => {
        if (current.current.enabled && current.current.wire.subscribeClipboard)
          clipboard.current!.armActivation();
      },
      perform: (operation) => {
        if (operation.kind === "copy" || operation.kind === "cut")
          feed({
            type: operation.kind,
            ...(operation.contextId ? { contextId: operation.contextId } : {}),
          });
        else {
          feed({ type: "pointerdown" });
          perform(operation);
        }
      },
      copyText: (text) => {
        const arm = clipboard.current!.arm("copy", false);
        arm.resolve([{ type: "text/plain", bytes: new TextEncoder().encode(text) }]);
      },
      pasteFromMenu: (menuContext?: string) => {
        const scope = menuContext ?? current.current.context?.contextId;
        focus();
        const nativePaste = desktopBridge()?.pasteViewerClipboard;
        if (nativePaste) {
          const id = ++nativePasteId.current;
          pendingNativePaste.current = { id, contextId: scope };
          void nativePaste()
            .then(() => {
              setTimeout(() => {
                if (pendingNativePaste.current?.id === id) pendingNativePaste.current = null;
              }, 250);
            })
            .catch((reason) => {
              if (pendingNativePaste.current?.id === id) pendingNativePaste.current = null;
              failure(reason);
            });
          return;
        }
        if (!navigator.clipboard?.read) {
          refuse(
            "This browser cannot read the clipboard from a menu. Use the paste keyboard shortcut.",
          );
          return;
        }
        // A custom web menu has no native Paste command; Clipboard.read is gesture-gated.
        void navigator.clipboard
          .read()
          .then(async (items) => {
            const payload: EditingClipboardPayloadItem[] = [];
            for (const item of items)
              for (const type of item.types) {
                const blob = await item.getType(type);
                payload.push({ type, bytes: new Uint8Array(await blob.arrayBuffer()) });
              }
            if (!alive.current || !current.current.enabled) return;
            if (!scope) {
              refuse("The remote field changed before paste completed.");
              return;
            }
            feed({ type: "paste", items: payload, contextId: scope });
          })
          .catch(failure);
      },
    }),
    [failure, feed, focus, perform, refuse],
  );
  useLayoutEffect(() => {
    const composing =
      state.current.composition !== null && state.current.context?.contextId !== context?.contextId;
    const focused = document.activeElement === element.current;
    state.current = { ...state.current, abilities };
    feed({ type: "context", context });
    if (composing) {
      element.current?.blur();
      if (enabled && focused) focus(touchFocus.current);
    }
    if (!enabled) {
      pendingNativePaste.current = null;
      feed({ type: "blur" });
      element.current?.blur();
    } else if (touchFocus.current && context?.field) focus(true);
  }, [abilities, context, enabled, feed, focus]);
  useEffect(() => {
    if (!enabled || !wire.subscribeClipboard) return;
    return wire.subscribeClipboard((items) => {
      void clipboard.current!.written(items).then(() => {
        if (alive.current)
          setError((currentError) =>
            currentError === "May have been cut: check before cutting again."
              ? "Cut finished and copied to your clipboard."
              : currentError,
          );
      }, failure);
    }, failure);
  }, [enabled, wire, failure]);
  const assign = useCallback(
    (value: RemoteProxyElement | null) => {
      if (!value && element.current === document.activeElement) restoreFocus.current = true;
      if (value && lastElement.current && value !== lastElement.current) {
        feed({ type: "blur" });
        state.current = reduceEditing(
          createEditingState(state.current.platform, current.current.abilities),
          { type: "context", context: current.current.context },
        ).state;
      }
      element.current = value;
      if (value) lastElement.current = value;
    },
    [feed],
  );
  const sensitive = context?.field?.sensitive ?? false;
  useLayoutEffect(() => {
    const field = element.current;
    if (!field) return;
    const listeners: readonly (readonly [string, EventListener])[] = [
      ...(["keydown", "keyup"] as const).map(
        (type) =>
          [
            type,
            ((event: KeyboardEvent) => {
              if (!current.current.enabled) return;
              if (
                event.key === "F6" &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.shiftKey &&
                current.current.onLeave
              ) {
                event.preventDefault();
                event.stopPropagation();
                if (type === "keydown") current.current.onLeave();
                return;
              }
              const composing =
                event.isComposing || event.keyCode === 229 || event.key === "Process";
              // A press the chooser kept stays its own until release, repeats
              // included, even after the chooser has closed.
              if (
                type === "keydown"
                  ? (!composing && current.current.onKey?.(event)) ||
                    keptKeys.current.has(event.code)
                  : keptKeys.current.delete(event.code)
              ) {
                if (type === "keydown") keptKeys.current.add(event.code);
                event.preventDefault();
                event.stopPropagation();
                return;
              }
              event.stopPropagation();
              const keyEvent: Extract<EditingProxyEvent, { type: "keydown" | "keyup" }> = {
                type,
                key: event.key,
                code: event.code,
                alt: event.altKey,
                control: event.ctrlKey,
                meta: event.metaKey,
                shift: event.shiftKey,
                altGraph: event.getModifierState("AltGraph"),
                location:
                  event.location === 1 || event.location === 2 || event.location === 3
                    ? event.location
                    : 0,
                repeat: event.repeat,
                composing,
              };
              if (type === "keydown") {
                const binding = resolveEditingBinding(keyEvent, state.current.platform);
                if (binding?.kind === "copy" || binding?.kind === "cut") {
                  if (event.repeat) {
                    event.preventDefault();
                    return;
                  }
                  feed({ type: binding.kind }, event);
                  return;
                }
                const nativePaste = desktopBridge()?.pasteViewerClipboard;
                if (binding?.kind === "paste" && nativePaste) {
                  event.preventDefault();
                  const id = ++nativePasteId.current;
                  pendingNativePaste.current = {
                    id,
                    contextId: current.current.context?.contextId,
                  };
                  void nativePaste()
                    .then(() => {
                      setTimeout(() => {
                        if (pendingNativePaste.current?.id === id)
                          pendingNativePaste.current = null;
                      }, 250);
                    })
                    .catch((reason) => {
                      if (pendingNativePaste.current?.id === id) pendingNativePaste.current = null;
                      failure(reason);
                    });
                  return;
                }
              }
              feed(keyEvent, event);
            }) as EventListener,
          ] as const,
      ),
      [
        "beforeinput",
        (event) => {
          const input = event as InputEvent;
          feed({ type: "beforeinput", inputType: input.inputType, data: input.data }, event);
        },
      ],
      [
        "input",
        (event) => {
          const input = event as InputEvent;
          feed(
            {
              type: "input",
              inputType: input.inputType,
              composing: input.isComposing,
              proxy: snapshot(field),
            },
            event,
          );
        },
      ],
      [
        "compositionstart",
        (event) => feed({ type: "compositionstart", proxy: snapshot(field) }, event),
      ],
      [
        "compositionupdate",
        (event) =>
          feed(
            {
              type: "compositionupdate",
              data: (event as CompositionEvent).data,
              proxy: snapshot(field),
            },
            event,
          ),
      ],
      [
        "compositionend",
        (event) =>
          feed(
            {
              type: "compositionend",
              data: (event as CompositionEvent).data,
              proxy: snapshot(field),
            },
            event,
          ),
      ],
      ["select", (event) => feed({ type: "selection", proxy: snapshot(field) }, event)],
      [
        "copy",
        (event) => {
          if (current.current.enabled) feed({ type: "copy" }, event);
        },
      ],
      [
        "cut",
        (event) => {
          if (current.current.enabled) feed({ type: "cut" }, event);
        },
      ],
      [
        "paste",
        (event) => {
          if (!current.current.enabled) return;
          const paste = event as ClipboardEvent;
          if (!paste.isTrusted) {
            refuse("Paste requires a trusted local clipboard event.");
            return;
          }
          paste.preventDefault();
          const data = paste.clipboardData;
          if (!data) return;
          const pending = pendingNativePaste.current;
          pendingNativePaste.current = null;
          const scope = pending ? pending.contextId : current.current.context?.contextId;
          const items: EditingClipboardPayloadItem[] = [];
          for (const type of ["text/plain", "text/html"])
            if (data.types.includes(type))
              items.push({ type, bytes: new TextEncoder().encode(data.getData(type)) });
          const files = [...data.files];
          if (!files.length) {
            if (pending && !scope) {
              refuse("The remote field changed before paste completed.");
              return;
            }
            feed({ type: "paste", items, ...(scope ? { contextId: scope } : {}) }, event);
            return;
          }
          void Promise.all(
            files.map(async (file) => ({
              type: file.type || "application/octet-stream",
              name: file.name,
              bytes: new Uint8Array(await file.arrayBuffer()),
            })),
          )
            .then((files) => {
              if (!alive.current || !current.current.enabled) return;
              if (!scope) {
                refuse("The remote field changed before paste completed.");
                return;
              }
              feed({ type: "paste", items: [...items, ...files], contextId: scope });
            })
            .catch(failure);
        },
      ],
      [
        "focus",
        () => {
          const bridge = desktopBridge();
          if (bridge?.setViewerKeyboardActive)
            void bridge.setViewerKeyboardActive(true).catch(failure);
        },
      ],
      [
        "blur",
        (event) => {
          // Blur can swallow a kept key's release; forget it so its next press is the page's.
          keptKeys.current.clear();
          if (current.current.cancelCompositionOnBlur)
            state.current = { ...state.current, composition: null, compositionTail: "discard" };
          feed({ type: "blur" }, event);
          const bridge = desktopBridge();
          if (bridge?.setViewerKeyboardActive)
            void bridge.setViewerKeyboardActive(false).catch(failure);
        },
      ],
    ];
    for (const [type, listener] of listeners) field.addEventListener(type, listener);
    if (restoreFocus.current) {
      restoreFocus.current = false;
      focus(touchFocus.current);
    }
    return () => {
      for (const [type, listener] of listeners) field.removeEventListener(type, listener);
    };
  }, [feed, failure, sensitive, focus]);
  useEffect(() => {
    alive.current = true;
    return () => {
      pendingNativePaste.current = null;
      feed({ type: "blur" });
      alive.current = false;
      clipboard.current!.dispose();
      const bridge = desktopBridge();
      if (bridge?.setViewerKeyboardActive)
        void bridge.setViewerKeyboardActive(false).catch(failure);
    };
  }, [feed, failure]);
  return (
    <>
      <ProxyField
        sensitive={sensitive}
        aria-label={label}
        {...editingProxyAttributes(abilities, context)}
        {...(listbox
          ? {
              "aria-activedescendant": listbox.active,
              "aria-autocomplete": "list" as const,
              "aria-controls": listbox.id,
            }
          : {})}
        className="remote-keyboard-input"
        disabled={!enabled}
        ref={assign}
        style={{
          left: caret?.left ?? 0,
          top: caret?.top ?? 0,
          height: Math.max(1, caret?.height ?? 1),
        }}
        tabIndex={enabled ? 0 : -1}
      />
      {!abilities.composition && preedit ? (
        <span
          className="remote-preedit"
          data-remote-preedit=""
          style={{ left: caret?.left ?? 0, top: (caret?.top ?? 0) + (caret?.height ?? 0) }}
        >
          {sensitive ? "•".repeat([...preedit].length) : preedit}
        </span>
      ) : null}
      {error ? (
        <span className="remote-editing-error" role="status">
          {error}
        </span>
      ) : null}
      {copyOffer ? (
        <button
          className="remote-copy-chip"
          data-remote-copy-chip=""
          type="button"
          // The chip is this view's own control, never input to the page under it.
          onPointerDown={(event) => event.stopPropagation()}
          onPointerMove={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            const items = copyOffer;
            // Written from this tap: the gesture the browser asked for.
            void clipboard.current!.write(items).then(
              () => {
                if (alive.current) setCopyOffer((offered) => (offered === items ? null : offered));
              },
              (reason: unknown) =>
                refuse(
                  reason instanceof DOMException && reason.name === "NotAllowedError"
                    ? "Allow clipboard access for this page in your browser, then copy again."
                    : presentFailure(reason, "copy"),
                ),
            );
          }}
        >
          Copy
        </button>
      ) : null}
    </>
  );
}
