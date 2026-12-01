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
import { FrameCdpSessions } from "./frame-cdp.js";
import type { CdpSession } from "./backend.js";

const contextReport = z.object({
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
  readonly #frames: FrameCdpSessions;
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
  readonly #saveWatchers = new Map<
    string,
    { frame: string; left: () => void; end: (done: boolean) => void }
  >();
  readonly #contexts = new Map<number, string>();
  readonly #inventory = new ExecutionContextInventory();
  #focused: { context: number; frame: string; fieldId: string; selectionRevision: number } | null =
    null;
  /**
   * Shared editing-admission state (docs/editing-admission.md): tracks the focused field identity,
   * its current context, and up to 64 earlier contexts of that same field.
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
  ) {
    this.#cdp = cdp;
    this.#mapGeometry = geometry;
    this.#person = person;
    this.#save = save;
    this.#remoteEditing = remoteEditing;
    this.#frames = new FrameCdpSessions(
      cdp,
      (session) => {
        const child = new PageEditingObserver(
          session,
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
    this.#publish = (context) => {
      if (context.contextId === this.#admission.current) this.#admission.markPublished();
      publish(context);
    };
    this.#menu = menu;
    cdp.on("Runtime.bindingCalled", this.#onBinding);
    cdp.on("Runtime.executionContextCreated", this.#onContext);
    cdp.on("Runtime.executionContextsCleared", this.#contextsCleared);
    cdp.on("Page.frameNavigated", this.#navigated);
    cdp.on("Runtime.executionContextDestroyed", this.#destroyed);
  }

  get context(): EditingContext {
    return this.#context;
  }

  async sensitive(): Promise<boolean> {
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
    await this.#frames.start();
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

  refresh(): void {
    for (const child of this.#children.values()) child.refresh();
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
    // Docs/editing-admission.md: insertions are relative (Rule 2, any context of the same field);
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
      const open = await this.#cdp
        .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
          contextId: focus.context,
          expression: "globalThis.editingOwner?.composition()",
          returnByValue: true,
          silent: true,
        })
        .catch(() => null);
      if (typeof open?.result?.value === "string" && open.result.value.length > 0) {
        this.#refusedFrom.set(producer, edit.contextId);
        return this.#stale();
      }
      this.#composer = null;
    }
    // CY3: another composer's composition is closed only for an edit the page will apply: after
    // prepare has admitted it, in the one place below. A refused edit closes and records nothing.
    const generation = this.#generation;
    const response = await this.#cdp
      .send<{
        result?: { value?: unknown; type?: string };
        exceptionDetails?: { text?: string; exception?: { className?: string } };
      }>("Runtime.evaluate", {
        contextId: focus.context,
        expression: `globalThis.editingOwner?.prepare(${JSON.stringify({ fieldId: focus.fieldId, revision: focus.selectionRevision, before: edit.before ?? "", after: edit.after ?? "", deleting: !composition && edit.text.length === 0, insertion, earlier })})`,
        returnByValue: true,
        silent: true,
      })
      .catch(() => null);
    const parsed = prepared.safeParse(response?.result?.value);
    // An insertion goes in at the caret however the page moved on meanwhile, while focus stays
    // in the same field.
    const moved = insertion
      ? this.#focused?.fieldId !== focus.fieldId || this.#focused?.context !== focus.context
      : generation !== this.#generation;
    if (!parsed.success || !parsed.data.ok || moved) {
      if (parsed.success && parsed.data.ok) await this.#finishInput(focus.context);
      if (process.env.OPENSTEER_BROWSER_DIAGNOSTICS === "1")
        console.info(
          JSON.stringify({
            editingRefusal: parsed.success
              ? (parsed.data.reason ?? "context-changed")
              : "invalid-verification",
            responseType: response?.result?.type,
            exceptionClass: response?.exceptionDetails?.exception?.className,
            transportFailed: response === null,
          }),
        );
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
      await this.#finishInput(focus.context, true);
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
      for (const execContext of this.#contexts.keys()) {
        const began = await this.#cdp
          .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
            contextId: execContext,
            expression: `globalThis.editingOwner?.beginInput(${JSON.stringify({ fieldId: null, requireCollapsed: false })})`,
            returnByValue: true,
            silent: true,
          })
          .catch(() => null);
        const parsedBegin = prepared.safeParse(began?.result?.value);
        if (!parsedBegin.success || !parsedBegin.data.ok) return false;
      }
      if (this.#focused !== null || !admitted()) return false;
      await action();
      return true;
    }
    // Another composer's composition is closed by the command's own context, not the current one.
    await this.#close(focus, contextId, producer);
    if (!admitted()) return false;
    const requireCollapsed = relative && contextId !== this.#admission.current;
    const began = await this.#cdp
      .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
        contextId: focus.context,
        expression: `globalThis.editingOwner?.beginInput(${JSON.stringify({ fieldId: focus.fieldId, requireCollapsed, ...(relative ? {} : { revision: focus.selectionRevision }) })})`,
        returnByValue: true,
        silent: true,
      })
      .catch(() => null);
    const parsedBegin = prepared.safeParse(began?.result?.value);
    if (!parsedBegin.success || !parsedBegin.data.ok) return false;
    try {
      if (!admitted()) return false;
      await action();
      return true;
    } finally {
      await this.#finishInput(focus.context);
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
    if (this.#activeChild) return this.#activeChild.#clipboard(contextId, action, options);
    const { requireNonSensitive, mutatesSelection, producer, follows } = options;
    const admitted = () =>
      this.#admission.admits(contextId, "relative") &&
      !(requireNonSensitive && this.#context.field?.sensitive) &&
      !(follows && this.#refusedFrom.get(producer) === contextId);
    if (!admitted()) return false;
    const focus = this.#focused;
    if (!focus) {
      for (const execContext of this.#contexts.keys()) {
        const response = await this.#cdp
          .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
            contextId: execContext,
            expression: `globalThis.editingOwner?.prepareClipboard(${JSON.stringify({ fieldId: null, requireNonSensitive, requireCollapsed: false })})`,
            returnByValue: true,
            silent: true,
          })
          .catch(() => null);
        const parsed = prepared.safeParse(response?.result?.value);
        if (!parsed.success || !parsed.data.ok) return false;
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
    const response = await this.#cdp
      .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
        contextId: focus.context,
        expression: `globalThis.editingOwner?.prepareClipboard(${JSON.stringify({ fieldId: focus.fieldId, requireNonSensitive, requireCollapsed })})`,
        returnByValue: true,
        silent: true,
      })
      .catch(() => null);
    const parsed = prepared.safeParse(response?.result?.value);
    const stillFocused =
      this.#focused?.fieldId === focus.fieldId &&
      this.#focused?.context === focus.context &&
      admitted();
    if (!parsed.success || !parsed.data.ok || !stillFocused) {
      if (parsed.success && parsed.data.ok) await this.#finishInput(focus.context);
      return false;
    }
    try {
      if (!requireNonSensitive && this.#refusedFrom.get(producer) === contextId)
        this.#refusedFrom.delete(producer);
      await action();
      return true;
    } finally {
      await this.#finishInput(focus.context);
    }
  }

  async input<T>(action: () => Promise<T>, producer?: string): Promise<T> {
    if (this.#activeChild) return this.#activeChild.input(action, producer);
    const focus = this.#focused;
    if (focus) await this.#close(focus, this.#context.contextId, producer);
    const context = this.#focused?.context;
    if (context === undefined) return action();
    await this.#cdp.send("Runtime.evaluate", {
      contextId: context,
      expression: "globalThis.editingOwner?.beginInput()",
      silent: true,
    });
    try {
      return await action();
    } finally {
      await this.#finishInput(context, false);
    }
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
    await this.#closeActiveComposition(producer);
    const armed: ArmedCopyContext[] = [];
    const armedKeys = new Set<string>();
    const keyFor = (observer: PageEditingObserver, contextId: number) =>
      `${observer.#world}:${contextId}`;
    const armOne = async (
      observer: PageEditingObserver,
      contextId: number,
    ): Promise<ArmedCopyContext | null> => {
      const key = keyFor(observer, contextId);
      if (armedKeys.has(key)) return null;
      armedKeys.add(key);
      const initial = await observer.#beginCopyContext(contextId, kind);
      if (!initial) return null;
      const entry: ArmedCopyContext = { observer, contextId, initial };
      armed.push(entry);
      return entry;
    };
    const disarmAll = async (): Promise<readonly CopyEnd[]> =>
      Promise.all(armed.map((entry) => entry.observer.#finishCopyContext(entry.contextId)));

    // Fast path: when a single known focused frame holds leaf focus, arm only it.
    let fastFocused: ArmedCopyContext | null = null;
    const activeTarget = this.#focusedTarget();
    if (activeTarget) fastFocused = await armOne(activeTarget.observer, activeTarget.contextId);

    if (!fastFocused || !fastFocused.initial.isLeafFocus) {
      const targets = this.#allContextTargets();
      await Promise.all(targets.map((target) => armOne(target.observer, target.contextId)));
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

  #focusedTarget(): { observer: PageEditingObserver; contextId: number } | null {
    if (this.#activeChild) return this.#activeChild.#focusedTarget();
    if (this.#focused) return { observer: this, contextId: this.#focused.context };
    return null;
  }

  #allContextTargets(): { observer: PageEditingObserver; contextId: number }[] {
    const targets: { observer: PageEditingObserver; contextId: number }[] = [];
    for (const contextId of this.#contexts.keys()) targets.push({ observer: this, contextId });
    for (const child of this.#children.values()) targets.push(...child.#allContextTargets());
    return targets;
  }

  async #beginCopyContext(contextId: number, kind: "copy" | "cut"): Promise<CopyStart | null> {
    const response = await this.#cdp
      .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
        contextId,
        expression: `globalThis.editingOwner?.beginCopy(${JSON.stringify(kind)})`,
        returnByValue: true,
        silent: true,
      })
      .catch(() => null);
    const parsed = copyStartReport.safeParse(response?.result?.value);
    return parsed.success ? parsed.data : null;
  }

  async #finishCopyContext(contextId: number): Promise<CopyEnd> {
    const response = await this.#cdp
      .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
        contextId,
        expression: "globalThis.editingOwner?.finishCopy()",
        returnByValue: true,
        silent: true,
      })
      .catch(() => null);
    const parsed = copyEndReport.safeParse(response?.result?.value ?? null);
    return parsed.success ? parsed.data : null;
  }

  async #finishInput(contextId: number, immediate = true): Promise<void> {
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
    focus: { context: number; fieldId: string },
    contextId: string,
    producer: string | undefined,
  ): Promise<void> {
    const composer = this.#composer;
    if (!composer || (composer.contextId === contextId && composer.producer === producer)) return;
    this.#composer = null;
    const response = await this.#cdp
      .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
        contextId: focus.context,
        expression: "globalThis.editingOwner?.composition()",
        returnByValue: true,
        silent: true,
      })
      .catch(() => null);
    const text = response?.result?.value;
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
      const again = await this.#cdp
        .send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
          contextId: focus.context,
          expression: `globalThis.editingOwner?.armClose(${JSON.stringify(focus.fieldId)})`,
          returnByValue: true,
          silent: true,
        })
        .catch(() => null);
      if (
        again?.result?.value !== text ||
        this.#focused?.context !== focus.context ||
        this.#generation !== generation
      )
        return;
      composer.admitted?.();
      await this.#cdp.send("Input.insertText", { text });
    }).catch(() => undefined);
  }

  #stale(): false {
    this.#generation++;
    const contextId = this.#admission.mismatch();
    this.#context = { ...this.#context, contextId };
    this.#publish(this.#context);
    this.refresh();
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
      for (const watcher of (this.#root ?? this).#saveWatchers.values())
        if (watcher.frame === frame.data.frame.id) watcher.left();
      this.#withdrawBindings((entry) => entry.binding.frame === frame.data.frame.id);
      if (this.#focused?.frame === frame.data.frame.id) this.#clear();
    }
  };
  #contextsCleared = (): void => {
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
    if (entry?.description.name === this.#world && entry.frameId)
      this.#contexts.set(entry.id, entry.frameId);
  };
  #onBinding = (value: unknown): void => {
    const parsed = bindingReport.safeParse(value);
    if (!parsed.success || parsed.data.name !== this.#binding || this.#closed) return;
    const frame = this.#contexts.get(parsed.data.executionContextId);
    if (!frame) return;
    let payload: unknown;
    try {
      payload = JSON.parse(parsed.data.payload);
    } catch {
      return;
    }
    if (this.#saveReport(payload, frame)) return;
    if (this.#personReport(payload, parsed.data.executionContextId, frame)) return;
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
    if (!fieldId || !field) {
      if (this.#focused?.context === parsed.data.executionContextId) this.#clear();
      return;
    }
    const childWasActive = this.#activeChild !== null;
    this.#activeChild = null;
    if (childWasActive) this.#admission.reset();
    const contentChanged =
      this.#focused?.context === parsed.data.executionContextId &&
      this.#focused?.fieldId === fieldId &&
      this.#focused?.selectionRevision !== selectionRevision;
    const changed =
      this.#admission.observe(
        {
          id: `${parsed.data.executionContextId}:${fieldId}`,
          kind: field.kind,
          sensitive: field.sensitive,
          editable: true,
        },
        contentChanged,
      ) || childWasActive;
    if (changed) this.#generation++;
    this.#focused = { context: parsed.data.executionContextId, frame, fieldId, selectionRevision };
    const contextId = this.#admission.current;
    this.#context = { contextId, field, caret: this.#context.caret };
    // Resolve frame ownership through CDP, including cross-origin frames; the
    // private world's payload contains only geometry and field facts.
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
  };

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
    this.#withdrawBindings(() => true);
    // A frame's renderer going is its document leaving it: the page's observer
    // judges what comes next. The page's own closing ends every verdict.
    const frames = new Set(this.#contexts.values());
    if (this.#root)
      for (const watcher of this.#root.#saveWatchers.values()) {
        if (frames.has(watcher.frame)) watcher.left();
      }
    else for (const watcher of this.#saveWatchers.values()) watcher.end(false);
    await Promise.all([...this.#children.values()].map((child) => child.close()));
    await this.#frames.close();
    this.#children.clear();
    this.#cdp.off("Runtime.bindingCalled", this.#onBinding);
    this.#cdp.off("Runtime.executionContextCreated", this.#onContext);
    this.#cdp.off("Runtime.executionContextsCleared", this.#contextsCleared);
    this.#cdp.off("Runtime.executionContextDestroyed", this.#destroyed);
    this.#cdp.off("Page.frameNavigated", this.#navigated);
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
  const listeners = [],
    ids = new WeakMap();
  const mirrorStyleProps = [
    "direction", "box-sizing", "font-family", "font-size", "font-style",
    "font-variant", "font-weight", "font-stretch", "letter-spacing", "line-height",
    "tab-size", "text-align", "text-indent", "text-rendering", "text-transform",
    "word-spacing", "word-break", "overflow-wrap", "writing-mode",
    "border-top-width", "border-right-width", "border-bottom-width", "border-left-width",
    "padding-top", "padding-right", "padding-bottom", "padding-left",
  ];
  let next = 0,
    scheduled = 0,
    remote = ${initialRemote ? "true" : "false"},
    last = null,
    anchor = null,
    selectionRevision = 0,
    ownInput = 0,
    mirror = null,
    mirrorPrefix = null,
    mirrorSuffix = null,
    mirrorMarker = null,
    mirrorStyledEl = null,
    mirrorStyledSize = "",
    lastCaretEl = null,
    lastCaretKey = "",
    lastCaretRect = null,
    lastPersonKey = "",
    observedEditContext = null,
    stopEditContext = () => {},
    // The field composing, by its own composition events: the element and the marked text.
    composing = null;
  const on = (target, type, fn, options = true) => {
    target.addEventListener(type, fn, options);
    listeners.push(() => target.removeEventListener(type, fn, options));
  };
  const active = () => {
    let element = document.activeElement;
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    return element;
  };
  const identity = (element) => {
    if (!ids.has(element)) ids.set(element, String(++next));
    return ids.get(element);
  };
  // CY1: a field is the same field only while it is the same element of the same kind: its
  // mechanism, its type, whether it is sensitive, whether it can be edited. An <input> reused for
  // a password after a username is another field: a new context, nothing earlier carried.
  const fieldKey = (element) =>
    [
      identity(element),
      mechanism(element) ?? "",
      element.type ?? "",
      element.type === "password" ||
        /(?:^|\\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc)(?:$|\\s)/.test(
          element.autocomplete ?? "",
        ),
      Boolean(element.readOnly || element.disabled),
    ].join(":");
  const mechanism = (element) =>
    element?.editContext
      ? "editcontext"
      : element instanceof HTMLTextAreaElement ||
          (element instanceof HTMLInputElement &&
            /^(text|search|url|tel|email|password|number)$/i.test(element.type))
        ? "control"
        : element?.isContentEditable
          ? "rich"
          : null;
  const root = (element) => {
    let result = element;
    while (result.parentElement?.isContentEditable) result = result.parentElement;
    return result;
  };
  const selection = (element) => {
    const scope = element.getRootNode();
    return scope.getSelection?.() ?? document.getSelection();
  };
  const selectionAnchor = () => {
    const element = active(), kind = mechanism(element);
    if (!kind) return [element];
    if (kind === "control") return [element, element.selectionStart, element.selectionEnd, element.selectionDirection];
    if (kind === "editcontext") return [element, element.editContext, element.editContext.selectionStart, element.editContext.selectionEnd];
    const s = selection(element);
    return [element, s?.anchorNode, s?.anchorOffset, s?.focusNode, s?.focusOffset];
  };
  const syncSelection = () => {
    if (ownInput) return;
    const current = selectionAnchor();
    if (anchor && (anchor.length !== current.length || anchor.some((value, index) => value !== current[index]))) selectionRevision++;
    anchor = current;
  };
  const isCollapsedSelection = (element, kind) => {
    if (kind === "control" || kind === "editcontext") {
      const model = kind === "control" ? element : element.editContext;
      const start = model.selectionStart, end = model.selectionEnd;
      return start !== null && end !== null && start === end;
    }
    const s = selection(element);
    return !!(s?.rangeCount && s.isCollapsed);
  };
  const beginInput = (request) => {
    if (request) {
      const element = active(), kind = mechanism(element);
      if (request.fieldId === null) {
        if (document.hasFocus() && kind && !element.disabled && !element.readOnly)
          return { ok: false, reason: "focus-changed" };
        return { ok: true };
      }
      if (!kind || !document.hasFocus() || element.disabled || element.readOnly || fieldKey(element) !== request.fieldId)
        return { ok: false, reason: "focus-changed" };
      syncSelection();
      if (request.revision !== undefined && selectionRevision !== request.revision)
        return { ok: false, reason: "selection-changed" };
      if (request.requireCollapsed && !isCollapsedSelection(element, kind))
        return { ok: false, reason: "selection-not-collapsed" };
    } else {
      syncSelection();
    }
    ownInput++;
    return { ok: true };
  };
  const finishInput = (immediate = true) => {
    closeGuard = null;
    anchor = selectionAnchor();
    ownInput = Math.max(0, ownInput - 1);
    if (immediate) publish();
    else schedule();
  };
  // CY3: the close's guard, armed by its re-read: the insertion that follows is cancelled at its
  // beforeinput when focus has left the field or its composition ended meanwhile.
  let closeGuard = null;
  const accept = (result = {ok:true}) => {ownInput++;return result;};
  const rect = (range) => {
    const boxes = range.getClientRects();
    return boxes[boxes.length - 1] ?? range.getBoundingClientRect();
  };
  const caretRect = (element, kind) => {
    if (kind === "editcontext") {
      const ec = element.editContext;
      const boxes = ec.characterBounds();
      const box = boxes[ec.selectionEnd - ec.characterBoundsRangeStart - 1];
      return box ? { x: box.right, y: box.y, height: box.height } : null;
    }
    if (kind === "rich") {
      const s = selection(element);
      if (!s?.rangeCount) return null;
      const r = s.getRangeAt(0).cloneRange();
      r.collapse(false);
      return rect(r);
    }
    const position = element.selectionEnd;
    if (position === null) return null;
    const style = getComputedStyle(element);
    const properties = mirrorStyleProps.map(name => [name, style.getPropertyValue(name)]);
    const styleKey = element.tagName + "|" + properties.map(([, propValue]) => propValue).join("|");
    const box = element.getBoundingClientRect();
    const value = element.value;
    const cacheKey = position + "|" + element.scrollLeft + "|" + element.scrollTop + "|" +
      box.left + "|" + box.top + "|" + box.width + "|" + box.height + "|" + styleKey + "|" + value;
    if (lastCaretEl === element && lastCaretKey === cacheKey && lastCaretRect) return lastCaretRect;
    // Removing even an unrelated node closes Blink's native typing command.
    // Keep the measurement tree and update CharacterData without replacing nodes.
    if (!mirror) {
      mirror = document.createElement("div");
      mirrorPrefix = document.createTextNode("");
      mirrorSuffix = document.createTextNode("");
      mirrorMarker = document.createElement("span");
      mirrorMarker.textContent = "​";
      mirror.append(mirrorPrefix, mirrorMarker, mirrorSuffix);
    }
    if (mirrorStyledEl !== element || mirrorStyledSize !== styleKey) {
      // Write only the 27 text-layout properties (vs ~380 computed styles) when field/styles change.
      for (const [name, propValue] of properties) mirror.style.setProperty(name, propValue);
      Object.assign(mirror.style, {
        position: "fixed",
        visibility: "hidden",
        pointerEvents: "none",
        boxSizing: "border-box",
        margin: "0",
        whiteSpace: element.tagName === "TEXTAREA" ? "pre-wrap" : "pre",
        overflow: "hidden",
      });
      mirrorStyledEl = element;
      mirrorStyledSize = styleKey;
    }
    mirror.style.left = box.left + "px";
    mirror.style.top = box.top + "px";
    mirror.style.width = box.width + "px";
    mirror.style.height = box.height + "px";
    const prefix = value.slice(0, position), suffix = value.slice(position);
    if (mirrorPrefix.data !== prefix) mirrorPrefix.data = prefix;
    if (mirrorSuffix.data !== suffix) mirrorSuffix.data = suffix;
    if (!mirror.isConnected) document.documentElement.append(mirror);
    mirror.scrollLeft = element.scrollLeft;
    mirror.scrollTop = element.scrollTop;
    const result = mirrorMarker.getBoundingClientRect();
    if (mirrorPrefix.data) mirrorPrefix.data = "";
    if (mirrorSuffix.data) mirrorSuffix.data = "";
    lastCaretEl = element;
    lastCaretKey = cacheKey;
    lastCaretRect = result ? { x: result.x, y: result.y, height: result.height } : null;
    return lastCaretRect;
  };
  const personBindings = new Map(),
    inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  let personBinding = null;
  const writable = (element) => {
    if (!(element instanceof HTMLInputElement) || element.ownerDocument !== document ||
        !element.isConnected || element.matches(":disabled") || element.readOnly || element.type === "hidden") return false;
    const style = getComputedStyle(element), box = element.getBoundingClientRect();
    return style.visibility === "visible" && style.display !== "none" && box.width > 0 && box.height > 0;
  };
  const codeGroup = (element) => {
    if (!element.parentElement) return null;
    const children = Array.from(element.parentElement.children), index = children.indexOf(element);
    const digit = (node) => writable(node) && /^(text|tel|number|password)$/.test(node.type) && node.maxLength === 1;
    if (!digit(element)) return null;
    let start = index, end = index;
    while (start > 0 && digit(children[start - 1])) start--;
    while (end + 1 < children.length && digit(children[end + 1])) end++;
    return end - start + 1 >= 4 && end - start + 1 <= 8 ? children.slice(start, end + 1) : null;
  };
  const loginRole = (element) => {
    if (!writable(element)) return null;
    const autocomplete = (element.autocomplete || "").toLowerCase().split(/\\s+/);
    if (autocomplete.includes("new-password")) return null;
    if (autocomplete.includes("one-time-code") ||
        (/^(text|tel|number)$/.test(element.type) && /otp|totp|2fa|mfa|one.?time|verification|security.?code|auth.?code|passcode/i.test(
          [element.name, element.id, element.autocomplete, element.getAttribute("aria-label"), element.placeholder].join(" "))) || codeGroup(element)) return "code";
    if (element.type === "password") return "password";
    if (autocomplete.includes("username") || autocomplete.includes("email") || element.type === "email" ||
        (/^(text|tel)$/.test(element.type) && /user|email|login|account|identifier/i.test(element.name + " " + element.id))) return "username";
    return null;
  };
  const release = (id) => {
    personBindings.delete(id);
    if (personBinding === id) {
      personBinding = null;
      lastPersonKey = "";
    }
  };
  const publishPerson = (activated = false) => {
    const bound = personBindings.get(personBinding), target = bound?.target.deref();
    if (!bound) return;
    if (!writable(target) || bound.document.deref() !== document) {
      release(personBinding);
      globalThis[${JSON.stringify(binding)}](JSON.stringify({kind:"person-focus",bindingId:null}));
      return;
    }
    const box = target.getBoundingClientRect();
    const key = personBinding + "|" + box.x + "|" + box.y + "|" + box.width + "|" + box.height;
    if (!activated && key === lastPersonKey) return;
    lastPersonKey = key;
    globalThis[${JSON.stringify(binding)}](JSON.stringify({kind:"person-fill",bindingId:personBinding,role:bound.role,activated,
      box:{x:box.x,y:box.y,width:box.width,height:box.height},slots:{partner:!!bound.partner,group:!!bound.group}}));
  };
  const activatePerson = (element) => {
    const role = loginRole(element);
    if (!role) return;
    if (personBinding) release(personBinding);
    const inputs = element.form ? Array.from(element.form.elements).filter(input => input instanceof HTMLInputElement)
      : Array.from(element.getRootNode().querySelectorAll("input"));
    const index = inputs.indexOf(element), candidates = inputs;
    const partner = role === "username" ? candidates.find(input => inputs.indexOf(input) > index && loginRole(input) === "password")
      : role === "password" ? candidates.findLast(input => inputs.indexOf(input) < index && loginRole(input) === "username") : null;
    const group = role === "code" ? codeGroup(element) : null;
    personBinding = crypto.randomUUID();
    personBindings.set(personBinding, {document:new WeakRef(document),target:new WeakRef(element),role,
      partner:partner ? new WeakRef(partner) : null,group:group?.map(input => new WeakRef(input))});
    publishPerson(true);
  };
  const write = (id, slot, value, expectedOrigin) => {
    const bound = personBindings.get(id);
    const valid = (element) => bound?.document.deref() === document && location.origin === expectedOrigin && writable(element);
    if (!bound || !valid(bound.target.deref())) return false;
    const elements = slot === "group" ? bound.group?.map(input => input.deref())
      : slot === "target" ? [bound.target.deref()] : slot === "partner" && bound.partner ? [bound.partner.deref()] : null;
    if (!elements || (slot === "group" && value.length !== elements.length) || !elements.every(valid)) return false;
    for (let index = 0; index < elements.length; index++) {
      const element = elements[index];
      if (!personBindings.has(id) || !valid(element)) return false;
      inputSetter.call(element, slot === "group" ? value[index] : value);
      element.dispatchEvent(new Event("input", {bubbles:true,composed:true}));
      element.dispatchEvent(new Event("change", {bubbles:true,composed:true}));
    }
    return true;
  };
  if (${personFill}) {
    on(document, "pointerdown", event => {
      if (event.isTrusted) activatePerson(event.composedPath().find(node => node instanceof HTMLInputElement));
    });
    on(document, "keydown", event => {
      if (event.isTrusted && event.key === "ArrowDown") activatePerson(active());
    });
    // Focus moving among the bound fields keeps the binding: code widgets advance
    // to the next box as each digit is written.
    on(document, "focusin", () => {
      const bound = personBindings.get(personBinding);
      const fields = bound ? [bound.target, bound.partner, ...(bound.group ?? [])] : [];
      if (!fields.some(field => field?.deref() === active())) {
        if (personBinding) release(personBinding);
        globalThis[${JSON.stringify(binding)}](JSON.stringify({kind:"person-focus",bindingId:null}));
      }
    });
  }
  // Every password field this document shows, open shadow roots included.
  const passwordShown = (root = document) =>
    Array.from(root.querySelectorAll('input[type="password"]')).some(writable) ||
    Array.from(root.querySelectorAll("*")).some(element => element.shadowRoot && passwordShown(element.shadowRoot));
  // Held weakly, so a field the page drops takes the typed value with it.
  let saveFields = new WeakMap();
  const pendingSaves = new Map();
  let saveWatch = null, lastAttempt = null;
  if (${personSave}) {
    const report = (message) => globalThis[${JSON.stringify(binding)}](JSON.stringify(message));
    const eventTarget = (event) => event.composedPath()[0];
    // Never offered: codes, cards and PINs, whatever the page calls the field.
    const saveExcluded = (element) => {
      const autocomplete = (element.getAttribute("autocomplete") || "").toLowerCase().split(/\\s+/);
      return autocomplete.includes("one-time-code") || autocomplete.some(token => token.startsWith("cc-")) ||
        !!codeGroup(element) ||
        /otp|totp|2fa|mfa|one.?time|verification|security.?code|auth.?code|passcode|\\bpin\\b|pin.?code|cvv|cvc|csc|card/i.test(
          [element.name, element.id, element.getAttribute("aria-label"), element.placeholder].join(" "));
    };
    // A field counts only from a trusted edit into it while empty; a script's
    // edit taints it, and a later value the person did not type never matches.
    on(document, "beforeinput", event => {
      const element = eventTarget(event);
      if (!(element instanceof HTMLInputElement)) return;
      const field = saveFields.get(element);
      if (!event.isTrusted) {
        if (field) field.tainted = true;
        return;
      }
      if (!field && element.type === "password" && element.value === "" && !saveExcluded(element))
        saveFields.set(element, { id: crypto.randomUUID(), value: "", edits: 0, tainted: false });
    });
    on(document, "input", event => {
      const element = eventTarget(event);
      const field = element instanceof HTMLInputElement ? saveFields.get(element) : undefined;
      if (!field) return;
      if (!event.isTrusted) {
        field.tainted = true;
        return;
      }
      field.value = element.value;
      field.edits++;
      report({ kind: "person-save-edit", fieldId: field.id, at: Date.now() });
    });
    const watchSaves = (roots) => {
      saveWatch ??= new MutationObserver(() => {
        for (const [snapshotId, fields] of pendingSaves) {
          if (fields.some(field => writable(field.deref()))) continue;
          pendingSaves.delete(snapshotId);
          report({ kind: "person-save-gone", snapshotId });
        }
        if (!pendingSaves.size) {
          saveWatch?.disconnect();
          saveWatch = null;
        }
      });
      for (const root of roots)
        saveWatch.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "class", "hidden"] });
    };
    const takeSave = (node) => {
      if (!(node instanceof Node)) return;
      const scope = node.form ?? (node instanceof Element ? node.closest("form") : null) ?? node.getRootNode();
      if (!scope?.querySelectorAll) return;
      const inputs = Array.from(scope.querySelectorAll("input"));
      // One password, or a new one and its confirmation; a change of password is not offered.
      const filled = inputs.filter(input => (input.type === "password" || saveFields.has(input)) && writable(input) && input.value !== "");
      if (!filled.length || filled.length > 2 || (filled.length === 2 && filled[0].value !== filled[1].value)) return;
      if (!filled.every(input => {
        const field = saveFields.get(input);
        return field && !field.tainted && field.value === input.value && !saveExcluded(input);
      })) return;
      const usable = (input) => /^(text|email|tel|hidden)$/.test(input.type) && input.value !== "" && !saveFields.has(input) && !saveExcluded(input);
      const hinted = inputs.find(input => usable(input) && /(^|\\s)(username|email)(\\s|$)/i.test(input.getAttribute("autocomplete") || ""));
      const typed = inputs.filter(input => usable(input) && input.type !== "hidden" && writable(input) &&
        input.compareDocumentPosition(filled[0]) & Node.DOCUMENT_POSITION_FOLLOWING).pop();
      const username = (hinted ?? typed)?.value;
      const password = filled[0].value;
      if (!username) return;
      const fieldIds = filled.map(input => saveFields.get(input).id);
      // One attempt sends once, however many submit signals it raises; a new
      // edit or a corrected username is a new attempt. Nothing secret is kept.
      const attempt = JSON.stringify([...filled.map(input => [saveFields.get(input).id, saveFields.get(input).edits]), username]);
      if (attempt === lastAttempt) return;
      lastAttempt = attempt;
      const snapshotId = crypto.randomUUID();
      // The document's effective origin, read before it can navigate: "null" for
      // a sandboxed frame, the creator's for about:blank and srcdoc.
      report({ kind: "person-save", snapshotId, fieldIds, username, password, origin: globalThis.origin });
      pendingSaves.set(snapshotId, filled.map(input => new WeakRef(input)));
      setTimeout(() => pendingSaves.delete(snapshotId), 30000);
      watchSaves(new Set([document, ...filled.map(input => input.getRootNode())]));
    };
    on(document, "submit", event => takeSave(eventTarget(event)));
    on(document, "keydown", event => {
      if (event.isTrusted && event.key === "Enter") takeSave(eventTarget(event));
    });
    on(document, "click", event => {
      if (!event.isTrusted) return;
      const button = event.composedPath().find(node => node instanceof Element &&
        (node.closest("form")
          ? node.matches('button:not([type="button"]):not([type="reset"]), input[type="submit"], input[type="image"]')
          : node.matches('button:not([type="reset"]), input[type="submit"], input[type="image"], [role="button"]')));
      if (button) takeSave(button);
    });
  }
  let blurTimer = 0;
  const publish = () => {
    publishPerson();
    if (scheduled) cancelAnimationFrame(scheduled);
    scheduled = 0;
    if (blurTimer) clearTimeout(blurTimer);
    blurTimer = 0;
    if (!remote) return;
    syncSelection();
    const element = active(),
      kind = mechanism(element);
    if (!document.hasFocus() || !kind || element.disabled || element.readOnly) {
      const message = JSON.stringify({ fieldId: null, field: null, caret: null });
      if (last !== message) {
        last = message;
        globalThis[${JSON.stringify(binding)}](message);
      }
      return;
    }
    if (observedEditContext !== element.editContext) {
      stopEditContext();
      observedEditContext = element.editContext;
      if (observedEditContext) {
        const context = observedEditContext,
          events = [
            "textupdate",
            "textformatupdate",
            "characterboundsupdate",
            "compositionstart",
            "compositionend",
          ];
        const track = (event) => {
          if (event.type === "compositionstart") composing = { element, text: "" };
          if (event.type === "compositionend") composing = null;
          // CZ10: what an EditContext's own events left, as an input's do for the other editors.
          if (event.type === "compositionstart" || (event.type === "textupdate" && event.isTrusted))
            composedText = context.text;
          if (event.type === "compositionend") composedText = null;
          // During a composition each textupdate replaces the composition with its text.
          if (event.type === "textupdate" && composing?.element === element) composing.text = event.text;
        };
        for (const event of events) {
          context.addEventListener(event, schedule);
          context.addEventListener(event, track);
        }
        stopEditContext = () => {
          for (const event of events) {
            context.removeEventListener(event, schedule);
            context.removeEventListener(event, track);
          }
        };
      } else stopEditContext = () => {};
    }
    const field = {
      kind: kind === "control" ? "text" : "rich",
      multiline: kind !== "control" || element.tagName === "TEXTAREA",
      sensitive:
        element.type === "password" ||
        /(?:^|\\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc)(?:$|\\s)/.test(
          element.autocomplete ?? "",
        ),
    };
    for (const [attribute, property, allowed] of [
      [
        "inputmode",
        "inputMode",
        ["text", "decimal", "numeric", "tel", "search", "email", "url", "none"],
      ],
      [
        "enterkeyhint",
        "enterKeyHint",
        ["enter", "done", "go", "next", "previous", "search", "send"],
      ],
      [
        "autocapitalize",
        "autocapitalize",
        ["off", "none", "on", "sentences", "words", "characters"],
      ],
    ]) {
      const value = element.getAttribute(attribute);
      if (allowed.includes(value)) field[property] = value;
    }
    if (!field.inputMode && element instanceof HTMLInputElement) {
      const modes = { email: "email", url: "url", tel: "tel", search: "search", number: "decimal" };
      if (modes[element.type]) field.inputMode = modes[element.type];
    }
    let caret = null;
    try {
      const r = caretRect(element, kind);
      if (r && Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.height))
        caret = { x: r.x, y: r.y, height: r.height };
    } catch {}
    const message = JSON.stringify({ fieldId: fieldKey(element), selectionRevision, field, caret });
    if (message !== last) {
      last = message;
      globalThis[${JSON.stringify(binding)}](message);
    }
    if (kind === "editcontext" && !scheduled) scheduled = requestAnimationFrame(publish);
  };
  const schedule = () => {
    if (!scheduled) scheduled = requestAnimationFrame(publish);
  };
  const prepare = (request) => {
    const element = active(),
      kind = mechanism(element);
    if (!kind || !document.hasFocus() || fieldKey(element) !== request.fieldId)
      return { ok: false, reason: "focus-changed" };
    syncSelection();
    // An insertion goes in at the caret as it is now, whatever the page did since — except under an
    // earlier context where the live selection is non-collapsed (P3/S1).
    if (!request.insertion && selectionRevision !== request.revision) return {ok:false,reason:"selection-changed"};
    if (request.insertion && request.earlier && !isCollapsedSelection(element, kind))
      return { ok: false, reason: "selection-not-collapsed" };
    rewritten();
    if (composing && composing.element === element) return accept({ ok: true, composing: true });
    const before = request.before,
      after = request.after,
      rangeEdit = !!(before.length || after.length);
    if (kind === "control" || kind === "editcontext") {
      const model = kind === "control" ? element : element.editContext;
      const value = kind === "control" ? model.value : model.text;
      const start = model.selectionStart,
        end = model.selectionEnd;
      if (start === null || end === null)
        return rangeEdit ? {ok:false,reason:"range-unavailable"} : accept();
      if (
        rangeEdit &&
        (start !== end ||
          start < before.length ||
          value.slice(start - before.length, start) !== before ||
          value.slice(end, end + after.length) !== after)
      )
        return { ok: false, reason: "range-mismatch" };
      if (kind === "editcontext" && request.deleting && rangeEdit) {
        model.updateSelection(start - before.length, end + after.length);
        return accept();
      }
      if (kind === "editcontext")
        return accept({
          ok: true,
          replacementStart: start - before.length,
          replacementEnd: end + after.length,
        });
      if (rangeEdit) element.setSelectionRange(start - before.length, end + after.length);
      return accept();
    }
    const s = selection(element);
    if (!s?.rangeCount) return { ok: false };
    const current = s.getRangeAt(0),
      container = root(element);
    if (
      !container.contains(current.startContainer) ||
      !container.contains(current.endContainer) ||
      (rangeEdit && !s.isCollapsed)
    )
      return { ok: false };
    if (!rangeEdit) return accept();
    const prefix = document.createRange();
    prefix.selectNodeContents(container);
    prefix.setEnd(current.startContainer, current.startOffset);
    const start = prefix.toString().length;
    const text = container.textContent;
    if (
      start < before.length ||
      text.slice(start - before.length, start) !== before ||
      text.slice(start, start + after.length) !== after
    )
      return { ok: false };
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let node,
      offset = 0,
      from = null,
      to = null;
    while ((node = walker.nextNode())) {
      const end = offset + node.length;
      if (!from && start - before.length <= end) from = [node, start - before.length - offset];
      if (start + after.length <= end) {
        to = [node, start + after.length - offset];
        break;
      }
      offset = end;
    }
    if (!from || !to) return { ok: false };
    const replacement = document.createRange();
    replacement.setStart(...from);
    replacement.setEnd(...to);
    s.removeAllRanges();
    s.addRange(replacement);
    return accept();
  };
  for (const event of [
    "focusin",
    "selectionchange",
    "input",
    "compositionupdate",
    "scroll",
    "resize",
  ])
    on(event === "resize" ? window : document, event, () => {syncSelection();schedule();});
  on(document, "compositionstart", () => {
    composing = { element: active(), text: "" };
  });
  on(document, "compositionupdate", (event) => {
    if (composing) composing.text = event.data ?? "";
  });
  on(document, "compositionend", () => {
    if (closeGuard) closeGuard.ended = true;
    composing = null;
    if (!ownInput) selectionRevision++;
    schedule();
  });
  // CY4: Blink ends a composition without a compositionend when the page rewrites the field's
  // value under it (a mask): its text then is not what the composition's last input left, and
  // the field composes no more.
  let composedText = null;
  const fieldText = (element) => {
    const kind = mechanism(element);
    return kind === "control" ? element.value : kind === "editcontext" ? element.editContext.text : element.textContent;
  };
  on(document, "compositionstart", () => {composedText = fieldText(active());});
  // CZ10: the browser's own input only: a page's synthetic input event says nothing of it.
  on(document, "input", (event) => {if (composing && event.isTrusted) composedText = fieldText(composing.element);});
  on(document, "compositionend", () => {composedText = null;});
  /** Read wherever the script asks whether the field composes: no event says it. */
  const rewritten = () => {
    if (composing && composedText !== null && fieldText(composing.element) !== composedText) {
      composing = null;
      composedText = null;
    }
  };
  // The close's guard (CY3) sees the first beforeinput after it was armed: the close's own.
  on(window, "beforeinput", (event) => {
    const guard = closeGuard;
    if (!guard) return;
    closeGuard = null;
    if (active() !== guard.element || guard.ended) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  });
  on(document, "focusout", () => {
    last = null;
    // W4: during focusout activeElement is transiently document.body before focusin runs on the
    // next field; deferring to a 0ms macrotask lets SetFocusedElement finish so switching fields
    // publishes the new field directly with no transient field: null.
    if (!blurTimer) blurTimer = setTimeout(publish, 0);
  });
  // Target-phase only: capture-phase blur on window intercepts every element's blur while
  // activeElement is transiently document.body during a field-to-field focus switch.
  on(
    window,
    "blur",
    () => {
      last = null;
      publish();
    },
    false,
  );
  const resize = new ResizeObserver(schedule);
  if (document.documentElement) resize.observe(document.documentElement);
  else
    on(document, "DOMContentLoaded", () => {
      resize.observe(document.documentElement);
      schedule();
    });
  if (visualViewport) {
    on(visualViewport, "resize", schedule);
    on(visualViewport, "scroll", schedule);
  }
  const isSensitive = (element) =>
    element?.type === "password" ||
    /(?:current-password|new-password|one-time-code|cc-number|cc-csc)/.test(
      element?.autocomplete ?? "",
    );
  const deepActive = (rootDoc = document) => {
    let doc = rootDoc,
      element = doc.activeElement;
    while (element) {
      while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
      if (element?.tagName === "IFRAME") {
        try {
          const nextDoc = element.contentDocument;
          if (nextDoc && nextDoc !== doc) {
            doc = nextDoc;
            element = doc.activeElement;
            continue;
          }
        } catch {}
      }
      break;
    }
    return { doc, element };
  };
  const sensitive = () => {
    const { doc, element } = deepActive(document);
    return doc.hasFocus() && isSensitive(element);
  };
  const readSelection = (hintElement) => {
    const { doc, element: focused } = deepActive(document);
    const element = hintElement ?? focused;
    const hasFocus = doc.hasFocus();
    const isLeafFocus = hasFocus && focused?.tagName !== "IFRAME";
    if (isSensitive(focused) || (hintElement && isSensitive(hintElement)))
      return { sensitive: true, text: "", hasFocus, isLeafFocus };
    if (element?.editContext) {
      const ec = element.editContext;
      const start = Math.min(ec.selectionStart, ec.selectionEnd);
      const end = Math.max(ec.selectionStart, ec.selectionEnd);
      if (end > start)
        return { sensitive: false, text: ec.text.slice(start, end), hasFocus, isLeafFocus };
    }
    if (element && (element.tagName === "INPUT" || element.tagName === "TEXTAREA")) {
      const start = element.selectionStart,
        end = element.selectionEnd;
      if (typeof start === "number" && typeof end === "number" && end > start)
        return { sensitive: false, text: element.value.slice(start, end), hasFocus, isLeafFocus };
    }
    const targetDoc = element?.ownerDocument ?? doc;
    const roots = [];
    for (let node = element; node; ) {
      const rootNode = node.getRootNode?.();
      if (rootNode && rootNode !== targetDoc && typeof rootNode.getSelection === "function") {
        roots.push(rootNode);
        node = rootNode.host;
      } else break;
    }
    for (const rootNode of roots) {
      const s = rootNode.getSelection();
      const text = s ? String(s) : "";
      if (text) return { sensitive: false, text, hasFocus, isLeafFocus };
    }
    const s = targetDoc.getSelection();
    const text = s ? String(s) : "";
    if (text) return { sensitive: false, text, hasFocus, isLeafFocus };
    if (s && typeof s.getComposedRanges === "function" && roots.length) {
      try {
        const ranges = s.getComposedRanges({ shadowRoots: roots });
        if (ranges.length && !ranges[0].collapsed) {
          const range = targetDoc.createRange();
          range.setStart(ranges[0].startContainer, ranges[0].startOffset);
          range.setEnd(ranges[0].endContainer, ranges[0].endOffset);
          const composed = range.toString();
          if (composed) return { sensitive: false, text: composed, hasFocus, isLeafFocus };
        }
      } catch {}
    }
    return { sensitive: false, text: "", hasFocus, isLeafFocus };
  };
  let stopCopy = null,
    copyCapture = null;
  const clearCopy = () => {
    if (stopCopy) {
      stopCopy();
      stopCopy = null;
    }
  };
  const beginCopy = (kind) => {
    clearCopy();
    beginInput();
    const initial = readSelection();
    if (initial.sensitive) {
      copyCapture = { sensitive: true, defaultPrevented: false, hasPlainText: false, text: "" };
      return initial;
    }
    copyCapture = null;
    const { doc } = deepActive(document);
    const targets =
      doc.defaultView && doc.defaultView !== window ? [window, doc.defaultView] : [window];
    const onCopy = (event) => {
      if (!event.isTrusted) return;
      const current = deepActive(event.target?.ownerDocument ?? document);
      if (isSensitive(current.element)) {
        copyCapture = { sensitive: true, defaultPrevented: true, hasPlainText: false, text: "" };
        return;
      }
      const data = event.clipboardData;
      const hasPlainText = !!(data && Array.from(data.types ?? []).includes("text/plain"));
      const text = event.defaultPrevented && hasPlainText ? data.getData("text/plain") : "";
      copyCapture = {
        sensitive: false,
        defaultPrevented: event.defaultPrevented,
        hasPlainText,
        text,
      };
    };
    for (const target of targets) target.addEventListener(kind, onCopy, false);
    stopCopy = () => {
      for (const target of targets) target.removeEventListener(kind, onCopy, false);
    };
    return initial;
  };
  const finishCopy = () => {
    clearCopy();
    const captured = copyCapture;
    copyCapture = null;
    finishInput(false);
    return captured;
  };
  on(document, "contextmenu", (event) => {
    if (!event.isTrusted) return;
    const xlinkNs = "http://www.w3.org/1999/xlink";
    const path = event.composedPath(),
      element = path.find((node) => node instanceof HTMLElement),
      link = path.find(
        (node) =>
          node instanceof Element &&
          (node.matches("a[href],area[href]") ||
            (node.localName === "a" &&
              (node.hasAttributeNS(xlinkNs, "href") || node.hasAttribute("xlink:href")))),
      );
    let linkUrl;
    try {
      const href = link
        ? (link.getAttribute("href") ??
          link.getAttributeNS(xlinkNs, "href") ??
          link.getAttribute("xlink:href"))
        : null;
      if (link && href !== null) linkUrl = new URL(href, link.baseURI).href;
    } catch {}
    const selected = !isSensitive(element) ? readSelection(element) : null;
    const facts = {
      kind: "menu",
      x: event.clientX,
      y: event.clientY,
      editable: !!mechanism(element) && !element.disabled && !element.readOnly,
      selection: Boolean(selected && !selected.sensitive && selected.text),
      ...(linkUrl && linkUrl.length <= 16384 ? { linkUrl } : {}),
    };
    // Chromium checkpoints microtasks between listeners; wait for the whole dispatch.
    setTimeout(() => {
      if (!event.defaultPrevented) globalThis[${JSON.stringify(binding)}](JSON.stringify(facts));
    }, 0);
  });
  const prepareClipboard = (request) => {
    const element = active(),
      kind = mechanism(element);
    if (request.fieldId !== null) {
      if (
        !kind ||
        !document.hasFocus() ||
        element.disabled ||
        element.readOnly ||
        fieldKey(element) !== request.fieldId
      )
        return { ok: false, reason: "focus-changed" };
      if (request.requireNonSensitive && isSensitive(element))
        return { ok: false, reason: "sensitive" };
      if (request.requireCollapsed && !isCollapsedSelection(element, kind))
        return { ok: false, reason: "selection-not-collapsed" };
      syncSelection();
      ownInput++;
      return { ok: true };
    }
    if (document.hasFocus() && kind && !element.disabled && !element.readOnly)
      return { ok: false, reason: "focus-changed" };
    if (request.requireNonSensitive && sensitive()) return { ok: false, reason: "sensitive" };
    return { ok: true };
  };
  globalThis.editingOwner = {
    sensitive,
    release,
    write,
    passwordShown,
    beginInput,
    finishInput,
    beginCopy,
    finishCopy,
    setRemote: (enabled) => {
      if (remote === enabled) return;
      remote = enabled;
      if (enabled) {
        last = null;
        lastCaretKey = "";
        schedule();
      }
    },
    publish: () => {
      last = null;
      lastCaretKey = "";
      mirrorStyledEl = null;
      lastPersonKey = "";
      schedule();
    },
    prepare,
    prepareClipboard,
    /** The marked text of the active field's open composition, or null. */
    composition: () => {
      rewritten();
      return composing && composing.element === active() ? composing.text : null;
    },
    /** The same, read for the close's send: arms its one-shot guard (CY3). */
    armClose: (fieldId) => {
      const element = active();
      rewritten();
      if (!composing || composing.element !== element || fieldKey(element) !== fieldId) return null;
      closeGuard = { element, ended: false };
      return composing.text;
    },
    stop: () => {
      clearCopy();
      personBindings.clear();
      saveFields = new WeakMap();
      pendingSaves.clear();
      saveWatch?.disconnect();
      listeners.forEach((fn) => fn());
      stopEditContext();
      resize.disconnect();
      cancelAnimationFrame(scheduled);
      clearTimeout(blurTimer);
      mirror?.remove();
      delete globalThis.editingOwner;
    },
  };
  publish();
})();
`;
}
