import {
  BrowserSurfaceIdSchema,
  type BrowserServerMessage,
  type PersonFillStatus,
  type PersonSaveStatus,
} from "@opensteer/protocol";
import { browserBasicInputAllows } from "@opensteer/protocol/browser";
import {
  EditingClipboardItemsSchema,
  EditingKeystrokeSchema,
  EditingCompositionSchema,
  EditingTextEditSchema,
  EditingCommandSchema,
  EditingClipboardPartSchema,
  editingClipboardMaxBytes,
  editingClipboardPartMaxBytes,
  type EditingClipboardItem,
  type EditingClipboardOutcome,
  type EditingContext,
} from "@opensteer/protocol/editing";
import { decodeBase64Url, encodeBase64Url } from "@opensteer/shared/base64url";
import type {
  EditingClipboardPayloadItem,
  EditingOperation,
  EditingTargetAbilities,
} from "../editing/types.js";
import type { BrowserCommand } from "./client.js";
import { browserInputMode, type BrowserInputMode } from "./browser-input.js";

export interface ViewerClipboardResult {
  readonly outcome: EditingClipboardOutcome | "unknown";
  readonly items: readonly EditingClipboardPayloadItem[];
}
export type BrowserContextMenu = Extract<BrowserServerMessage, { type: "browser.contextmenu" }>;
export type BrowserAutofillOffer = Extract<
  BrowserServerMessage,
  { type: "browser.autofill.offer" }
>;
/**
 * The saved logins this viewer was offered for the field it just activated.
 * The page withdraws the offer when the field loses its place.
 */
export interface BrowserAutofillState {
  readonly offer: BrowserAutofillOffer;
  /** Shown as a list; a new activation opens it, Esc closes it. */
  readonly open: boolean;
  readonly highlighted: number;
  /** The account being filled, until its result arrives. */
  readonly pending: string | null;
  readonly result: PersonFillStatus | null;
}
export type BrowserPasswordSaveOffer = Extract<
  BrowserServerMessage,
  { type: "browser.passwordSave.offer" }
>;
/**
 * The page asking this viewer whether to keep the login it just typed. It
 * stays until the person answers or the page ends it; a result that says
 * something stays until the viewer shows and clears it.
 */
export interface BrowserPasswordSaveState {
  readonly offer: BrowserPasswordSaveOffer;
  /** The person answered and the page has not said how it went. */
  readonly pending: boolean;
  readonly result: Extract<PersonSaveStatus, "saved" | "exists" | "unavailable"> | null;
}
export interface BrowserEditingState {
  readonly input: BrowserInputMode;
  readonly negotiated: boolean;
  readonly abilities: EditingTargetAbilities;
  readonly context: EditingContext | null;
  readonly geometryRevision?: number;
  readonly menu: BrowserContextMenu | null;
  /** CZ3: the context the menu was opened in: what its commands were made for. */
  readonly menuContext?: string;
  readonly autofill: BrowserAutofillState | null;
  readonly passwordSave: BrowserPasswordSaveState | null;
}
export interface BrowserEditingTarget {
  get(): BrowserEditingState;
  subscribe(listener: () => void): () => void;
  send(operation: EditingOperation): Promise<ViewerClipboardResult | undefined>;
  /**
   * CZ6: the same send, with the transport's own answer now: whether it took what was sent at
   * once (an edit, a composition, a command or a key goes out before anything is awaited), so a
   * caller that must answer at once (the phone's native field) answers with it.
   */
  submit(operation: EditingOperation): {
    readonly accepted: boolean;
    readonly done: Promise<ViewerClipboardResult | undefined>;
  };
  /** A shown controller is the only recipient of page writes on this client. */
  activate(
    onWritten: (items: readonly EditingClipboardPayloadItem[]) => void,
    onError?: (message: string) => void,
  ): () => void;
  dismissMenu(): void;
  /** Hides the list; the offer stays until the page withdraws it. */
  dismissAutofill(): void;
  /** Moves the highlight, wrapping, and shows the list. */
  moveAutofill(delta: 1 | -1): void;
  /** Asks the page to fill this offered account; the caller has done any device check. */
  fillAutofill(loginId: string): void;
  /** Answers the save offer: Save, or Not now. */
  answerPasswordSave(save: boolean): void;
  /** Forgets a save result the viewer has shown, or a setup offer it handled itself. */
  clearPasswordSave(): void;
}
const full: EditingTargetAbilities = {
  composition: true,
  rangeEdits: true,
  commands: true,
  clipboard: "full",
};
const textClipboard: EditingTargetAbilities = { ...full, clipboard: "text" };
const basic: EditingTargetAbilities = { ...textClipboard, basicInput: true, rangeEdits: false };
const baseline: EditingTargetAbilities = {
  composition: false,
  rangeEdits: false,
  commands: true,
  clipboard: "text",
};
/** The browser targets' abilities, as negotiation picks them (for tests that draw real targets). */
export const browserEditingAbilities = { full, textClipboard, basic, baseline } as const;
export const emptyBrowserEditingState: BrowserEditingState = {
  input: "none",
  negotiated: false,
  abilities: baseline,
  context: null,
  menu: null,
  autofill: null,
  passwordSave: null,
};
/**
 * How long a page's menu or copy still belongs to the click or key before it. The page has five
 * seconds of its own (a Copy button that fetches first); the rest is the way there and back.
 */
const personActMs = 10_000;
/** A menu needs no time of the page's own. */
const menuActMs = 3_000;
interface Target {
  /** When the person last pressed a key or a button on this page. */
  pressedAt?: number | undefined;
  /** When they asked for its menu; one menu answers it. */
  menuAskedAt?: number | undefined;
  readonly sessionId: string;
  readonly surfaceId: string;
  state: BrowserEditingState;
  readonly listeners: Set<() => void>;
  active: {
    onWritten: (items: readonly EditingClipboardPayloadItem[]) => void;
    onError?: ((message: string) => void) | undefined;
  } | null;
  /** The transport refused a command of the send now under way. */
  refused?: boolean;
}
interface Pending {
  readonly target: Target;
  readonly resolve: (result: ViewerClipboardResult) => void;
  readonly reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  readonly kind: "copy" | "cut" | "paste" | "written";
  /** True once the command left this client onto the carrier (paste/cut outcome becomes unknown if carrier ends). */
  dispatched: boolean;
  /** A3: true after a sent cut resolved `unknown` while staying open to write a late result to the clipboard. */
  late?: boolean;
  items: readonly EditingClipboardItem[] | null;
  outcome: EditingClipboardOutcome;
  chunks: Uint8Array[];
  received: number;
}

/** The socket owns negotiation and bytes; only a retained viewer owns clipboard effects. */
export class BrowserEditingStore {
  readonly diagnostics = {
    operations: {} as Record<string, number>,
    clipboard: {} as Record<string, number>,
    refusals: {} as Record<string, number>,
    contexts: 0,
  };
  readonly #targets = new Map<string, Target>();
  readonly #versions = new Map<string, BrowserEditingState>();
  readonly #pending = new Map<string, Pending>();
  #buffered = 0;
  readonly sendCommand: (sessionId: string, surfaceId: string, command: BrowserCommand) => void;
  readonly legacyPlatform: (sessionId: string) => "mac" | "pc" | null;
  constructor(
    sendCommand: (sessionId: string, surfaceId: string, command: BrowserCommand) => void,
    legacyPlatform: (sessionId: string) => "mac" | "pc" | null = () => null,
  ) {
    this.sendCommand = (sessionId, surfaceId, command) => {
      this.sent(sessionId, command);
      sendCommand(sessionId, surfaceId, command);
    };
    this.legacyPlatform = legacyPlatform;
  }
  /** Told what this viewer sends to a page, before it leaves: its menu and its copies answer that. */
  sent(sessionId: string, command: BrowserCommand): void {
    switch (command.type) {
      case "input.pointer":
        if (command.action === "move" || command.action === "leave") return;
        break;
      case "input.cancel":
        if (command.surfaceId) this.#target(sessionId, command.surfaceId).menuAskedAt = undefined;
        return;
      case "input.key":
      case "input.command":
      case "clipboard.copy":
      case "clipboard.cut":
      case "clipboard.paste-data":
        break;
      default:
        return;
    }
    const target = this.#target(sessionId, command.surfaceId);
    target.pressedAt = Date.now();
    if (asksForMenu(command)) target.menuAskedAt = target.pressedAt;
    // A release belongs to the press before it: Windows and Linux open the menu then.
    else if (!("action" in command) || command.action !== "up") target.menuAskedAt = undefined;
  }
  #target(sessionId: string, surfaceId: string): Target {
    const key = JSON.stringify([sessionId, surfaceId]);
    let target = this.#targets.get(key);
    if (!target) {
      target = {
        sessionId,
        surfaceId,
        state: this.#versions.get(sessionId) ?? emptyBrowserEditingState,
        listeners: new Set(),
        active: null,
      };
      this.#targets.set(key, target);
    }
    return target;
  }
  #set(target: Target, state: BrowserEditingState): void {
    target.state = state;
    for (const listener of target.listeners) listener();
  }
  target(sessionId: string, surfaceId: string): BrowserEditingTarget {
    const target = this.#target(sessionId, surfaceId);
    return {
      get: () => target.state,
      subscribe: (listener) => {
        target.listeners.add(listener);
        return () => target.listeners.delete(listener);
      },
      send: (operation) =>
        this.#send(target, operation).catch((reason) => {
          this.#count(this.diagnostics.refusals, "operation-refused");
          throw reason;
        }),
      submit: (operation) => {
        target.refused = false;
        const done = this.#send(target, operation).catch((reason) => {
          this.#count(this.diagnostics.refusals, "operation-refused");
          throw reason;
        });
        const accepted = !target.refused;
        target.refused = false;
        return { accepted, done };
      },
      activate: (onWritten, onError) => {
        const active = { onWritten, onError };
        target.active = active;
        return () => {
          if (target.active !== active) return;
          target.active = null;
          this.#cancel(target, "The browser viewer is no longer active.");
        };
      },
      dismissMenu: () => {
        if (target.state.menu) this.#set(target, { ...target.state, menu: null });
      },
      dismissAutofill: () => {
        const autofill = target.state.autofill;
        if (autofill?.open)
          this.#set(target, { ...target.state, autofill: { ...autofill, open: false } });
      },
      moveAutofill: (delta) => {
        const autofill = target.state.autofill;
        if (!autofill || autofill.pending) return;
        const count = autofill.offer.accounts.length;
        const highlighted = autofill.open
          ? (autofill.highlighted + delta + count) % count
          : autofill.highlighted;
        this.#set(target, { ...target.state, autofill: { ...autofill, open: true, highlighted } });
      },
      answerPasswordSave: (save) => {
        const current = target.state.passwordSave;
        if (!current || current.pending || current.result) return;
        this.#set(target, { ...target.state, passwordSave: { ...current, pending: true } });
        try {
          this.sendCommand(target.sessionId, target.surfaceId, {
            type: "passwordSave.answer",
            surfaceId: BrowserSurfaceIdSchema.parse(target.surfaceId),
            offerId: current.offer.offerId,
            save,
          });
        } catch {
          // Nothing reached the page; the offer itself still stands there until it lapses.
          if (target.state.passwordSave?.offer.offerId === current.offer.offerId)
            this.#set(target, {
              ...target.state,
              passwordSave: save ? { ...current, result: "unavailable" } : null,
            });
        }
      },
      clearPasswordSave: () => {
        if (target.state.passwordSave) this.#set(target, { ...target.state, passwordSave: null });
      },
      fillAutofill: (loginId) => {
        const autofill = target.state.autofill;
        const account = autofill?.offer.accounts.find(({ id }) => id === loginId);
        if (!autofill || !account || autofill.pending) return;
        this.#set(target, {
          ...target.state,
          autofill: { ...autofill, open: false, pending: loginId, result: null },
        });
        try {
          this.sendCommand(target.sessionId, target.surfaceId, {
            type: "autofill.fill",
            surfaceId: BrowserSurfaceIdSchema.parse(target.surfaceId),
            offerId: autofill.offer.offerId,
            loginId,
            revision: account.revision,
          });
        } catch {
          // Nothing reached the page, so no result will come: let the person try again.
          const current = target.state.autofill;
          if (current?.offer.offerId === autofill.offer.offerId && current.pending === loginId)
            this.#set(target, {
              ...target.state,
              autofill: { ...current, pending: null, result: "unavailable" },
            });
        }
      },
    };
  }
  negotiate(
    sessionId: string,
    version: 1 | 2 | undefined,
    surfaceId?: string,
    clipboard?: boolean,
    basicInput?: 1,
  ): void {
    const abilities =
      version === 1 || (version === 2 && clipboard === true)
        ? full
        : version === 2
          ? textClipboard
          : basicInput === 1
            ? basic
            : baseline;
    const state: BrowserEditingState = {
      ...emptyBrowserEditingState,
      input: browserInputMode(version, basicInput),
      negotiated: version !== undefined || basicInput === 1,
      abilities,
    };
    if (!surfaceId) {
      if (state.negotiated) this.#versions.set(sessionId, state);
      else this.#versions.delete(sessionId);
    }
    for (const target of this.#targets.values()) {
      if (target.sessionId !== sessionId || (surfaceId && target.surfaceId !== surfaceId)) continue;
      this.#set(target, state);
    }
    if (surfaceId) {
      const target = this.#target(sessionId, surfaceId);
      this.#set(target, state);
    }
  }
  #count(record: Record<string, number>, kind: string): void {
    record[kind] = (record[kind] ?? 0) + 1;
  }
  async #send(
    target: Target,
    operation: EditingOperation,
  ): Promise<ViewerClipboardResult | undefined> {
    const surfaceId = BrowserSurfaceIdSchema.parse(target.surfaceId);
    const basicInput = target.state.input === "basic";
    const send = (command: BrowserCommand) => {
      if (!basicInput || browserBasicInputAllows(command))
        try {
          this.sendCommand(target.sessionId, target.surfaceId, command);
        } catch (error) {
          target.refused = true;
          throw error;
        }
    };
    this.#count(this.diagnostics.operations, operation.kind);
    if (
      !target.state.negotiated ||
      (!basicInput &&
        target.state.abilities.clipboard !== "full" &&
        (operation.kind === "copy" || operation.kind === "cut" || operation.kind === "paste"))
    )
      return this.#legacy(target, operation, send);
    switch (operation.kind) {
      case "key":
        if (basicInput && operation.keystroke.text !== undefined) {
          if (
            operation.keystroke.action !== "down" ||
            operation.keystroke.repeat ||
            operation.keystroke.modifiers.some((modifier) => modifier !== "shift")
          )
            return;
          send({ type: "input.key", surfaceId, ...operation.keystroke, modifiers: [] });
          return;
        }
        send({
          type: "input.key",
          surfaceId,
          ...EditingKeystrokeSchema.parse(operation.keystroke),
        });
        return;
      case "command": {
        // CZ3: a command carries the context it was computed for; nothing is filled in here (the
        // field's context now may already be another field's). Without one it is not sent.
        const contextId = operation.contextId;
        if (!contextId) return;
        send({
          type: "input.command",
          surfaceId,
          command: EditingCommandSchema.parse(operation.command),
          contextId,
          ...(operation.follows ? { follows: true } : {}),
        });
        return;
      }
      case "compose":
        send({
          type: "input.compose",
          surfaceId,
          composition: EditingCompositionSchema.parse(operation.composition),
        });
        return;
      case "edit":
        send({
          type: "input.text",
          surfaceId,
          edit: EditingTextEditSchema.parse(operation.edit),
          ...(operation.follows ? { follows: true } : {}),
        });
        return;
      case "copy":
      case "cut":
      case "paste": {
        const items =
          operation.kind === "paste"
            ? EditingClipboardItemsSchema.parse(
                operation.items.map((item) => ({
                  type: item.type,
                  ...(item.name ? { name: item.name } : {}),
                  size: item.bytes.byteLength,
                })),
              )
            : null;
        const operationId = crypto.randomUUID();
        // CZ5, PH5: clipboard ops name the field they were made for; without one there is none.
        if (!operation.contextId)
          throw new Error(
            operation.kind === "paste"
              ? "There is no field to paste into."
              : `There is no field to ${operation.kind} from.`,
          );
        const command: BrowserCommand =
          operation.kind === "paste"
            ? {
                type: "clipboard.paste-data",
                surfaceId,
                operationId,
                items: [...items!],
                contextId: operation.contextId,
                ...(operation.follows ? { follows: true } : {}),
              }
            : {
                type: operation.kind === "copy" ? "clipboard.copy" : "clipboard.cut",
                surfaceId,
                operationId,
                contextId: operation.contextId,
              };
        if (basicInput && !browserBasicInputAllows(command)) return;
        const result = this.#await(operationId, target, operation.kind);
        try {
          send(command);
          const pending = this.#pending.get(operationId);
          if (pending) pending.dispatched = true;
          if (operation.kind === "paste") {
            const data = new Uint8Array(
              operation.items.reduce((total, item) => total + item.bytes.byteLength, 0),
            );
            let offset = 0;
            for (const item of operation.items) {
              data.set(item.bytes, offset);
              offset += item.bytes.byteLength;
            }
            for (
              let index = 0;
              index < Math.max(1, Math.ceil(data.length / editingClipboardPartMaxBytes));
              index++
            ) {
              const bytes = data.subarray(
                index * editingClipboardPartMaxBytes,
                (index + 1) * editingClipboardPartMaxBytes,
              );
              const unpadded = encodeBase64Url(bytes).replaceAll("-", "+").replaceAll("_", "/");
              const encoded = unpadded + "=".repeat((4 - (unpadded.length % 4)) % 4);
              send({ type: "clipboard.part", part: { operationId, index, data: encoded } });
            }
          }
        } catch (error) {
          this.#carrierEnded(
            operationId,
            error instanceof Error ? error : "Clipboard transport failed.",
          );
        }
        return result;
      }
    }
  }
  #await(
    id: string,
    target: Target,
    kind: Pending["kind"],
    options: { readonly timeoutMs?: number; readonly onTimeout?: "carrier-ended" | "empty" } = {},
  ): Promise<ViewerClipboardResult> {
    if (this.#pending.size >= 16) {
      const oldestLate = [...this.#pending.entries()].find(([, pending]) => pending.late)?.[0];
      if (oldestLate) this.#take(oldestLate);
      else throw new Error("Too many pending clipboard operations.");
    }
    const timeoutMs = options.timeoutMs ?? 10_000;
    const onTimeout = options.onTimeout ?? "carrier-ended";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (onTimeout === "empty") this.#take(id)?.resolve({ outcome: "empty", items: [] });
        else this.#carrierEnded(id, "The remote clipboard operation timed out.", true);
      }, timeoutMs);
      this.#pending.set(id, {
        target,
        kind,
        dispatched: false,
        timer,
        resolve,
        reject,
        items: null,
        outcome: "empty",
        chunks: [],
        received: 0,
      });
    });
  }
  #take(id: string): Pending | undefined {
    const pending = this.#pending.get(id);
    if (pending) {
      clearTimeout(pending.timer);
      this.#buffered -= pending.received;
      this.#pending.delete(id);
    }
    return pending;
  }
  #fail(id: string, reason: Error): void {
    const pending = this.#take(id);
    if (!pending) return;
    this.#count(this.diagnostics.refusals, "clipboard-transport");
    pending.reject(reason);
  }
  #finish(id: string): void {
    const pending = this.#take(id);
    if (!pending) return;
    const bytes = new Uint8Array(pending.received);
    let offset = 0;
    for (const chunk of pending.chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    offset = 0;
    const items = (pending.items ?? []).map((item) => {
      const payload: EditingClipboardPayloadItem = {
        type: item.type,
        ...(item.name ? { name: item.name } : {}),
        bytes: bytes.slice(offset, offset + item.size),
      };
      offset += item.size;
      return payload;
    });
    this.#count(this.diagnostics.clipboard, pending.outcome);
    if (pending.late) {
      if (
        (pending.outcome === "cut" || pending.outcome === "copied") &&
        items.some((item) => item.bytes.byteLength > 0)
      )
        pending.target.active?.onWritten(items);
      return;
    }
    pending.resolve({ outcome: pending.outcome, items });
  }
  receive(sessionId: string, message: BrowserServerMessage, surfaceId?: string): void {
    if (message.type === "browser.error") {
      // P1 / A2: settle only the operation a per-message refusal names; an unnamed
      // `unsupported-operation` belongs to some other message, and a sent paste or cut that a
      // refusal does not name stays pending (or becomes `unknown` on `target-suspended`), never `empty`.
      if (
        message.error.reason !== "unsupported-operation" &&
        message.error.reason !== "target-suspended"
      )
        return;
      if (message.operationId) {
        const pending = this.#pending.get(message.operationId);
        if (
          !pending ||
          pending.kind === "written" ||
          pending.target.sessionId !== sessionId ||
          (surfaceId && pending.target.surfaceId !== surfaceId)
        )
          return;
        if (
          message.error.reason === "target-suspended" &&
          (pending.kind === "paste" || pending.kind === "cut") &&
          pending.dispatched
        ) {
          this.#carrierEnded(message.operationId, "The remote page was suspended.", true);
          return;
        }
        const outcome = pending.kind === "paste" || pending.kind === "cut" ? "refused" : "empty";
        this.#take(message.operationId)?.resolve({ outcome, items: [] });
        return;
      }
      if (message.error.reason === "unsupported-operation") return;
      for (const [id, pending] of this.#pending) {
        if (
          pending.kind === "written" ||
          pending.target.sessionId !== sessionId ||
          (surfaceId && pending.target.surfaceId !== surfaceId)
        )
          continue;
        if ((pending.kind === "paste" || pending.kind === "cut") && pending.dispatched) {
          this.#carrierEnded(id, "The remote page was suspended.", true);
          continue;
        }
        this.#take(id)?.resolve({ outcome: "empty", items: [] });
      }
      return;
    }
    if (
      message.type === "browser.autofill.offer" ||
      message.type === "browser.autofill.withdrawn" ||
      message.type === "browser.autofill.result"
    ) {
      const target = this.#target(sessionId, message.surfaceId);
      const current = target.state.autofill;
      if (message.type === "browser.autofill.offer") {
        // The same offer again only moves its field; a new one is a new activation.
        const autofill: BrowserAutofillState =
          current?.offer.offerId === message.offerId
            ? {
                ...current,
                offer: message,
                highlighted: Math.min(current.highlighted, message.accounts.length - 1),
              }
            : { offer: message, open: true, highlighted: 0, pending: null, result: null };
        this.#set(target, { ...target.state, autofill });
      } else if (current?.offer.offerId === message.offerId) {
        this.#set(target, {
          ...target.state,
          autofill:
            message.type === "browser.autofill.withdrawn"
              ? null
              : { ...current, pending: null, result: message.status },
        });
      }
      return;
    }
    if (
      message.type === "browser.passwordSave.offer" ||
      message.type === "browser.passwordSave.ended"
    ) {
      const target = this.#target(sessionId, message.surfaceId);
      const current = target.state.passwordSave;
      if (message.type === "browser.passwordSave.offer")
        this.#set(target, {
          ...target.state,
          passwordSave: { offer: message, pending: false, result: null },
        });
      else if (current?.offer.offerId === message.offerId) {
        const status = message.status;
        this.#set(target, {
          ...target.state,
          passwordSave:
            status === "saved" || status === "exists" || status === "unavailable"
              ? { ...current, pending: false, result: status }
              : null,
        });
      }
      return;
    }
    if (message.type === "browser.editing" || message.type === "browser.contextmenu") {
      const target = this.#target(sessionId, message.surfaceId);
      if (!target.state.negotiated) return;
      if (message.type === "browser.editing") {
        this.diagnostics.contexts++;
        this.#set(target, {
          ...target.state,
          context: message.context,
          ...(message.geometryRevision === undefined
            ? {}
            : { geometryRevision: message.geometryRevision }),
        });
      } else if (target.active) {
        const asked = answers(target.menuAskedAt, menuActMs);
        target.menuAskedAt = undefined;
        if (!asked) {
          this.#count(this.diagnostics.refusals, "unasked-menu");
          return;
        }
        const { menuContext: _previous, ...rest } = target.state;
        const contextId = target.state.context?.contextId;
        this.#set(target, {
          ...rest,
          menu: message,
          ...(contextId === undefined ? {} : { menuContext: contextId }),
        });
      }
      return;
    }
    if (message.type === "clipboard.data") {
      const entry = [...this.#pending].find(
        ([, pending]) =>
          pending.target.sessionId === sessionId &&
          pending.target.state.abilities.clipboard !== "full" &&
          (message.surfaceId === undefined || pending.target.surfaceId === message.surfaceId) &&
          (pending.kind === "copy" || pending.kind === "cut"),
      );
      if (!entry) return;
      const [id, pending] = entry;
      const bytes = new TextEncoder().encode(message.text);
      pending.items = [{ type: "text/plain", size: bytes.length }];
      pending.outcome = pending.kind === "cut" ? "cut" : "copied";
      pending.chunks = [bytes];
      pending.received = bytes.length;
      this.#buffered += bytes.length;
      this.#finish(id);
      return;
    }
    if (message.type === "clipboard.result" || message.type === "clipboard.written") {
      let pending = this.#pending.get(message.operationId);
      if (message.type === "clipboard.written") {
        const target = this.#target(sessionId, message.surfaceId);
        if (
          !target.state.negotiated ||
          target.state.input !== "editing" ||
          !target.active ||
          pending
        )
          return;
        if (!answers(target.pressedAt, personActMs)) {
          this.#count(this.diagnostics.refusals, "unasked-page-write");
          return;
        }
        const active = target.active;
        if (this.#pending.size >= 16) {
          this.#count(this.diagnostics.refusals, "clipboard-capacity");
          active.onError?.("Too many pending remote clipboard writes.");
          return;
        }
        const result = this.#await(message.operationId, target, "written");
        void result.then(
          (value) => {
            if (target.active === active) active.onWritten(value.items);
          },
          (reason) => {
            this.#count(this.diagnostics.refusals, "page-write-assembly");
            if (target.active === active)
              active.onError?.(
                reason instanceof Error ? reason.message : "The remote clipboard data was invalid.",
              );
          },
        );
        pending = this.#pending.get(message.operationId);
      }
      if (
        !pending ||
        pending.target.sessionId !== sessionId ||
        pending.target.surfaceId !== message.surfaceId
      )
        return;
      if (pending.items) {
        if (pending.kind === "cut" && pending.dispatched) {
          if (pending.late) {
            this.#take(message.operationId);
            pending.target.active?.onError?.(
              "Cut finished late, but the clipboard data couldn’t be read.",
            );
          } else {
            this.#carrierEnded(message.operationId, "Duplicate clipboard result.", false);
          }
          return;
        }
        this.#fail(message.operationId, new Error("Duplicate clipboard result."));
        return;
      }
      pending.outcome = message.type === "clipboard.written" ? "copied" : message.outcome;
      pending.items = message.items ? EditingClipboardItemsSchema.parse(message.items) : [];
      if (!message.items || !["copied", "cut"].includes(pending.outcome))
        this.#finish(message.operationId);
      return;
    }
    if (message.type === "clipboard.part") {
      const pending = this.#pending.get(message.part.operationId);
      if (!pending || pending.target.sessionId !== sessionId) return;
      try {
        const part = EditingClipboardPartSchema.parse(message.part);
        if (!pending.items || part.index !== pending.chunks.length)
          throw new Error("Clipboard parts arrived out of order.");
        const bytes = decodeBase64Url(
          part.data.replace(/=+$/u, "").replaceAll("+", "-").replaceAll("/", "_"),
        );
        const expected = pending.items.reduce((total, item) => total + item.size, 0);
        const remaining = expected - pending.received;
        if (
          bytes.length !== Math.min(editingClipboardPartMaxBytes, remaining) ||
          this.#buffered + bytes.length > editingClipboardMaxBytes
        )
          throw new Error("Clipboard parts exceed their declared byte bounds.");
        pending.chunks.push(bytes);
        pending.received += bytes.length;
        this.#buffered += bytes.length;
        if (pending.received === expected) this.#finish(part.operationId);
      } catch (error) {
        if (pending.kind === "cut" && pending.dispatched) {
          if (pending.late) {
            this.#take(message.part.operationId);
            pending.target.active?.onError?.(
              "Cut finished late, but the clipboard data couldn’t be read.",
            );
          } else {
            this.#carrierEnded(message.part.operationId, "Invalid clipboard part.", false);
          }
          return;
        }
        this.#fail(
          message.part.operationId,
          error instanceof Error ? error : new Error("Invalid clipboard part."),
        );
      }
    }
  }
  #carrierEnded(id: string, reason: string | Error, keepLateCut = false): void {
    const pending = this.#pending.get(id);
    if (!pending) return;
    if (pending.late) {
      if (!keepLateCut) this.#take(id);
      return;
    }
    // P1 / Q1 / A3 (AGENTS.md rule 4): a paste or cut already sent onto the carrier may have
    // changed the far field; never report it as failed or invite a blind retry. For a sent cut
    // whose carrier is still open, keep the pending entry open so a late cut result still writes
    // the removed text to the active viewer's clipboard.
    if (pending.kind === "cut" && pending.dispatched) {
      this.#count(this.diagnostics.clipboard, "unknown");
      if (keepLateCut) {
        clearTimeout(pending.timer);
        pending.late = true;
        pending.timer = setTimeout(() => {
          this.#take(id);
        }, 60_000);
        pending.resolve({ outcome: "unknown", items: [] });
        return;
      }
      this.#take(id)?.resolve({ outcome: "unknown", items: [] });
      return;
    }
    if (pending.kind === "paste" && pending.dispatched) {
      this.#count(this.diagnostics.clipboard, "unknown");
      this.#take(id)?.resolve({ outcome: "unknown", items: [] });
      return;
    }
    this.#fail(id, reason instanceof Error ? reason : new Error(reason));
  }
  #cancel(target: Target, message: string): void {
    for (const [id, pending] of this.#pending)
      if (pending.target === target) this.#carrierEnded(id, message);
  }
  disconnect(sessionId: string, surfaceId?: string): void {
    if (!surfaceId) this.#versions.delete(sessionId);
    for (const target of this.#targets.values()) {
      if (target.sessionId !== sessionId || (surfaceId && target.surfaceId !== surfaceId)) continue;
      this.#cancel(target, "The browser viewer disconnected.");
      target.pressedAt = target.menuAskedAt = undefined;
      this.#set(target, emptyBrowserEditingState);
    }
  }
  dispose(): void {
    for (const id of this.#pending.keys())
      this.#carrierEnded(id, "The browser viewer disconnected.");
    this.#targets.clear();
    this.#versions.clear();
  }
  async #legacy(
    target: Target,
    operation: EditingOperation,
    send: (command: BrowserCommand) => void,
  ): Promise<ViewerClipboardResult | undefined> {
    const surfaceId = BrowserSurfaceIdSchema.parse(target.surfaceId);
    const platform = this.legacyPlatform(target.sessionId);
    const chord = (
      key: string,
      code: string,
      modifiers: ("primary" | "control" | "alt" | "meta" | "shift")[] = [],
    ) => {
      send({ type: "input.key", surfaceId, action: "down", key, code, modifiers });
      send({ type: "input.key", surfaceId, action: "up", key, code, modifiers });
    };
    switch (operation.kind) {
      case "key": {
        const {
          location: _location,
          repeat: _repeat,
          ...key
        } = EditingKeystrokeSchema.parse(operation.keystroke);
        if (!platform && key.modifiers.includes("primary"))
          throw new Error("Update this browser to translate the viewer's primary modifier safely.");
        send({
          type: "input.key",
          surfaceId,
          ...key,
          modifiers: key.modifiers.map((value) =>
            value === "primary" ? (platform === "mac" ? "meta" : "control") : value,
          ),
        });
        return;
      }
      case "edit":
        if (operation.edit.before || operation.edit.after)
          throw new Error("This browser cannot verify range edits.");
        send({
          type: "clipboard.paste",
          surfaceId,
          text: operation.edit.text,
          contextId: operation.edit.contextId,
          ...(operation.follows ? { follows: true } : {}),
        });
        return;
      case "compose":
        throw new Error("This browser cannot show live composition.");
      case "paste": {
        if (operation.items.some((item) => item.type !== "text/plain"))
          throw new Error("This browser cannot paste rich clipboard data.");
        if (!operation.contextId) throw new Error("There is no field to paste into.");
        send({
          type: "clipboard.paste",
          surfaceId,
          text: operation.items.map((item) => new TextDecoder().decode(item.bytes)).join(""),
          contextId: operation.contextId,
          ...(operation.follows ? { follows: true } : {}),
        });
        return { outcome: "pasted", items: [] };
      }
      case "copy":
      case "cut": {
        if (!target.state.negotiated && !platform)
          throw new Error("Update this browser to translate clipboard shortcuts safely.");
        // Baseline/text-clipboard engines only send clipboard.data when non-empty;
        // a newer copy supersedes any earlier unanswered one cleanly.
        for (const [pendingId, pending] of this.#pending) {
          if (
            !pending.late &&
            pending.target.sessionId === target.sessionId &&
            (pending.kind === "copy" || pending.kind === "cut")
          )
            this.#take(pendingId)?.resolve({ outcome: "empty", items: [] });
        }
        const id = crypto.randomUUID();
        const result = this.#await(id, target, operation.kind, {
          timeoutMs: 1_500,
          onTimeout: "empty",
        });
        try {
          chord(
            operation.kind === "copy" ? "c" : "x",
            operation.kind === "copy" ? "KeyC" : "KeyX",
            [target.state.negotiated ? "primary" : platform === "mac" ? "meta" : "control"],
          );
          const pending = this.#pending.get(id);
          if (pending) pending.dispatched = true;
        } catch (error) {
          this.#carrierEnded(id, error instanceof Error ? error : "Clipboard transport failed.");
        }
        return result;
      }
      case "command": {
        const keys: Partial<
          Record<
            typeof operation.command,
            readonly [string, string, ...("control" | "alt" | "meta" | "shift")[]]
          >
        > = {
          selectAll: ["a", "KeyA", "control"],
          undo: ["z", "KeyZ", "control"],
          redo: ["y", "KeyY", "control"],
          moveBackward: ["ArrowLeft", "ArrowLeft"],
          moveForward: ["ArrowRight", "ArrowRight"],
          moveUp: ["ArrowUp", "ArrowUp"],
          moveDown: ["ArrowDown", "ArrowDown"],
          deleteBackward: ["Backspace", "Backspace"],
          deleteForward: ["Delete", "Delete"],
          moveWordLeft: ["ArrowLeft", "ArrowLeft", "control"],
          moveWordRight: ["ArrowRight", "ArrowRight", "control"],
          moveWordLeftAndModifySelection: ["ArrowLeft", "ArrowLeft", "control", "shift"],
          moveWordRightAndModifySelection: ["ArrowRight", "ArrowRight", "control", "shift"],
          moveToBeginningOfLine: ["Home", "Home"],
          moveToEndOfLine: ["End", "End"],
          moveToBeginningOfLineAndModifySelection: ["Home", "Home", "shift"],
          moveToEndOfLineAndModifySelection: ["End", "End", "shift"],
          moveToBeginningOfDocument: ["Home", "Home", "control"],
          moveToEndOfDocument: ["End", "End", "control"],
          moveToBeginningOfDocumentAndModifySelection: ["Home", "Home", "control", "shift"],
          moveToEndOfDocumentAndModifySelection: ["End", "End", "control", "shift"],
          deleteWordBackward: ["Backspace", "Backspace", "control"],
          deleteWordForward: ["Delete", "Delete", "control"],
        };
        const mac: typeof keys = {
          selectAll: ["a", "KeyA", "meta"],
          undo: ["z", "KeyZ", "meta"],
          redo: ["z", "KeyZ", "meta", "shift"],
          moveBackward: ["ArrowLeft", "ArrowLeft"],
          moveForward: ["ArrowRight", "ArrowRight"],
          moveUp: ["ArrowUp", "ArrowUp"],
          moveDown: ["ArrowDown", "ArrowDown"],
          deleteBackward: ["Backspace", "Backspace"],
          deleteForward: ["Delete", "Delete"],
          moveWordLeft: ["ArrowLeft", "ArrowLeft", "alt"],
          moveWordRight: ["ArrowRight", "ArrowRight", "alt"],
          moveWordLeftAndModifySelection: ["ArrowLeft", "ArrowLeft", "alt", "shift"],
          moveWordRightAndModifySelection: ["ArrowRight", "ArrowRight", "alt", "shift"],
          moveToLeftEndOfLine: ["ArrowLeft", "ArrowLeft", "meta"],
          moveToRightEndOfLine: ["ArrowRight", "ArrowRight", "meta"],
          moveToLeftEndOfLineAndModifySelection: ["ArrowLeft", "ArrowLeft", "meta", "shift"],
          moveToRightEndOfLineAndModifySelection: ["ArrowRight", "ArrowRight", "meta", "shift"],
          moveToBeginningOfLine: ["a", "KeyA", "control"],
          moveToEndOfLine: ["e", "KeyE", "control"],
          moveToBeginningOfLineAndModifySelection: ["a", "KeyA", "control", "shift"],
          moveToEndOfLineAndModifySelection: ["e", "KeyE", "control", "shift"],
          moveToBeginningOfParagraph: ["ArrowUp", "ArrowUp", "alt"],
          moveToEndOfParagraph: ["ArrowDown", "ArrowDown", "alt"],
          moveToBeginningOfParagraphAndModifySelection: ["ArrowUp", "ArrowUp", "alt", "shift"],
          moveToEndOfParagraphAndModifySelection: ["ArrowDown", "ArrowDown", "alt", "shift"],
          moveToBeginningOfDocument: ["ArrowUp", "ArrowUp", "meta"],
          moveToEndOfDocument: ["ArrowDown", "ArrowDown", "meta"],
          moveToBeginningOfDocumentAndModifySelection: ["ArrowUp", "ArrowUp", "meta", "shift"],
          moveToEndOfDocumentAndModifySelection: ["ArrowDown", "ArrowDown", "meta", "shift"],
          deleteWordBackward: ["Backspace", "Backspace", "alt"],
          deleteWordForward: ["Delete", "Delete", "alt"],
          deleteToBeginningOfLine: ["Backspace", "Backspace", "meta"],
          deleteToEndOfParagraph: ["k", "KeyK", "control"],
          transpose: ["t", "KeyT", "control"],
          yank: ["y", "KeyY", "control"],
        };
        const portable = new Set([
          "moveBackward",
          "moveForward",
          "moveUp",
          "moveDown",
          "deleteBackward",
          "deleteForward",
        ]);
        const binding =
          platform === "mac"
            ? mac[operation.command]
            : platform === "pc" || portable.has(operation.command)
              ? keys[operation.command]
              : undefined;
        if (!binding) throw new Error("This command is not exactly representable by this browser.");
        const [key, code, ...modifiers] = binding;
        chord(key, code, modifiers);
        return;
      }
    }
  }
}

function answers(at: number | undefined, withinMs: number): boolean {
  return at !== undefined && Date.now() - at <= withinMs;
}

/** What opens a page's menu on some platform: a right button, Control and the left one, or its keys. */
function asksForMenu(command: BrowserCommand): boolean {
  if (command.type === "input.pointer")
    return (
      command.action === "down" &&
      (command.button === "right" ||
        (command.button === "left" && command.modifiers?.includes("control") === true))
    );
  return (
    command.type === "input.key" &&
    command.action === "down" &&
    (command.key === "ContextMenu" ||
      (command.key === "F10" && command.modifiers.includes("shift")))
  );
}
