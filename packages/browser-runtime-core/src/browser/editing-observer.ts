import {
  personSaveVerdictMaxMs,
  PersonFillRoleSchema,
  type PersonFillAnchor,
  type PersonFillRole,
  type PersonFillSlot,
} from "@opensteer/protocol";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  caretMoveEditingCommands,
  committedRemainder,
  caretRelativeEditingCommands,
  EditingContexts,
  EditingContextSchema,
  type EditingCommand,
  type EditingContext,
  type EditingComposition,
  type EditingTextEdit,
} from "@opensteer/protocol/editing";
import { ExecutionContextInventory } from "@opensteer/browser-core";
import { InputDocumentLeft } from "@opensteer/browser-core/input-lane";
import { FrameCdpSessions } from "./frame-cdp.js";
import { pageCdp, type CdpSession, type NativeEditingTransport } from "./backend.js";
import { installEditingObserver } from "./editing-dom.js";

/** The frame vanished before it could be located, and its input still went unanswered. */
export class InputGraceExpired extends InputDocumentLeft {}

interface InputPoint {
  readonly x: number;
  readonly y: number;
}

interface KeyTarget {
  readonly observer: PageEditingObserver;
  readonly frame: string;
}

const contextReport = z.object({
  focused: z.boolean().optional(),
  fieldId: z.string().nullable(),
  selectionRevision: z.number().int().nonnegative().optional().default(0),
  field: EditingContextSchema.shape.field,
  caret: z
    .object({ x: z.number().finite(), y: z.number().finite(), height: z.number().finite() })
    .nullable(),
});
const bindingReport = z.object({
  name: z.string(),
  payload: z.string().max(8192),
  executionContextId: z.number(),
});
const prepared = z.object({
  ok: z.boolean(),
  /** Whether the page's own composition events say the field is composing. */
  composing: z.boolean().optional(),
  reason: z.string().optional(),
  replacementStart: z.number().optional(),
  replacementEnd: z.number().optional(),
});
const copyStartReport = z.object({
  sensitive: z.boolean(),
  text: z.string(),
  hasFocus: z.boolean(),
  isLeafFocus: z.boolean(),
});
const copyEndReport = z
  .object({
    sensitive: z.boolean(),
    defaultPrevented: z.boolean(),
    hasPlainText: z.boolean(),
    text: z.string(),
  })
  .nullable();

type CopyStart = z.infer<typeof copyStartReport>;
type CopyEnd = z.infer<typeof copyEndReport>;
interface ArmedCopyContext {
  readonly observer: PageEditingObserver;
  readonly frameId: string;
  readonly contextId: number;
  readonly initial: CopyStart;
}

type MenuFacts = {
  x: number;
  y: number;
  editable: boolean;
  selection: boolean;
  linkUrl?: string | undefined;
};
type MenuPublisher = (menu: MenuFacts, coordinates: Promise<EditingContext["caret"]>) => void;

const personReport = z.object({
  kind: z.literal("person-fill"),
  bindingId: z.uuid(),
  role: PersonFillRoleSchema,
  activated: z.boolean(),
  box: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().nonnegative().finite(),
    height: z.number().nonnegative().finite(),
  }),
  slots: z.object({ partner: z.boolean(), group: z.boolean() }),
});
const frameTree = z.object({
  frame: z.object({ id: z.string(), securityOrigin: z.string().optional() }),
  childFrames: z.array(z.unknown()).optional(),
});
/** An exact HTTPS origin, or null for an opaque, insecure or malformed one. */
function exactHttpsOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value ? value : null;
  } catch {
    return null;
  }
}

function committedOrigin(tree: unknown, frameId: string): string | null {
  const parsed = frameTree.safeParse(tree);
  if (!parsed.success) return null;
  if (parsed.data.frame.id === frameId) {
    try {
      const origin = new URL(parsed.data.frame.securityOrigin ?? "");
      return origin.protocol === "https:" ? origin.origin : null;
    } catch {
      return null;
    }
  }
  for (const child of parsed.data.childFrames ?? []) {
    const origin = committedOrigin(child, frameId);
    if (origin) return origin;
  }
  return null;
}

const saveSnapshotReport = z.object({
  kind: z.literal("person-save"),
  snapshotId: z.uuid(),
  fieldIds: z.array(z.uuid()).min(1).max(2),
  username: z.string().min(1).max(1_024),
  password: z.string().min(1).max(4_096),
  origin: z.string().max(2_048),
});
const saveEditReport = z.object({
  kind: z.literal("person-save-edit"),
  fieldId: z.uuid(),
  at: z.number().finite().positive(),
});
const saveGoneReport = z.object({ kind: z.literal("person-save-gone"), snapshotId: z.uuid() });
/** How long a page must stay without a password field before a sign-in looks done. */
export const personSaveSettleMs = 2_000;

/**
 * A login a person submitted, read once in the private world. Its values
 * never enter an event, a log or the wire; see docs/passwords.md#saving-for-people.
 */
export interface PersonSaveSnapshot {
  /** The password fields it came from, as their edits were reported. */
  readonly fieldIds: readonly string[];
  readonly username: string;
  readonly password: string;
  /** The submitting document's HTTPS origin, read in the page as it submitted. */
  readonly origin: string;
  /**
   * Whether the sign-in looks done: its form left the page, or the frame
   * moved on, and no password field is shown there `personSaveSettleMs`
   * later. A page can fake this; it decides only when to ask.
   */
  verdict(signal: AbortSignal): Promise<boolean>;
}
export type PersonSaveObservation =
  /** A trusted edit into a password field, at `at` by this machine's clock. */
  | { type: "edit"; fieldId: string; at: number }
  | { type: "snapshot"; snapshot: PersonSaveSnapshot };

export interface PersonFillBinding {
  readonly bindingId: string;
  readonly frame: string;
  readonly role: PersonFillRole;
  readonly slots: { partner: boolean; group: boolean };
  origin(): Promise<string | null>;
  write(slot: PersonFillSlot, value: string, expectedOrigin: string): Promise<boolean>;
  release(): void;
}
export type PersonFillObservation =
  | {
      type: "binding";
      binding: PersonFillBinding;
      activated: boolean;
      anchor: Promise<PersonFillAnchor | null>;
    }
  | { type: "withdrawn"; bindingId: string }
  | { type: "focus"; bindingId: string | null };

/** Owns one private editing world in every frame of a page's renderer. */
export class PageEditingObserver {
  readonly #cdp: CdpSession;
  readonly #native: NativeEditingTransport | undefined;
  readonly #frames: FrameCdpSessions | null;
  readonly #children = new Map<CdpSession, PageEditingObserver>();
  readonly #mapGeometry:
    | ((
        frameId: string,
        caret: z.infer<typeof contextReport>["caret"],
      ) => Promise<EditingContext["caret"]>)
    | undefined;
  #activeChild: PageEditingObserver | null = null;
  readonly #binding = `opensteerEditing_${randomUUID().replaceAll("-", "")}`;
  readonly #world = `opensteer-editing-${randomUUID()}`;
  readonly #publish: (context: EditingContext) => void;
  readonly #menu: MenuPublisher;
  readonly #person: ((event: PersonFillObservation) => void) | undefined;
  readonly #personBindings = new Map<string, { binding: PersonFillBinding; context: number }>();
  readonly #save: ((event: PersonSaveObservation) => void) | undefined;
  /** The page's own observer, which holds every verdict so one outlives its frame's renderer. */
  #root: PageEditingObserver | null = null;
  #parent: PageEditingObserver | null = null;
  readonly #saveWatchers = new Map<
    string,
    { frame: string; left: () => void; end: (done: boolean) => void }
  >();
  readonly #contexts = new Map<number, string>();
  readonly #inventory = new ExecutionContextInventory();
  #focused: { context: number; frame: string; fieldId: string; selectionRevision: number } | null =
    null;
  /**
   * Shared editing-admission state (`EditingContexts`, `packages/protocol/fixtures/editing-admission.json`):
   * tracks the focused field identity, its current context, and up to 64 earlier contexts of that same field.
   */
  readonly #admission = new EditingContexts(() => randomUUID());
  #context: EditingContext = { contextId: this.#admission.current, field: null, caret: null };
  /**
   * CZ7: each producer's last refused edit, by its context, until that producer's next edit that
   * applies: the moves it computed from it go with it. One per producer: another viewer's
   * refusal neither takes this one's moves nor releases them.
   */
  readonly #refusedFrom = new Map<string | undefined, string>();
  /**
   * The open composition's context: who composed it, so the context that ends with it open
   * closes it as its own act, attributed to it, before another context's operation is prepared.
   * Whether the field is composing is the page's (its composition events), never assumed.
   */
  #composer: {
    contextId: string;
    producer: string | undefined;
    admitted?: (() => void) | undefined;
    /** The composition's text as last sent: what the page keeps if it ends it itself. */
    text: string;
  } | null = null;
  #script: string | null = null;
  #closed = false;
  #generation = 0;
  #geometrySequence = 0;
  #rootFrame: string | null = null;
  #remoteEditing: boolean;
  #appliedRemote = false;
  #started = false;
  #remoteSync: Promise<void> | null = null;
  #focusEmulated = false;
  /**
   * The person's keys in a burst share one input bracket in the page (`beginInput` before the
   * first, `finishInput` after the last), so a key that waited behind another costs its dispatch
   * alone, not three round trips. A burst is only keys already queued on the page's lane: the
   * bracket closes (`settleInput`) as soon as the lane has no key next, before anything else this
   * observer does, and before any other operation reaches the page. A lone key is bracketed as
   * before; its finish just no longer holds up the lane.
   */
  #keyBracket: { readonly frame: string; readonly context: number } | null = null;

  constructor(
    cdp: CdpSession,
    publish: (context: EditingContext) => void,
    menu: MenuPublisher = () => {},
    geometry?: (
      frameId: string,
      caret: z.infer<typeof contextReport>["caret"],
    ) => Promise<EditingContext["caret"]>,
    person?: (event: PersonFillObservation) => void,
    save?: (event: PersonSaveObservation) => void,
    remoteEditing = true,
    nativeTransport?: NativeEditingTransport,
  ) {
    this.#cdp = cdp;
    this.#native = nativeTransport;
    this.#mapGeometry = geometry;
    this.#person = person;
    this.#save = save;
    this.#remoteEditing = remoteEditing;
    this.#publish = (context) => {
      if (context.contextId === this.#admission.current) this.#admission.markPublished();
      publish(context);
    };
    this.#menu = menu;
    if (nativeTransport) {
      this.#frames = null;
      return;
    }
    cdp.guardInput = this.guardInput;
    this.#frames = new FrameCdpSessions(
      cdp,
      (session) => {
        const child = new PageEditingObserver(
          pageCdp(session),
          (context) => {
            if (context.field) {
              this.#activeChild = child;
              this.#context = context;
              this.#publish(context);
            } else if (this.#activeChild === child) {
              this.#activeChild = null;
              this.#clear();
            }
          },
          (menu, coordinates) => this.#menu(menu, coordinates),
          (frame, caret) => this.#geometry(frame, caret),
          this.#person,
          this.#save,
          this.#remoteEditing,
        );
        child.#root = this.#root ?? this;
        child.#parent = this;
        this.#children.set(session, child);
        void session
          .send("Page.enable")
          .then(() => child.start())
          .catch(() => undefined);
      },
      (session) => {
        const child = this.#children.get(session);
        this.#children.delete(session);
        if (child) {
          if (this.#activeChild === child) {
            this.#activeChild = null;
            this.#clear();
          }
          void child.close();
        }
      },
    );
    cdp.on("Runtime.bindingCalled", this.#onBinding);
    cdp.on("Runtime.executionContextCreated", this.#onContext);
    cdp.on("Runtime.executionContextsCleared", this.#contextsCleared);
    cdp.on("Page.frameNavigated", this.#navigated);
    cdp.on("Page.frameDetached", this.#detached);
    cdp.on("Runtime.executionContextDestroyed", this.#destroyed);
  }

  get context(): EditingContext {
    return this.#context;
  }

  /** All attached out-of-process iframe CDP sessions under this observer (recursive). */
  childCdpSessions(): CdpSession[] {
    if (this.#native || this.#closed) return [];
    const sessions: CdpSession[] = [];
    for (const [session, child] of this.#children) {
      sessions.push(session, ...child.childCdpSessions());
    }
    return sessions;
  }

  /** True if this observer or any attached child exceeded the OOPIF cap. */
  childOverflowed(): boolean {
    if (this.#native || this.#closed) return false;
    if (this.#frames?.overflowed) return true;
    for (const child of this.#children.values()) {
      if (child.childOverflowed()) return true;
    }
    return false;
  }

  async sensitive(): Promise<boolean> {
    if (this.#native) {
      for (const { frameId, contextId } of this.#native.allFrames()) {
        const result = await this.#native
          .callFrame<boolean>(frameId, contextId, "sensitive")
          .catch(() => null);
        if (result === true) return true;
      }
      return false;
    }
    for (const child of this.#children.values()) if (await child.sensitive()) return true;
    for (const contextId of this.#contexts.keys()) {
      const result = await this.#cdp
        .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
          contextId,
          expression: "globalThis.editingOwner?.sensitive()",
          returnByValue: true,
          silent: true,
        })
        .catch(() => null);
      if (result?.result?.value === true) return true;
    }
    return false;
  }

  async start(): Promise<void> {
    const initialRemote = this.#remoteEditing;
    if (this.#native) {
      await this.#native.start({
        personFill: this.#person !== undefined,
        personSave: this.#save !== undefined,
        initialRemote,
        onEvent: (frameId, contextId, payload) => {
          this.#contexts.set(contextId, frameId);
          this.#handlePayload(frameId, contextId, payload);
        },
        onFrameNavigated: (frameId) => {
          for (const watcher of (this.#root ?? this).#saveWatchers.values())
            if (watcher.frame === frameId) watcher.left();
          this.#withdrawBindings((entry) => entry.binding.frame === frameId);
          if (this.#focused?.frame === frameId) this.#clear();
        },
        onFrameDestroyed: (_frameId, contextId) => {
          this.#withdrawBindings((entry) => entry.context === contextId);
          this.#contexts.delete(contextId);
          if (this.#focused?.context === contextId) this.#clear();
        },
      });
      this.#appliedRemote = initialRemote;
      this.#started = true;
      // CY7: a page has a context from the start, with no field until one is focused, so every
      // command (a Select all of the page too) says the context it was made for.
      this.#publish(this.#context);
      if (!this.#closed && this.#appliedRemote !== this.#remoteEditing) {
        this.#appliedRemote = this.#remoteEditing;
        this.#native.setRemote(this.#remoteEditing);
      }
      return;
    }
    const tree = await this.#cdp.send<{ frameTree: { frame: { id: string } } }>(
      "Page.getFrameTree",
    );
    this.#rootFrame = tree.frameTree.frame.id;
    // A streamed page has DOM focus without owning a native foreground window;
    // native Electron pages own real window focus and must not run focus emulation.
    if (!this.#mapGeometry && initialRemote) {
      await this.#cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      this.#focusEmulated = true;
    }
    await this.#cdp.send("Runtime.enable");
    await this.#cdp.send("Runtime.addBinding", {
      name: this.#binding,
      executionContextName: this.#world,
    });
    const result = await this.#cdp.send<{ identifier: string }>(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: editingObserverSource(
          this.#binding,
          this.#person !== undefined,
          this.#save !== undefined,
          initialRemote,
        ),
        worldName: this.#world,
        runImmediately: true,
      },
    );
    this.#script = result.identifier;
    this.#appliedRemote = initialRemote;
    this.#started = true;
    await this.#frames?.start();
    // CY7: a page has a context from the start, with no field until one is focused, so every
    // command (a Select all of the page too) says the context it was made for.
    this.#publish(this.#context);
    if (!this.#closed && this.#appliedRemote !== this.#remoteEditing) this.#scheduleRemoteSync();
  }

  /**
   * Enables or disables remote caret/selection tracking and focus emulation.
   * Native Electron pages with no remote frame viewer keep password fill/save
   * active while skipping caret mirror layout reflows and CDP geometry chatter.
   */
  setRemoteEditing(enabled: boolean): void {
    if (this.#closed || this.#remoteEditing === enabled) return;
    this.#remoteEditing = enabled;
    if (this.#native) {
      if (this.#started) {
        this.#appliedRemote = enabled;
        this.#native.setRemote(enabled);
      }
      return;
    }
    for (const child of this.#children.values()) child.setRemoteEditing(enabled);
    if (this.#started) this.#scheduleRemoteSync();
  }

  #scheduleRemoteSync(): void {
    if (this.#remoteSync) return;
    this.#remoteSync = (async () => {
      try {
        while (!this.#closed && this.#started && this.#appliedRemote !== this.#remoteEditing) {
          const target = this.#remoteEditing;
          if (!this.#mapGeometry && this.#focusEmulated !== target) {
            this.#focusEmulated = target;
            await this.#cdp
              .send("Emulation.setFocusEmulationEnabled", { enabled: target })
              .catch(() => undefined);
          }
          if (this.#closed) break;
          if (this.#script) {
            const previous = this.#script;
            this.#script = null;
            await this.#cdp
              .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: previous })
              .catch(() => undefined);
            if (this.#closed) break;
            const next = await this.#cdp
              .send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
                source: editingObserverSource(
                  this.#binding,
                  this.#person !== undefined,
                  this.#save !== undefined,
                  target,
                ),
                worldName: this.#world,
                runImmediately: false,
              })
              .catch(() => null);
            if (next) {
              if (this.#closed)
                void this.#cdp
                  .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: next.identifier })
                  .catch(() => undefined);
              else this.#script = next.identifier;
            }
          }
          if (this.#closed) break;
          for (const contextId of this.#contexts.keys())
            void this.#cdp
              .send("Runtime.evaluate", {
                contextId,
                expression: `globalThis.editingOwner?.setRemote(${target ? "true" : "false"})`,
                silent: true,
              })
              .catch(() => undefined);
          this.#appliedRemote = target;
        }
      } finally {
        this.#remoteSync = null;
        if (!this.#closed && this.#started && this.#appliedRemote !== this.#remoteEditing)
          this.#scheduleRemoteSync();
      }
    })();
  }

  refresh(force = false): void {
    // Geometry/capture updates only need to re-project coordinates when a field
    // or autofill binding is active; avoid broadcasting IPCs to every frame on
    // every resize tick while browsing/reading.
    if (!force && !this.#focused && !this.#activeChild && this.#personBindings.size === 0) return;
    if (this.#native) {
      this.#native.refresh();
      return;
    }
    for (const child of this.#children.values()) child.refresh(force);
    for (const contextId of this.#contexts.keys())
      void this.#cdp
        .send("Runtime.evaluate", {
          contextId,
          expression: "globalThis.editingOwner?.publish()",
          silent: true,
        })
        .catch(() => undefined);
  }

  async edit(
    edit: EditingComposition | EditingTextEdit,
    composition: boolean,
    admitted?: () => void,
    producer?: string,
    follows = false,
  ): Promise<boolean> {
    await this.settleInput();
    if (this.#activeChild)
      return this.#activeChild.edit(edit, composition, admitted, producer, follows);
    const focus = this.#focused;
    // What the person types: text inserted at the page's caret, with nothing around it the page
    // could find changed. A replacement or a composition says what it replaces.
    const insertion =
      !composition && edit.text.length > 0 && !edit.before?.length && !edit.after?.length;
    // S6 (Rule 5): a refusal when no field is focused rotates nothing.
    if (!focus) return false;
    // P2 (S2): an insertion over a selection follows its selection removal as one unit.
    if (follows && this.#refusedFrom.get(producer) === edit.contextId) return false;
    // EditingContexts: insertions are relative (any context of the same field);
    // browser replacements/compositions keep exact context + selectionRevision (exactNamed: true).
    if (
      !this.#admission.admits(edit.contextId, insertion ? "relative" : "named", {
        exactNamed: true,
      })
    ) {
      this.#refusedFrom.set(producer, edit.contextId);
      return false;
    }
    const earlier = edit.contextId !== this.#admission.current;
    // CW1: another context's (or viewer's) composition is closed only for an operation the page
    // admits whatever its text: an insertion at the caret. A replacement or a composition of
    // another composer while one is open is refused alone; the composition and the record stay.
    const composer = this.#composer;
    if (
      composer &&
      (composer.contextId !== edit.contextId || composer.producer !== producer) &&
      !insertion
    ) {
      // Only while the page still composes: a composition it ended itself (focus left) is over.
      const openValue = this.#native
        ? await this.#native
            .callFrame<string | null>(focus.frame, focus.context, "composition")
            .catch(() => null)
        : (
            await this.#cdp
              .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
                contextId: focus.context,
                expression: "globalThis.editingOwner?.composition()",
                returnByValue: true,
                silent: true,
              })
              .catch(() => null)
          )?.result?.value;
      if (typeof openValue === "string" && openValue.length > 0) {
        this.#refusedFrom.set(producer, edit.contextId);
        return this.#stale();
      }
      this.#composer = null;
    }
    // CY3: another composer's composition is closed only for an edit the page will apply: after
    // prepare has admitted it, in the one place below. A refused edit closes and records nothing.
    const generation = this.#generation;
    const prepareRequest = {
      fieldId: focus.fieldId,
      revision: focus.selectionRevision,
      before: edit.before ?? "",
      after: edit.after ?? "",
      deleting: !composition && edit.text.length === 0,
      insertion,
      earlier,
    };
    const response = this.#native
      ? await this.#native
          .callFrame(focus.frame, focus.context, "prepare", [prepareRequest])
          .catch(() => null)
      : await this.#cdp
          .send<{
            result?: { value?: unknown; type?: string };
            exceptionDetails?: { text?: string; exception?: { className?: string } };
          }>("Runtime.evaluate", {
            contextId: focus.context,
            expression: `globalThis.editingOwner?.prepare(${JSON.stringify(prepareRequest)})`,
            returnByValue: true,
            silent: true,
          })
          .catch(() => null);
    const rawPrepare = this.#native
      ? response
      : (response as { result?: { value?: unknown } } | null)?.result?.value;
    const parsed = prepared.safeParse(rawPrepare);
    // An insertion goes in at the caret however the page moved on meanwhile, while focus stays
    // in the same field.
    const moved = insertion
      ? this.#focused?.fieldId !== focus.fieldId || this.#focused?.context !== focus.context
      : generation !== this.#generation;
    if (!parsed.success || !parsed.data.ok || moved) {
      if (parsed.success && parsed.data.ok) await this.#finishInput(focus.frame, focus.context);
      if (process.env.OPENSTEER_BROWSER_DIAGNOSTICS === "1") {
        const cdpResponse = this.#native
          ? null
          : (response as {
              result?: { type?: string };
              exceptionDetails?: { exception?: { className?: string } };
            } | null);
        console.info(
          JSON.stringify({
            editingRefusal: parsed.success
              ? (parsed.data.reason ?? "context-changed")
              : "invalid-verification",
            responseType: cdpResponse?.result?.type,
            exceptionClass: cdpResponse?.exceptionDetails?.exception?.className,
            transportFailed: response === null,
          }),
        );
      }
      this.#refusedFrom.set(producer, edit.contextId);
      // P3 (S1): refusing a relative insertion under an earlier context because the live selection
      // is non-collapsed changes no context (Rule 5).
      if (parsed.success && parsed.data.reason === "selection-not-collapsed") return false;
      return this.#stale();
    }
    // CY4: the composer's commit of a composition the page ended itself (it rewrote the field and
    // kept the text, sending no compositionend): what the page holds from it is applied, and only
    // what the commit adds goes (committedRemainder, the rule the phone applies to a change of
    // context).
    const ended =
      insertion &&
      !parsed.data.composing &&
      composer !== null &&
      this.#composer === composer &&
      composer.contextId === edit.contextId &&
      composer.producer === producer;
    const text = ended ? committedRemainder(composer.text, edit.text) : edit.text;
    if (ended) this.#composer = null;
    try {
      if (this.#composer) {
        await this.#close(focus, edit.contextId, producer);
        // Read again after the close's awaits: focus moved meanwhile, and nothing is applied.
        if (this.#focused?.fieldId !== focus.fieldId || this.#focused?.context !== focus.context)
          return false;
      }
      admitted?.();
      // Applied: what this producer computes from here on is its own again.
      if (this.#refusedFrom.get(producer) === edit.contextId) this.#refusedFrom.delete(producer);
      if (composition && "selectionStart" in edit) {
        await this.#cdp.send("Input.imeSetComposition", {
          text: edit.text,
          selectionStart: edit.selectionStart,
          selectionEnd: edit.selectionEnd,
          ...(parsed.data.replacementStart === undefined
            ? {}
            : {
                replacementStart: parsed.data.replacementStart,
                replacementEnd: parsed.data.replacementEnd,
              }),
        });
        this.#composer =
          edit.text.length > 0
            ? { contextId: edit.contextId, producer, admitted, text: edit.text }
            : null;
      } else {
        if (
          parsed.data.replacementStart !== undefined &&
          ((edit.before?.length ?? 0) > 0 || (edit.after?.length ?? 0) > 0)
        )
          await this.#cdp.send("Input.imeSetComposition", {
            text: edit.text,
            selectionStart: edit.text.length,
            selectionEnd: edit.text.length,
            replacementStart: parsed.data.replacementStart,
            replacementEnd: parsed.data.replacementEnd,
          });
        if (ended) {
          if (text) await this.#cdp.send("Input.insertText", { text });
        } else if (edit.text.length) await this.#cdp.send("Input.insertText", { text: edit.text });
        // An edit replaces an open composition: an empty one removes it, as the empty
        // composition of a cancel does. A Backspace would delete one of its characters and
        // commit the rest.
        else if (parsed.data.composing)
          await this.#cdp.send("Input.imeSetComposition", {
            text: "",
            selectionStart: 0,
            selectionEnd: 0,
          });
        else
          await this.#cdp.send("Input.dispatchKeyEvent", {
            type: "rawKeyDown",
            key: "Backspace",
            code: "Backspace",
            windowsVirtualKeyCode: 8,
            commands: ["deleteBackward"],
          });
        this.#composer = null;
      }
      return true;
    } finally {
      await this.#finishInput(focus.frame, focus.context, true);
    }
  }

  /**
   * CV1: a command made in `contextId`. One relative to the caret (the protocol's list, CY7) made
   * under an earlier context of the focused field applies at the caret as it now is. Any other
   * command under an earlier context, and any command under another field's, is refused alone,
   * and nothing rotates.
   */
  async command(
    contextId: string,
    command: EditingCommand,
    action: () => Promise<unknown>,
    producer?: string,
    follows = false,
  ): Promise<boolean> {
    await this.settleInput();
    if (this.#activeChild)
      return this.#activeChild.command(contextId, command, action, producer, follows);
    const relative = caretRelativeEditingCommands.has(command);
    // CY6: admitted under its own context, and admitted again after every await, against focus
    // and context as they are then: anything moved, and it is refused alone.
    const focus = this.#focused;
    const kind = relative ? "relative" : "exact";
    const admitted = () =>
      this.#focused?.fieldId === focus?.fieldId &&
      this.#focused?.context === focus?.context &&
      this.#admission.admits(contextId, kind);
    if (!admitted()) return false;
    // A move computed from an edit the page refused goes with it (CY5, CZ7): only one that says
    // it follows that edit. The person's own moves, and a Backspace, are theirs.
    if (
      follows &&
      caretMoveEditingCommands.has(command) &&
      this.#refusedFrom.get(producer) === contextId
    )
      return false;
    if (!focus) {
      // S7: even when the observer believes no field is focused, verify live in-page that no
      // editable field took focus before dispatching a page-level command.
      const beginRequest = { fieldId: null, requireCollapsed: false };
      if (this.#native) {
        for (const { frameId, contextId: execContext } of this.#native.allFrames()) {
          const began = await this.#native
            .callFrame(frameId, execContext, "beginInput", [beginRequest])
            .catch(() => null);
          const parsedBegin = prepared.safeParse(began);
          if (!parsedBegin.success || !parsedBegin.data.ok) return false;
        }
      } else {
        for (const execContext of this.#contexts.keys()) {
          const began = await this.#cdp
            .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
              contextId: execContext,
              expression: `globalThis.editingOwner?.beginInput(${JSON.stringify(beginRequest)})`,
              returnByValue: true,
              silent: true,
            })
            .catch(() => null);
          const parsedBegin = prepared.safeParse(began?.result?.value);
          if (!parsedBegin.success || !parsedBegin.data.ok) return false;
        }
      }
      if (this.#focused !== null || !admitted()) return false;
      await action();
      return true;
    }
    // Another composer's composition is closed by the command's own context, not the current one.
    await this.#close(focus, contextId, producer);
    if (!admitted()) return false;
    const requireCollapsed = relative && contextId !== this.#admission.current;
    const beginRequest = {
      fieldId: focus.fieldId,
      requireCollapsed,
      ...(relative ? {} : { revision: focus.selectionRevision }),
    };
    const rawBegin = this.#native
      ? await this.#native
          .callFrame(focus.frame, focus.context, "beginInput", [beginRequest])
          .catch(() => null)
      : (
          await this.#cdp
            .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
              contextId: focus.context,
              expression: `globalThis.editingOwner?.beginInput(${JSON.stringify(beginRequest)})`,
              returnByValue: true,
              silent: true,
            })
            .catch(() => null)
        )?.result?.value;
    const parsedBegin = prepared.safeParse(rawBegin);
    if (!parsedBegin.success || !parsedBegin.data.ok) return false;
    try {
      if (!admitted()) return false;
      await action();
      return true;
    } finally {
      await this.#finishInput(focus.frame, focus.context);
    }
  }

  /**
   * CZ5, PH2: whether a paste made for `contextId` may go in now: as an insertion, while that field
   * (in that context or an earlier one of it) is the one focused, and not following a refused
   * selection-deletion edit from the same producer under that context.
   */
  admitsInsertion(contextId: string, producer?: string, follows = false): boolean {
    if (this.#activeChild) return this.#activeChild.admitsInsertion(contextId, producer, follows);
    if (follows && this.#refusedFrom.get(producer) === contextId) return false;
    return this.#admission.admits(contextId, "relative");
  }

  /**
   * PH2: performs a paste after verifying the focused field LIVE in the page (after all awaits,
   * including closing any open composition and clipboard setup). Refuses if focus moved, the field
   * became disabled/readOnly, or a preceding selection-deletion edit under this context was refused.
   */
  paste(
    contextId: string,
    action: () => Promise<unknown>,
    producer?: string,
    follows = false,
  ): Promise<boolean> {
    return this.#clipboard(contextId, action, {
      requireNonSensitive: false,
      mutatesSelection: true,
      producer,
      follows,
    });
  }

  /**
   * PH5, P3: performs a copy or cut after verifying the focused field LIVE in the page (same rule as
   * paste, plus live non-sensitive check; cut under an earlier context also requires a collapsed
   * live selection so it never deletes a page-made selection the viewer never saw).
   */
  copyOrCut(
    contextId: string,
    action: () => Promise<unknown>,
    producer?: string,
    isCut = false,
  ): Promise<boolean> {
    return this.#clipboard(contextId, action, {
      requireNonSensitive: true,
      mutatesSelection: isCut,
      producer,
      follows: false,
    });
  }

  async #clipboard(
    contextId: string,
    action: () => Promise<unknown>,
    options: {
      readonly requireNonSensitive: boolean;
      readonly mutatesSelection: boolean;
      readonly producer?: string | undefined;
      readonly follows: boolean;
    },
  ): Promise<boolean> {
    await this.settleInput();
    if (this.#activeChild) return this.#activeChild.#clipboard(contextId, action, options);
    const { requireNonSensitive, mutatesSelection, producer, follows } = options;
    const admitted = () =>
      this.#admission.admits(contextId, "relative") &&
      !(requireNonSensitive && this.#context.field?.sensitive) &&
      !(follows && this.#refusedFrom.get(producer) === contextId);
    if (!admitted()) return false;
    const focus = this.#focused;
    if (!focus) {
      const clipRequest = { fieldId: null, requireNonSensitive, requireCollapsed: false };
      if (this.#native) {
        for (const { frameId, contextId: execContext } of this.#native.allFrames()) {
          const response = await this.#native
            .callFrame(frameId, execContext, "prepareClipboard", [clipRequest])
            .catch(() => null);
          const parsed = prepared.safeParse(response);
          if (!parsed.success || !parsed.data.ok) return false;
        }
      } else {
        for (const execContext of this.#contexts.keys()) {
          const response = await this.#cdp
            .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
              contextId: execContext,
              expression: `globalThis.editingOwner?.prepareClipboard(${JSON.stringify(clipRequest)})`,
              returnByValue: true,
              silent: true,
            })
            .catch(() => null);
          const parsed = prepared.safeParse(response?.result?.value);
          if (!parsed.success || !parsed.data.ok) return false;
        }
      }
      if (this.#focused !== null || !admitted()) return false;
      await action();
      return true;
    }
    await this.#close(focus, contextId, producer);
    if (
      this.#focused?.fieldId !== focus.fieldId ||
      this.#focused?.context !== focus.context ||
      !admitted()
    )
      return false;
    const requireCollapsed = mutatesSelection && contextId !== this.#admission.current;
    const clipRequest = { fieldId: focus.fieldId, requireNonSensitive, requireCollapsed };
    const rawClip = this.#native
      ? await this.#native
          .callFrame(focus.frame, focus.context, "prepareClipboard", [clipRequest])
          .catch(() => null)
      : (
          await this.#cdp
            .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
              contextId: focus.context,
              expression: `globalThis.editingOwner?.prepareClipboard(${JSON.stringify(clipRequest)})`,
              returnByValue: true,
              silent: true,
            })
            .catch(() => null)
        )?.result?.value;
    const parsed = prepared.safeParse(rawClip);
    const stillFocused =
      this.#focused?.fieldId === focus.fieldId &&
      this.#focused?.context === focus.context &&
      admitted();
    if (!parsed.success || !parsed.data.ok || !stillFocused) {
      if (parsed.success && parsed.data.ok) await this.#finishInput(focus.frame, focus.context);
      return false;
    }
    try {
      if (!requireNonSensitive && this.#refusedFrom.get(producer) === contextId)
        this.#refusedFrom.delete(producer);
      await action();
      return true;
    } finally {
      await this.#finishInput(focus.frame, focus.context);
    }
  }

  /**
   * A person's key into the focused field: inside the burst's bracket, opened by its first key
   * (`#keyBracket`). The bracket stays open after the key; `settleInput` closes it.
   */
  async input<T>(action: () => Promise<T>, producer?: string): Promise<T> {
    if (this.#activeChild) {
      // Focus moved into a child frame: this frame's bracket ends before the child's opens.
      if (this.#keyBracket) await this.#settleOwn();
      return this.#activeChild.input(action, producer);
    }
    for (const child of this.#children.values()) if (child.inputOpen) await child.settleInput();
    const focus = this.#focused;
    if (focus) await this.#close(focus, this.#context.contextId, producer);
    const current = this.#focused;
    const open = this.#keyBracket;
    if (open && (open.frame !== current?.frame || open.context !== current.context))
      await this.#settleOwn();
    if (!current) return action();
    if (!this.#keyBracket) {
      if (this.#native) {
        await this.#native.callFrame(current.frame, current.context, "beginInput");
      } else {
        await this.#cdp.send("Runtime.evaluate", {
          contextId: current.context,
          expression: "globalThis.editingOwner?.beginInput()",
          silent: true,
        });
      }
      this.#keyBracket = { frame: current.frame, context: current.context };
    }
    return action();
  }

  /**
   * Closes the open key bracket, here and in every child frame: the page's lane has nothing more
   * for it, or something other than a key comes next. Resolves once the page has the close.
   */
  settleInput(): Promise<void> {
    // Taken at once, before any await: a key that comes after this call opens a new bracket,
    // and the page has the close before that bracket's open.
    const closes = [this.#settleOwn()];
    for (const child of this.#children.values()) closes.push(child.settleInput());
    return Promise.all(closes).then(() => undefined);
  }

  /** Whether a key bracket is open here or in a child frame. */
  get inputOpen(): boolean {
    return (
      this.#keyBracket !== null || [...this.#children.values()].some((child) => child.inputOpen)
    );
  }

  #settleOwn(): Promise<void> {
    const open = this.#keyBracket;
    if (!open) return Promise.resolve();
    this.#keyBracket = null;
    return this.#finishInput(open.frame, open.context, false);
  }

  /**
   * Captures a copy or cut across the full frame tree, Shadow DOM, EditContext
   * and custom page copy/cut handlers without touching the machine clipboard.
   */
  async captureCopy(
    kind: "copy" | "cut",
    dispatch: () => Promise<unknown>,
    producer?: string,
  ): Promise<{ handled: boolean; sensitive: boolean; text: string | null }> {
    await this.settleInput();
    await this.#closeActiveComposition(producer);
    const armed: ArmedCopyContext[] = [];
    const armedKeys = new Set<string>();
    const keyFor = (observer: PageEditingObserver, frameId: string, contextId: number) =>
      `${observer.#world}:${frameId}:${contextId}`;
    const armOne = async (
      observer: PageEditingObserver,
      frameId: string,
      contextId: number,
    ): Promise<ArmedCopyContext | null> => {
      const key = keyFor(observer, frameId, contextId);
      if (armedKeys.has(key)) return null;
      armedKeys.add(key);
      const initial = await observer.#beginCopyContext(frameId, contextId, kind);
      if (!initial) return null;
      const entry: ArmedCopyContext = { observer, frameId, contextId, initial };
      armed.push(entry);
      return entry;
    };
    const disarmAll = async (): Promise<readonly CopyEnd[]> =>
      Promise.all(
        armed.map((entry) => entry.observer.#finishCopyContext(entry.frameId, entry.contextId)),
      );

    // Fast path: when a single known focused frame holds leaf focus, arm only it.
    let fastFocused: ArmedCopyContext | null = null;
    const activeTarget = this.#focusedTarget();
    if (activeTarget)
      fastFocused = await armOne(
        activeTarget.observer,
        activeTarget.frameId,
        activeTarget.contextId,
      );

    if (!fastFocused || !fastFocused.initial.isLeafFocus) {
      const targets = this.#allContextTargets();
      await Promise.all(
        targets.map((target) => armOne(target.observer, target.frameId, target.contextId)),
      );
    }

    if (armed.length === 0) return { handled: false, sensitive: false, text: null };
    if (armed.some((entry) => entry.initial.sensitive)) {
      await disarmAll();
      return { handled: true, sensitive: true, text: null };
    }

    let capturedResults: readonly CopyEnd[] = [];
    try {
      await dispatch();
    } finally {
      capturedResults = await disarmAll();
    }

    if (capturedResults.some((result) => result?.sensitive))
      return { handled: true, sensitive: true, text: null };

    const custom = capturedResults.find((result) => result?.defaultPrevented);
    if (custom) {
      if (!custom.hasPlainText || custom.text.length === 0)
        return { handled: true, sensitive: false, text: null };
      return { handled: true, sensitive: false, text: custom.text.slice(0, 1_000_000) };
    }

    const leafFocused = armed.filter((entry) => entry.initial.isLeafFocus);
    const pool =
      leafFocused.length > 0 ? leafFocused : armed.filter((entry) => entry.initial.hasFocus);
    const candidates = pool.length > 0 ? pool : armed;
    const selected = candidates.find((entry) => entry.initial.text.length > 0)?.initial.text ?? "";
    return {
      handled: true,
      sensitive: false,
      text: selected.length > 0 ? selected.slice(0, 1_000_000) : null,
    };
  }

  async #closeActiveComposition(producer?: string): Promise<void> {
    if (this.#activeChild) return this.#activeChild.#closeActiveComposition(producer);
    const focus = this.#focused;
    if (focus) await this.#close(focus, this.#context.contextId, producer);
  }

  // Chromium routes a page key to the focused widget. Its reply can be lost when that
  // document leaves, even when the frame's CDP session survives the navigation.
  // Wait for commit, not executionContextsCleared: Chromium can still route the
  // next key to the old widget between clearing its contexts and swapping it out.
  #awaitingMainWorld = false;
  #keyTarget: KeyTarget | null = null;
  // A resize can release held input while a lane operation is still in flight.
  readonly #pendingInputs = new Set<{
    point: InputPoint | undefined;
    target: KeyTarget | null;
    left: (expired?: boolean) => void;
    timers: Set<ReturnType<typeof setTimeout>>;
  }>();

  /** Mouse capture stays with the press, even when a drag leaves the frame. */
  pointerTarget?: (parameters: Readonly<Record<string, unknown>>) => InputPoint | undefined;

  readonly guardInput = <T>(
    method: string,
    params: Record<string, unknown> | undefined,
    send: () => Promise<T>,
  ): Promise<T> => {
    const root = this.#root ?? this;
    if (
      method.startsWith("Input.dispatch") ||
      method === "Input.insertText" ||
      method === "Input.imeSetComposition"
    )
      return root.dispatchInput(
        send,
        method === "Input.dispatchMouseEvent" && params ? root.pointerTarget?.(params) : undefined,
      );
    // These context ids belong to the private editing world, not the page's scripts.
    if (method === "Runtime.evaluate" && typeof params?.contextId === "number") {
      const frame = this.#contexts.get(params.contextId);
      if (frame) return root.dispatchInput(send, undefined, { observer: this, frame });
    }
    return send();
  };

  private async dispatchInput<T>(
    send: () => Promise<T>,
    point?: InputPoint,
    target = this.#keyTarget,
  ): Promise<T> {
    if (this.#native) return send();
    const left = Promise.withResolvers<never>();
    const pending = {
      point,
      target,
      left: (expired = false) =>
        left.reject(expired ? new InputGraceExpired() : new InputDocumentLeft()),
      timers: new Set<ReturnType<typeof setTimeout>>(),
    };
    this.#pendingInputs.add(pending);
    try {
      return await Promise.race([send(), left.promise]);
    } finally {
      this.#pendingInputs.delete(pending);
      for (const timer of pending.timers) clearTimeout(timer);
    }
  }

  #documentLeft(frame?: string): void {
    const root = this.#root ?? this;
    // A session ending or replacing its root also takes its local frames with it.
    // Without a focus report we cannot rule out any departing frame.
    const left = (target: KeyTarget | null) =>
      !target ||
      target.frame === frame ||
      ((frame === undefined || frame === this.#rootFrame) &&
        (this === root || target.observer === this));
    if (frame !== undefined)
      for (const [id, owner] of this.#contexts) if (owner === frame) this.#contexts.delete(id);
    if (left(root.#keyTarget)) root.#keyTarget = null;
    for (const pending of root.#pendingInputs) {
      if (!pending.point) {
        if (left(pending.target)) pending.left();
        continue;
      }
      // A missing frame owner might be an unrelated advert. Keep ordering while
      // the real acknowledgement can still arrive, even if the box lookup stalls.
      const timer = setTimeout(() => pending.left(true), 1000);
      timer.unref();
      pending.timers.add(timer);
      void this.#containsPoint(frame ?? this.#rootFrame, pending.point).then(
        (inside) => {
          clearTimeout(timer);
          pending.timers.delete(timer);
          if (inside) pending.left();
        },
        () => undefined,
      );
    }
  }

  async #frameBox(frameId: string): Promise<number[]> {
    const { backendNodeId } = await this.#cdp.send<{ backendNodeId: number }>("DOM.getFrameOwner", {
      frameId,
    });
    const { model } = await this.#cdp.send<{ model: { content: number[] } }>("DOM.getBoxModel", {
      backendNodeId,
    });
    return model.content;
  }

  async #containsPoint(frame: string | null, point: InputPoint): Promise<boolean> {
    if (!frame) return true;
    let owner: PageEditingObserver | null = frame === this.#rootFrame ? this.#parent : this;
    if (!owner) return true;
    const box = await owner.#frameBox(frame);
    const xs = box.filter((_, i) => i % 2 === 0);
    const ys = box.filter((_, i) => i % 2 === 1);
    let { x, y } = point;
    while (owner.#parent && owner.#rootFrame) {
      const outer = await owner.#parent.#frameBox(owner.#rootFrame);
      x -= outer[0]!;
      y -= outer[1]!;
      owner = owner.#parent;
    }
    return (
      x >= Math.min(...xs) && x <= Math.max(...xs) && y >= Math.min(...ys) && y <= Math.max(...ys)
    );
  }

  #detached = (value: unknown): void => {
    const event = z.object({ frameId: z.string() }).safeParse(value);
    if (event.success) this.#documentLeft(event.data.frameId);
  };

  #focusedTarget(): { observer: PageEditingObserver; frameId: string; contextId: number } | null {
    if (this.#activeChild) return this.#activeChild.#focusedTarget();
    if (this.#focused)
      return { observer: this, frameId: this.#focused.frame, contextId: this.#focused.context };
    return null;
  }

  #allContextTargets(): { observer: PageEditingObserver; frameId: string; contextId: number }[] {
    if (this.#native) {
      return this.#native
        .allFrames()
        .map(({ frameId, contextId }) => ({ observer: this, frameId, contextId }));
    }
    const targets: { observer: PageEditingObserver; frameId: string; contextId: number }[] = [];
    for (const [contextId, frameId] of this.#contexts.entries())
      targets.push({ observer: this, frameId, contextId });
    for (const child of this.#children.values()) targets.push(...child.#allContextTargets());
    return targets;
  }

  async #beginCopyContext(
    frameId: string,
    contextId: number,
    kind: "copy" | "cut",
  ): Promise<CopyStart | null> {
    const raw = this.#native
      ? await this.#native.callFrame(frameId, contextId, "beginCopy", [kind]).catch(() => null)
      : (
          await this.#cdp
            .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
              contextId,
              expression: `globalThis.editingOwner?.beginCopy(${JSON.stringify(kind)})`,
              returnByValue: true,
              silent: true,
            })
            .catch(() => null)
        )?.result?.value;
    const parsed = copyStartReport.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  async #finishCopyContext(frameId: string, contextId: number): Promise<CopyEnd> {
    const raw = this.#native
      ? await this.#native.callFrame(frameId, contextId, "finishCopy").catch(() => null)
      : (
          await this.#cdp
            .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
              contextId,
              expression: "globalThis.editingOwner?.finishCopy()",
              returnByValue: true,
              silent: true,
            })
            .catch(() => null)
        )?.result?.value;
    const parsed = copyEndReport.safeParse(raw ?? null);
    return parsed.success ? parsed.data : null;
  }

  async #finishInput(frameId: string, contextId: number, immediate = true): Promise<void> {
    if (this.#native) {
      await this.#native
        .callFrame(frameId, contextId, "finishInput", [immediate])
        .catch(() => undefined);
      return;
    }
    if (this.#contexts.get(contextId) !== frameId) return;
    await this.#cdp
      .send("Runtime.evaluate", {
        contextId,
        expression: `globalThis.editingOwner?.finishInput(${immediate ? "true" : "false"})`,
        silent: true,
      })
      .catch(() => undefined);
  }

  /**
   * Ends a composition another context left open, as that context's closing act: exactly the
   * marked text the page holds is committed, nothing added, attributed to the context that
   * composed it. The page's own input bracket keeps its selection revision, so the operation
   * prepared next reads the selection the close left. A composition the page ended itself
   * (focus left) sends nothing.
   */
  async #close(
    focus: { context: number; frame: string; fieldId: string },
    contextId: string,
    producer: string | undefined,
  ): Promise<void> {
    const composer = this.#composer;
    if (!composer || (composer.contextId === contextId && composer.producer === producer)) return;
    this.#composer = null;
    const text = this.#native
      ? await this.#native
          .callFrame<string | null>(focus.frame, focus.context, "composition")
          .catch(() => null)
      : (
          await this.#cdp
            .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
              contextId: focus.context,
              expression: "globalThis.editingOwner?.composition()",
              returnByValue: true,
              silent: true,
            })
            .catch(() => null)
        )?.result?.value;
    if (typeof text !== "string" || text.length === 0) return;
    // CW1: decided and acted on together. Just before the send the page is read again: the same
    // field focused, the same marked text, still composing; anything moved, and nothing is sent.
    // (One CDP hop remains between that read and the insertion: the page cannot commit an IME's
    // text itself.)
    const generation = this.#generation;
    await this.input(async () => {
      // The re-read arms a one-shot guard in the page (armClose): the insertion's own beforeinput
      // is cancelled if, by then, focus has left this field or its composition has ended. What
      // the guard cannot cover: a navigation to another document inside this hop (the new
      // document has no guard) stays a known residual.
      const againValue = this.#native
        ? await this.#native
            .callFrame<string | null>(focus.frame, focus.context, "armClose", [focus.fieldId])
            .catch(() => null)
        : (
            await this.#cdp
              .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
                contextId: focus.context,
                expression: `globalThis.editingOwner?.armClose(${JSON.stringify(focus.fieldId)})`,
                returnByValue: true,
                silent: true,
              })
              .catch(() => null)
          )?.result?.value;
      if (
        againValue !== text ||
        this.#focused?.context !== focus.context ||
        this.#generation !== generation
      )
        return;
      composer.admitted?.();
      await this.#cdp.send("Input.insertText", { text });
    }).catch(() => undefined);
    // The close is its own act: its bracket ends with it, whatever comes next.
    await this.#settleOwn();
  }

  #stale(): false {
    this.#generation++;
    const contextId = this.#admission.mismatch();
    this.#context = { ...this.#context, contextId };
    this.#publish(this.#context);
    this.refresh(true);
    return false;
  }

  #clear = (): void => {
    this.#generation++;
    const contextId = this.#admission.reset();
    this.#focused = null;
    this.#composer = null;
    if (!this.#activeChild) {
      this.#context = { contextId, field: null, caret: null };
      this.#publish(this.#context);
    }
  };
  #navigated = (value: unknown): void => {
    const frame = z.object({ frame: z.object({ id: z.string() }) }).safeParse(value);
    if (frame.success) {
      if (frame.data.frame.id === this.#rootFrame) this.#awaitingMainWorld = true;
      this.#documentLeft(frame.data.frame.id);
      for (const watcher of (this.#root ?? this).#saveWatchers.values())
        if (watcher.frame === frame.data.frame.id) watcher.left();
      this.#withdrawBindings((entry) => entry.binding.frame === frame.data.frame.id);
      if (this.#focused?.frame === frame.data.frame.id) this.#clear();
    }
  };
  #contextsCleared = (): void => {
    // Editing authority ends here. Keep only the key routing identity until commit.
    this.#withdrawBindings(() => true);
    this.#inventory.clear();
    this.#contexts.clear();
    this.#activeChild = null;
    this.#clear();
  };
  #destroyed = (value: unknown): void => {
    const event = z.record(z.string(), z.unknown()).safeParse(value);
    if (!event.success) return;
    const entry = this.#inventory.observe("Runtime.executionContextDestroyed", event.data);
    if (!entry) return;
    this.#withdrawBindings((binding) => binding.context === entry.id);
    this.#contexts.delete(entry.id);
    if (this.#focused?.context === entry.id) this.#clear();
  };
  #onContext = (value: unknown): void => {
    const event = z.record(z.string(), z.unknown()).safeParse(value);
    if (!event.success) return;
    const entry = this.#inventory.observe("Runtime.executionContextCreated", event.data);
    // The last input routed to the outgoing widget can be sent just *after*
    // commit, before the new renderer reports its first main world.
    if (
      this.#awaitingMainWorld &&
      entry?.mainWorld &&
      entry.frameId &&
      entry.frameId === this.#rootFrame
    ) {
      this.#awaitingMainWorld = false;
      this.#documentLeft(entry.frameId);
    }
    if (entry?.description.name === this.#world && entry.frameId)
      this.#contexts.set(entry.id, entry.frameId);
  };
  #onBinding = (value: unknown): void => {
    const parsed = bindingReport.safeParse(value);
    if (!parsed.success || parsed.data.name !== this.#binding || this.#closed) return;
    const frame = this.#contexts.get(parsed.data.executionContextId);
    if (!frame) return;
    this.#handlePayload(frame, parsed.data.executionContextId, parsed.data.payload);
  };

  #handlePayload(frame: string, contextIdNum: number, rawPayload: string): void {
    if (this.#closed) return;
    let payload: unknown;
    try {
      payload = JSON.parse(rawPayload);
    } catch {
      return;
    }
    if (this.#saveReport(payload, frame)) return;
    if (this.#personReport(payload, contextIdNum, frame)) return;
    const menu = z
      .object({
        kind: z.literal("menu"),
        x: z.number().finite(),
        y: z.number().finite(),
        editable: z.boolean(),
        selection: z.boolean(),
        linkUrl: z.string().max(16384).optional(),
      })
      .safeParse(payload);
    if (menu.success) {
      const { kind: _kind, x, y, ...facts } = menu.data;
      this.#menu({ ...facts, x, y }, this.#geometry(frame, { x, y, height: 0 }));
      return;
    }
    const report = contextReport.safeParse(payload);
    if (!report.success) return;
    const { fieldId, field, caret, selectionRevision } = report.data;
    const root = this.#root ?? this;
    if (field || report.data.focused) root.#keyTarget = { observer: this, frame };
    else if (root.#keyTarget?.frame === frame) root.#keyTarget = null;
    if (!fieldId || !field) {
      if (this.#focused?.context === contextIdNum) this.#clear();
      return;
    }
    const childWasActive = this.#activeChild !== null;
    this.#activeChild = null;
    if (childWasActive) this.#admission.reset();
    const contentChanged =
      this.#focused?.context === contextIdNum &&
      this.#focused?.fieldId === fieldId &&
      this.#focused?.selectionRevision !== selectionRevision;
    const changed =
      this.#admission.observe(
        {
          id: `${contextIdNum}:${fieldId}`,
          kind: field.kind,
          sensitive: field.sensitive,
          editable: true,
        },
        contentChanged,
      ) || childWasActive;
    if (changed) this.#generation++;
    this.#focused = { context: contextIdNum, frame, fieldId, selectionRevision };
    const contextId = this.#admission.current;
    this.#context = { contextId, field, caret: this.#context.caret };
    // Resolve frame ownership through CDP or native preload transport, including cross-origin
    // frames; the private world's payload contains only geometry and field facts.
    const generation = this.#generation;
    const sequence = ++this.#geometrySequence;
    void this.#geometry(frame, caret)
      .then((mapped) => {
        if (this.#closed || generation !== this.#generation || sequence !== this.#geometrySequence)
          return;
        this.#context = { contextId, field, caret: mapped };
        this.#publish(this.#context);
      })
      .catch(() => undefined);
  }

  #withdrawBindings(
    matches: (entry: { binding: PersonFillBinding; context: number }) => boolean,
  ): void {
    for (const [id, entry] of this.#personBindings) {
      if (!matches(entry)) continue;
      entry.binding.release();
      this.#person?.({ type: "withdrawn", bindingId: id });
    }
  }

  /** Consumes every save report, even a malformed one, so a value is never handled twice. */
  #saveReport(payload: unknown, frame: string): boolean {
    if (!this.#save || !payload || typeof payload !== "object" || !("kind" in payload))
      return false;
    const kind = (payload as { kind: unknown }).kind;
    if (kind === "person-save-edit") {
      const edit = saveEditReport.safeParse(payload);
      if (edit.success) this.#save({ type: "edit", fieldId: edit.data.fieldId, at: edit.data.at });
      return true;
    }
    if (kind === "person-save-gone") {
      const gone = saveGoneReport.safeParse(payload);
      if (gone.success) (this.#root ?? this).#saveWatchers.get(gone.data.snapshotId)?.left();
      return true;
    }
    if (kind !== "person-save") return false;
    const report = saveSnapshotReport.safeParse(payload);
    if (!report.success) return true;
    const { snapshotId, fieldIds, username, password } = report.data;
    const origin = exactHttpsOrigin(report.data.origin);
    if (!origin) return true;
    // Watched from the report on: the page can move on before anyone asks for the verdict.
    const verdict = this.#watchSave(snapshotId, frame);
    this.#save({ type: "snapshot", snapshot: { fieldIds, username, password, origin, verdict } });
    return true;
  }

  #watchSave(snapshotId: string, frame: string): PersonSaveSnapshot["verdict"] {
    const owner = this.#root ?? this;
    let resolve: (done: boolean) => void = () => {};
    const result = new Promise<boolean>((settle) => (resolve = settle));
    let settling: ReturnType<typeof setTimeout> | undefined;
    let ended = false;
    const end = (done: boolean) => {
      if (ended) return;
      ended = true;
      clearTimeout(settling);
      clearTimeout(expiry);
      owner.#saveWatchers.delete(snapshotId);
      resolve(done);
    };
    const left = () => {
      if (settling !== undefined || ended || owner.#closed) return;
      settling = setTimeout(
        () => void owner.#passwordShownAnywhere(frame).then((shown) => end(shown === false)),
        personSaveSettleMs,
      );
    };
    const expiry = setTimeout(() => end(false), personSaveVerdictMaxMs);
    owner.#saveWatchers.set(snapshotId, { frame, left, end });
    return (signal) => {
      if (signal.aborted) end(false);
      else signal.addEventListener("abort", () => end(false), { once: true });
      return result;
    };
  }

  /** Asks whichever renderer holds the frame now; a frame keeps its id across renderers. */
  async #passwordShownAnywhere(frame: string): Promise<boolean | null> {
    const own = await this.#passwordShown(frame);
    if (own !== null) return own;
    for (const child of this.#children.values()) {
      const shown = await child.#passwordShownAnywhere(frame);
      if (shown !== null) return shown;
    }
    return null;
  }

  /** Null when the frame has no private world to ask, such as one that left this renderer. */
  async #passwordShown(frame: string): Promise<boolean | null> {
    if (this.#native) {
      const match = [...this.#native.allFrames()].findLast((entry) => entry.frameId === frame);
      if (!match) return null;
      const value = await this.#native
        .callFrame<boolean>(match.frameId, match.contextId, "passwordShown")
        .catch(() => null);
      return typeof value === "boolean" ? value : null;
    }
    const context = [...this.#contexts].findLast(([, owner]) => owner === frame)?.[0];
    if (context === undefined) return null;
    const response = await this.#cdp
      .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
        contextId: context,
        expression: "globalThis.editingOwner?.passwordShown()",
        returnByValue: true,
        silent: true,
      })
      .catch(() => null);
    const value = response?.result?.value;
    return typeof value === "boolean" ? value : null;
  }

  #personReport(payload: unknown, context: number, frame: string): boolean {
    if (!this.#person || !payload || typeof payload !== "object" || !("kind" in payload))
      return false;
    const focus = z
      .object({ kind: z.literal("person-focus"), bindingId: z.uuid().nullable() })
      .safeParse(payload);
    if (focus.success) {
      this.#person({ type: "focus", bindingId: focus.data.bindingId });
      return true;
    }
    const report = personReport.safeParse(payload);
    if (!report.success) return false;
    const { bindingId, role, slots, box, activated } = report.data;
    let entry = this.#personBindings.get(bindingId);
    if (!entry) {
      if (!activated) return true;
      this.#withdrawBindings(() => true);
      const binding: PersonFillBinding = {
        bindingId,
        frame,
        role,
        slots,
        origin: async () => {
          if (!this.#personBindings.has(bindingId)) return null;
          if (this.#native) {
            const origin = await this.#native.frameOrigin(frame).catch(() => null);
            return this.#personBindings.has(bindingId) && origin ? exactHttpsOrigin(origin) : null;
          }
          const tree = await this.#cdp
            .send<{ frameTree?: unknown }>("Page.getFrameTree")
            .catch(() => null);
          return this.#personBindings.has(bindingId)
            ? committedOrigin(tree?.frameTree, frame)
            : null;
        },
        write: async (slot, value, expectedOrigin) => {
          if (!this.#personBindings.has(bindingId) || (await binding.origin()) !== expectedOrigin)
            return false;
          if (this.#native) {
            const result = await this.#native
              .callFrame<boolean>(frame, context, "write", [bindingId, slot, value, expectedOrigin])
              .catch(() => null);
            return result === true;
          }
          const response = await this.#cdp
            .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
              contextId: context,
              expression: `globalThis.editingOwner?.write(${JSON.stringify(bindingId)},${JSON.stringify(slot)},${JSON.stringify(value)},${JSON.stringify(expectedOrigin)})`,
              returnByValue: true,
              silent: true,
            })
            .catch(() => null);
          return response?.result?.value === true;
        },
        release: () => {
          if (!this.#personBindings.delete(bindingId)) return;
          if (this.#native) {
            void this.#native
              .callFrame(frame, context, "release", [bindingId])
              .catch(() => undefined);
            return;
          }
          void this.#cdp
            .send("Runtime.evaluate", {
              contextId: context,
              expression: `globalThis.editingOwner?.release(${JSON.stringify(bindingId)})`,
              silent: true,
            })
            .catch(() => undefined);
        },
      };
      entry = { binding, context };
      this.#personBindings.set(bindingId, entry);
    }
    const anchor = Promise.all([
      this.#geometry(frame, box),
      this.#geometry(frame, { x: box.x + box.width, y: box.y + box.height, height: 0 }),
    ])
      // Corners clamp to the viewport, so a field scrolled out of view has no visible area.
      .then(([start, end]) =>
        start && end && end.x > start.x && end.y > start.y
          ? { x: start.x, y: start.y, width: end.x - start.x, height: end.y - start.y }
          : null,
      )
      .catch(() => null);
    this.#person({ type: "binding", binding: entry.binding, activated, anchor });
    return true;
  }

  async #geometry(
    frameId: string,
    caret: z.infer<typeof contextReport>["caret"],
  ): Promise<EditingContext["caret"]> {
    if (!caret) return null;
    if (this.#native) return this.#native.mapCaret(frameId, caret);
    let x = caret.x,
      y = caret.y;
    const owner =
      frameId === this.#rootFrame
        ? null
        : await this.#cdp
            .send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId })
            .catch(() => null);
    if (!owner && frameId !== this.#rootFrame) return null;
    if (owner) {
      const box = await this.#cdp.send<{ model: { content: number[] } }>("DOM.getBoxModel", {
        backendNodeId: owner.backendNodeId,
      });
      x += box.model.content[0] ?? 0;
      y += box.model.content[1] ?? 0;
    }
    if (this.#mapGeometry)
      return this.#rootFrame
        ? this.#mapGeometry(this.#rootFrame, { x, y, height: caret.height })
        : null;
    const metrics = await this.#cdp.send<{
      cssVisualViewport?: { clientWidth: number; clientHeight: number };
      visualViewport: { clientWidth: number; clientHeight: number };
    }>("Page.getLayoutMetrics");
    const viewport = metrics.cssVisualViewport ?? metrics.visualViewport;
    const clamp = (value: number) => Math.max(0, Math.min(1, value));
    return {
      x: clamp(x / viewport.clientWidth),
      y: clamp(y / viewport.clientHeight),
      height: clamp(caret.height / viewport.clientHeight),
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#cdp.guardInput === this.guardInput) delete this.#cdp.guardInput;
    this.#documentLeft();
    // The owner stops with its world below; an open key bracket ends with it.
    this.#keyBracket = null;
    this.#withdrawBindings(() => true);
    // A frame's renderer going is its document leaving it: the page's observer
    // judges what comes next. The page's own closing ends every verdict.
    const frames = new Set(this.#contexts.values());
    if (this.#root)
      for (const watcher of this.#root.#saveWatchers.values()) {
        if (frames.has(watcher.frame)) watcher.left();
      }
    else for (const watcher of this.#saveWatchers.values()) watcher.end(false);
    if (this.#native) {
      await this.#native.close().catch(() => undefined);
      this.#contexts.clear();
      return;
    }
    await Promise.all([...this.#children.values()].map((child) => child.close()));
    await this.#frames?.close();
    this.#children.clear();
    this.#cdp.off("Runtime.bindingCalled", this.#onBinding);
    this.#cdp.off("Runtime.executionContextCreated", this.#onContext);
    this.#cdp.off("Runtime.executionContextsCleared", this.#contextsCleared);
    this.#cdp.off("Runtime.executionContextDestroyed", this.#destroyed);
    this.#cdp.off("Page.frameNavigated", this.#navigated);
    this.#cdp.off("Page.frameDetached", this.#detached);
    for (const contextId of this.#contexts.keys())
      void this.#cdp
        .send("Runtime.evaluate", {
          contextId,
          expression: "globalThis.editingOwner?.stop()",
          silent: true,
        })
        .catch(() => undefined);
    if (this.#script)
      void this.#cdp
        .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: this.#script })
        .catch(() => undefined);
    void this.#cdp.send("Runtime.removeBinding", { name: this.#binding }).catch(() => undefined);
    this.#contexts.clear();
    if (!this.#mapGeometry && this.#focusEmulated) {
      this.#focusEmulated = false;
      void this.#cdp
        .send("Emulation.setFocusEmulationEnabled", { enabled: false })
        .catch(() => undefined);
    }
  }
}

function editingObserverSource(
  binding: string,
  personFill: boolean,
  personSave: boolean,
  initialRemote = true,
): string {
  return `(() => {
  if (globalThis.editingOwner) return;
  const __name = (target, value) => Object.defineProperty(target, "name", { value, configurable: true });
  const owner = (${installEditingObserver.toString()})(
    (payload) => globalThis[${JSON.stringify(binding)}](payload),
    ${JSON.stringify({ personFill, personSave, initialRemote })},
  );
  const stop = owner.stop;
  owner.stop = () => {
    stop();
    delete globalThis.editingOwner;
  };
  globalThis.editingOwner = owner;
})();`;
}
